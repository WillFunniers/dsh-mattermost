// R6-B1 plugin-level scenarios (one per child process so a crash is observable).
// Uses the REAL plugin entry (path from PLUGIN_PATH), real cordis, real
// mattermost.js transport, loopback fake Mattermost and fake host services.
// No real Mattermost, no DSH host, no model turn, no production port.
import { createRequire } from 'node:module'
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { startFakeMm, makePost } from './fake-mm.mjs'

import { dshPaths } from './dsh-env.mjs'
const { Context } = await import(`${dshPaths().packages}/cordis/lib/index.js`)
const pluginPath = process.env.PLUGIN_PATH || new URL('../../index.js', import.meta.url).pathname
const plugin = await import(pluginPath)
const scenario = process.env.SCENARIO
const STATE = `/tmp/r6b1-${process.pid}`
mkdirSync(STATE, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const out = (name, ok, detail = '') => console.log(`RESULT ${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' :: ' + detail}`)

function fakeAgents() {
  const log = { created: [], guards: [], setups: 0, followups: [], alignments: [] }
  const store = new Map()
  function handle(sessionId) {
    const broken = process.env.FAIL_SESSION === '1'
    const session = broken
      ? { id: sessionId, header: { cwd: STATE } }
      : { id: sessionId, header: { cwd: STATE }, append() {} }
    const agent = { id: sessionId, session, status: 'idle', followup(m) { log.followups.push({ sessionId, m }); agent.status = 'running' }, steer() {}, cancel() {} }
    return { agent, async dispose() { store.delete(sessionId) } }
  }
  const service = {
    get(id) { return store.get(id)?.agent },
    list() { return [...store.values()].map((h) => h.agent) },
    async create(opts) {
      log.created.push(opts.sessionId)
      const h = handle(opts.sessionId)
      const wdService = {
        get(session) { return session.__cwd ?? '/tmp/outside-cwd' },
        set(agent, path) { log.alignments.push(path); agent.session.__cwd = path; return path },
      }
      const fakeCtx = {
        on() { return () => {} },
        get(name) { return name === 'workingDirectory' ? wdService : undefined },
        inject() { return () => {} },
        effect(fn) { try { const d = fn(); return () => { try { d && d() } catch { /* ignore */ } } } catch { return () => {} } },
        tools: {
          guard(fn) { log.guards.push(fn); return () => {} },
          restrict() { return () => {} },
        },
        workingDirectory: wdService,
      }
      log.setups += 1
      h.agent.ctx = fakeCtx
      // Mimic the host: setup(agentCtx, agent) is awaited BEFORE the agent is published.
      try {
        if (opts.setup) await opts.setup(fakeCtx, h.agent)
      } catch (e) {
        log.setupError = String(e && e.message || e)
        throw e
      }
      store.set(opts.sessionId, h)
      return h
    },
    resume(opts) {
      // The real host runs setup(agent.ctx, agent) on resume too.
      return service.create({ sessionId: opts.resumeSessionId, setup: opts.setup })
    },
  }
  return { service, log }
}

function makeHost() {
  const root = new Context()
  const agents = fakeAgents()
  const tools = new Map()
  root.provide('agents', agents.service)
  root.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'fake', model: 'fake' }) })
  root.provide('sessionQuery', {
    observeSession: async () => { const e = new Error('not found'); e.code = 'SESSION_QUERY_SESSION_NOT_FOUND'; throw e },
  })
  root.provide('tools', {
    register(def) { const n = def && (def.name || def.id); if (tools.has(n)) throw new Error(`dup ${n}`); tools.set(n, def); return () => tools.delete(n) },
  })
  root.provide('systemPrompt', { getSectionOrder: () => 0, section() { return () => {} } })
  root.provide('credentials', { async resolve() { return undefined } })
  return { root, agents }
}

function freePort() { return 24000 + Math.floor(Math.random() * 10000) }

async function load(host, { stateDir, baseUrl, token = 'fake-token', config = {} }) {
  process.env.DSH_TASK_ACTION_PORT = String(config.port || freePort())
  const cfg = plugin.Config({
    baseUrl, token, cwd: stateDir, channels: [], requireMention: false,
    allowedUsers: ['human0000000000000000000001'], allowAll: false,
    idleAgentTtlMs: 60000, idleSweepIntervalMs: 10000,
    schedulerEnabled: false, stateDir, backfill: true, debug: true,
    approvalEnabled: false, bots: [], ...config,
  })
  return host.root.plugin(plugin, cfg)
}

async function waitFor(fn, ms = 6000, step = 25) {
  const end = Date.now() + ms
  while (Date.now() < end) { try { if (fn()) return true } catch { /* ignore */ } await sleep(step) }
  return false
}
const status = (host) => { try { return host.root.get('mattermost').status() } catch { return undefined } }

if (scenario === 'port-conflict') {
  // P0-1: another listener owns the port. Before the fix this is an uncaught
  // 'error' event on the server and the process exits; after it, the plugin
  // survives and reports the failure.
  const port = freePort()
  const blocker = (await import('node:http')).createServer((q, s) => s.end('x')).listen(port, '127.0.0.1')
  await new Promise((r) => setTimeout(r, 100))
  const mm = await startFakeMm()
  const host = makeHost()
  let threw = null
  try { await load(host, { stateDir: STATE, baseUrl: mm.url, config: { port } }) } catch (e) { threw = e }
  await sleep(1200)
  const st = status(host)
  const alive = typeof st === 'object' && st !== undefined
  const err = st && st.action ? st.action.error : null
  out('port-conflict/host-alive', !threw && alive, threw ? `load threw ${threw.message}` : 'no status')
  out('port-conflict/error-recorded', Boolean(err && /EADDRINUSE/.test(err)), String(err))
  blocker.close(); await mm.close()
  process.exit(0)
}

if (scenario === 'consumer-lock') {
  // P0-2: a live process owns the lock. Before the fix the second process
  // connects and becomes a second consumer; after it, the bot is skipped.
  const mm = await startFakeMm()
  const host = makeHost()
  const locks = `${STATE}/locks`
  mkdirSync(locks, { recursive: true, mode: 0o700 })
  const holder = spawn('sleep', ['30'], { stdio: 'ignore' })
  const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
  writeFileSync(`${locks}/consumer.bot0.lock`, JSON.stringify({ pid: holder.pid, bootId, botId: 'bot0', at: Date.now() }))
  await load(host, { stateDir: STATE, baseUrl: mm.url })
  await sleep(2500)
  const st = status(host)
  out('consumer-lock/not-started', Boolean(st && st.started === false), JSON.stringify(st && { started: st.started, bots: st.bots }))
  out('consumer-lock/no-websocket', mm.state.connections === 0, `connections=${mm.state.connections}`)
  holder.kill('SIGKILL')
  await sleep(100); await mm.close()
  process.exit(0)
}

if (scenario === 'tool-policy') {
  // P0-5: setup(agentCtx, agent) must install a guard that denies dangerous
  // tools. Before the fix `agents.js` never calls the policy module.
  const mm = await startFakeMm()
  const host = makeHost()
  await load(host, { stateDir: STATE, baseUrl: mm.url })
  await waitFor(() => status(host)?.started)
  await waitFor(() => mm.state.connections === 1)
  await mm.pushPosted(makePost({ channel_id: mm.channel.id }))
  await waitFor(() => host.agents.log.created.length > 0)
  await sleep(300)
  const guards = host.agents.log.guards
  const setupErr = host.agents.log.setupError
  out('tool-policy/guard-installed', guards.length > 0, `guards=${guards.length} setupError=${setupErr || 'none'}`)
  let denial = null
  try { denial = guards[0] ? guards[0]({ name: 'bash' }) : null } catch (e) { denial = { error: e.message } }
  out('tool-policy/bash-denied', Boolean(denial && /TOOL_DENIED_BY_MATTERMOST_POLICY:/.test(JSON.stringify(denial))), JSON.stringify(denial))
  out('tool-policy/message-dispatched', host.agents.log.followups.length >= 1, `followups=${host.agents.log.followups.length}`)
  out('tool-policy/cwd-aligned', host.agents.log.alignments.includes(STATE), JSON.stringify(host.agents.log.alignments))
  const allowed = guards[0] ? guards[0]({ name: 'read', arguments: { file_path: 'inside.txt' } }) : 'no-guard'
  out('tool-policy/read-allowed', allowed === undefined, JSON.stringify(allowed))
  const outside = guards[0] ? guards[0]({ name: 'read', arguments: { file_path: '/etc/passwd' } }) : 'no-guard'
  out('tool-policy/read-outside-denied', Boolean(outside && /PATH_OUTSIDE_WORKSPACE/.test(JSON.stringify(outside))), JSON.stringify(outside))
  const unknown = guards[0] ? guards[0]({ name: 'brand_new_tool', arguments: {} }) : 'no-guard'
  out('tool-policy/unknown-default-deny', Boolean(unknown && /NOT_ALLOWED/.test(JSON.stringify(unknown))), JSON.stringify(unknown))
  await mm.close()
  process.exit(0)
}

if (scenario === 'policy-fail-closed') {
  // The fake session deliberately has no append(), so policy installation must
  // fail and the plugin must not drive a turn.
  process.env.FAIL_SESSION = '1'
  const mm = await startFakeMm()
  const host = makeHost()
  const fiber = await load(host, { stateDir: STATE, baseUrl: mm.url, config: { requireAgentPolicy: false } })
  await waitFor(() => status(host)?.started)
  await waitFor(() => mm.state.connections === 1)
  await mm.pushPosted(makePost({ channel_id: mm.channel.id, create_at: Date.now() }))
  await waitFor(() => host.agents.log.created.length > 0, 4000)
  await sleep(800)
  out('policy-fail-closed/creation-attempted', host.agents.log.created.length >= 1, `created=${host.agents.log.created.length}`)
  out('policy-fail-closed/setup-failed', /POLICY_UNAVAILABLE/.test(String(host.agents.log.setupError || '')), String(host.agents.log.setupError || ''))
  out('policy-fail-closed/no-turn', host.agents.log.followups.length === 0, `followups=${host.agents.log.followups.length}`)
  delete process.env.FAIL_SESSION
  await fiber.dispose()
  await mm.close()
  process.exit(0)
}

if (scenario === 'startup-dispose') {
  // P0-2 liveness: a dispose during startup must not leave a lock (nor a socket)
  // that makes the next apply permanently refuse to start.
  const mm = await startFakeMm()
  const host = makeHost()
  const fiber = await load(host, { stateDir: STATE, baseUrl: mm.url })
  await fiber.dispose()               // immediate dispose, may race the async startup
  await sleep(1500)
  const host2 = makeHost()
  await load(host2, { stateDir: STATE, baseUrl: mm.url })
  const okStart = await waitFor(() => status(host2)?.started === true, 8000)
  out('startup-dispose/reload-starts', okStart, JSON.stringify(status(host2) && { started: status(host2).started, blocked: status(host2).consumerBlocked }))
  out('startup-dispose/no-stale-lock', !existsSync(`${STATE}/locks/consumer.bot0.lock`) || okStart, 'lock left by the disposed startup')
  await mm.close()
  process.exit(0)
}

console.error('unknown SCENARIO'); process.exit(2)
