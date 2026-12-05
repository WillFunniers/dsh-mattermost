// R6-B1 unit-level P0 tests: consumer lock, inbound inbox, agent policy,
// approval initiator binding. No DSH host, no network, no model.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync, symlinkSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
const ROOT = process.env.PLUGIN_ROOT || new URL('../..', import.meta.url).pathname
const { createConsumerLock } = await import(`${ROOT}/consumer-lock.js`)
const { createInbox } = await import(`${ROOT}/inbox.js`)
const { checkPath, ensureAgentPolicy, installAgentPolicy, rootIdentity } = await import(`${ROOT}/agent-policy.js`)
const { createApprovalBridge } = await import(`${ROOT}/approvals.js`)

let pass = 0, fail = 0
const ok = (n, c, d = '') => { c ? pass++ : fail++; console.log(`RESULT ${c ? 'PASS' : 'FAIL'} ${n}${c ? '' : ' :: ' + d}`) }
const root = mkdtempSync(join(tmpdir(), 'r6b1-unit-'))
const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
const logger = { info() {}, warn() {}, error() {} }

// ---- P0-2 consumer lock ---------------------------------------------------
{
  const dir = join(root, 'lock-a'); mkdirSync(dir)
  const a = createConsumerLock({ stateDir: dir, botId: 'bot0', logger })
  ok('lock/first-acquire', a.acquire().ok === true)
  const b = createConsumerLock({ stateDir: dir, botId: 'bot0', logger })
  const second = b.acquire()
  ok('lock/second-process-refused', second.ok === false && second.code === 'LOCKED', JSON.stringify(second))
  ok('lock/release-by-owner', a.release() === true && !existsSync(a.file))
  const c = createConsumerLock({ stateDir: dir, botId: 'bot0', logger })
  ok('lock/acquire-after-release', c.acquire().ok === true)
  c.release()

  // stale lock from a previous boot / dead pid is recovered
  const stale = join(dir, 'locks', 'consumer.bot1.lock')
  writeFileSync(stale, JSON.stringify({ pid: 999999, bootId: 'previous-boot', botId: 'bot1' }))
  const d = createConsumerLock({ stateDir: dir, botId: 'bot1', logger })
  ok('lock/stale-recovered', d.acquire().ok === true)
  // release must not delete a lock we do not own
  const e = createConsumerLock({ stateDir: dir, botId: 'bot2', logger })
  const foreign = join(dir, 'locks', 'consumer.bot2.lock')
  writeFileSync(foreign, JSON.stringify({ pid: process.pid + 1, bootId, botId: 'bot2' }))
  ok('lock/foreign-not-released', e.release() === false && existsSync(foreign), 'release removed a foreign lock')
  // A freshly created but not-yet-written lock (or a corrupt one) must not be
  // stolen before the staleness window: that was the double-owner race.
  const empty = join(dir, 'locks', 'consumer.bot3.lock')
  writeFileSync(empty, '')
  const f = createConsumerLock({ stateDir: dir, botId: 'bot3', logger })
  const emptyResult = f.acquire()
  ok('lock/empty-file-not-stolen', emptyResult.ok === false && emptyResult.code === 'LOCKED', JSON.stringify(emptyResult))
  // A lock owned by a DIFFERENT live process with a late heartbeat is still
  // that process's lock (never stolen on age alone).
  const other = spawn('sleep', ['30'], { stdio: 'ignore' })
  const live = join(dir, 'locks', 'consumer.bot4.lock')
  writeFileSync(live, JSON.stringify({ pid: other.pid || 999999, bootId, botId: 'bot4' }))
  const old = new Date(Date.now() - 10 * 60 * 1000)
  utimesSync(live, old, old)
  const g = createConsumerLock({ stateDir: dir, botId: 'bot4', logger })
  const liveResult = g.acquire()
  ok('lock/live-other-owner-not-stolen', liveResult.ok === false && liveResult.code === 'LOCKED', JSON.stringify(liveResult))
  try { process.kill(other.pid, 'SIGKILL') } catch { /* ignore */ }
  // A same-pid lock left by a DISPOSED instance must be reclaimable (otherwise
  // a dispose-during-startup lock disables Mattermost forever).
  const leftover = join(dir, 'locks', 'consumer.bot5.lock')
  writeFileSync(leftover, JSON.stringify({ pid: process.pid, bootId, botId: 'bot5' }))
  const h2 = createConsumerLock({ stateDir: dir, botId: 'bot5', logger })
  ok('lock/same-pid-leftover-reclaimed', h2.acquire().ok === true)
}

// ---- P0-4 inbox -----------------------------------------------------------
{
  const dir = join(root, 'inbox'); const inbox = createInbox({ dir, logger, staleMs: 10 })
  const rec = inbox.begin('post-1', { channelId: 'c', userId: 'u' })
  ok('inbox/begin-received', rec && rec.status === 'received')
  ok('inbox/duplicate-not-replayed', inbox.begin('post-1').status === 'received')
  inbox.setStatus('post-1', 'handled')
  ok('inbox/handled', inbox.get('post-1').status === 'handled')
  ok('inbox/bad-id-rejected', inbox.begin('../../etc/passwd') === null)
  inbox.begin('post-2', { at: Date.now() - 1000 })
  const marked = inbox.recover(Date.now())
  ok('inbox/recover-unknown', marked.includes('post-2') && inbox.get('post-2').status === 'unknown', JSON.stringify(marked))
  // A write-ahead `dispatched` receipt must also become unknown, never replayed.
  inbox.begin('post-3', { at: Date.now() - 1000 })
  inbox.setStatus('post-3', 'dispatched')
  const rec2 = inbox.begin('post-3', {})
  ok('inbox/dispatched-not-replayed', rec2.status === 'dispatched')
  inbox.recover(Date.now())
  ok('inbox/recover-dispatched-unknown', inbox.get('post-3').status === 'unknown')
  // Pruning keeps the directory bounded.
  writeFileSync(join(dir, 'post-1.json'), JSON.stringify({ postId: 'post-1', status: 'handled', at: Date.now() - 48 * 3600 * 1000, updatedAt: Date.now() - 48 * 3600 * 1000 }))
  const removed = inbox.prune({ maxAgeMs: 3600 * 1000 })
  ok('inbox/prune-old-terminal', removed >= 1 && !inbox.get('post-1'), `removed=${removed}`)
}

// ---- P0-5 / B2a tool allowlist + path fence ------------------------------
{
  const mk = () => {
    const guards = []; const appended = []
    const ctx = { tools: { guard(fn) { guards.push(fn); return () => {} }, restrict() { return () => {} } } }
    const agent = { session: { header: { cwd: join(root, 'ws') }, append(type, data) { appended.push([type, data]) } } }
    return { guards, appended, ctx, agent }
  }
  const ws = join(root, 'ws'); mkdirSync(ws, { recursive: true })
  writeFileSync(join(ws, 'ok.txt'), 'hello')
  mkdirSync(join(ws, 'sub'), { recursive: true })
  writeFileSync(join(ws, 'sub', 'a.txt'), 'a')
  const outside = join(root, 'outside.txt'); writeFileSync(outside, 'secret')
  const sensitive = join(root, 'fakehome', '.dsh', 'credentials.yaml'); mkdirSync(dirname(sensitive), { recursive: true }); writeFileSync(sensitive, 'token')
  try { symlinkSync(join(root, 'outside.txt'), join(ws, 'link-out.txt')) } catch { /* ignore */ }

  const { guards, appended, ctx, agent } = mk()
  installAgentPolicy(ctx, agent, { logger, workspaceRoot: ws, denyExtra: ['bash'] })
  const g = guards[0]
  const call = (name, args) => g({ name, arguments: args })
  ok('allow/read-inside', call('read', { file_path: 'ok.txt' }) === undefined)
  ok('allow/read-absolute-inside', call('read', { file_path: join(ws, 'sub', 'a.txt') }) === undefined)
  ok('deny/read-outside', /PATH_OUTSIDE_WORKSPACE/.test(JSON.stringify(call('read', { file_path: outside }))))
  ok('deny/read-traversal', /PATH_DOTDOT/.test(JSON.stringify(call('read', { file_path: '../outside.txt' }))))
  ok('deny/read-dotdot-inside', /PATH_DOTDOT/.test(JSON.stringify(call('read', { file_path: 'sub/../ok.txt' }))))
  ok('deny/read-sensitive-dsh', /PATH_OUTSIDE_WORKSPACE/.test(JSON.stringify(call('read', { file_path: sensitive }))))
  ok('deny/read-symlink-escape', /PATH_OUTSIDE_WORKSPACE/.test(JSON.stringify(call('read', { file_path: 'link-out.txt' }))))
  ok('deny/glob-pattern-escape', /PATTERN_ESCAPE/.test(JSON.stringify(call('glob', { pattern: '../**', path: ws }))))
  ok('allow/glob-inside', call('glob', { pattern: '**/*.txt', path: ws }) === undefined)
  ok('deny/unknown-tool-default', /NOT_ALLOWED/.test(JSON.stringify(call('some_new_tool', {}))))
  ok('deny/bash', /TOOL_DENIED_BY_MATTERMOST_POLICY:bash/.test(JSON.stringify(call('bash', { command: 'id' }))))
  ok('deny/write', /NOT_ALLOWED/.test(JSON.stringify(call('write', { file_path: join(ws, 'x') }))))
  ok('deny/terminal-open', /NOT_ALLOWED/.test(JSON.stringify(call('terminal_open', {}))))
  ok('deny/web-fetch-default', /NOT_ALLOWED/.test(JSON.stringify(call('web_fetch', { url: 'https://example.com' }))))
  ok('deny/web-search-default', /NOT_ALLOWED/.test(JSON.stringify(call('web_search', { query: 'public docs' }))))
  ok('deny/tilde-credentials', /HOME_PATH_EXPRESSION/.test(JSON.stringify(call('read', { file_path: '~/.dsh/credentials.yaml' }))))
  ok('deny/tilde-user', /HOME_PATH_EXPRESSION/.test(JSON.stringify(call('read', { file_path: '~someone/x' }))))
  ok('allow/schedule_job', call('schedule_job', { text: 'later' }) === undefined)
  ok('policy/sandbox-read-only', appended.some(([t, d]) => t === 'sandbox/mode' && d.mode === 'read-only'))
  ok('policy/approval-ask', appended.some(([t, d]) => t === 'approval/policy' && d.policy === 'ask'))
  ok('policy/idempotent-same-agent', (() => { const n = guards.length; installAgentPolicy(ctx, agent, { logger, workspaceRoot: ws, denyExtra: ['bash'] }); return guards.length === n })())
  let threw = false
  try { installAgentPolicy({ tools: { guard() { return () => {} } } }, { session: null }, { logger }) } catch { threw = true }
  ok('policy/fail-closed-without-session', threw)

  // Session cwd mismatch: relative paths must be refused.
  {
    const m = mk()
    const other = join(root, 'other'); mkdirSync(other, { recursive: true })
    m.agent.session.header.cwd = other
    installAgentPolicy(m.ctx, m.agent, { logger, workspaceRoot: ws })
    ok('deny/cwd-mismatch-relative', /CWD_MISMATCH/.test(JSON.stringify(m.guards[0]({ name: 'read', arguments: { file_path: 'ok.txt' } }))))
    ok('allow/cwd-mismatch-absolute-inside', m.guards[0]({ name: 'read', arguments: { file_path: join(ws, 'ok.txt') } }) === undefined)
  }
  // present files[].path uses the same fence.
  ok('deny/present-outside', /PATH_OUTSIDE/.test(JSON.stringify(call('present', { files: [{ path: outside }] }))))
  ok('allow/present-inside', call('present', { files: [{ path: join(ws, 'ok.txt') }] }) === undefined)

  // The guard must follow the host's workingDirectory projection, not the header:
  // a header that looks aligned but a live cwd outside the workspace is denied.
  {
    const d = mk()
    let live = join(root, 'outside')
    installAgentPolicy(d.ctx, d.agent, { logger, workspaceRoot: ws, resolveCwd: () => live })
    const call = (args) => d.guards[0]({ name: 'read', arguments: args, agent: d.agent })
    ok('policy/dynamic-cwd-deny', /CWD_MISMATCH/.test(JSON.stringify(call({ file_path: 'ok.txt' }))))
    live = ws
    ok('policy/dynamic-cwd-allow', call({ file_path: 'ok.txt' }) === undefined)
  }
  // Denials are logged with reason codes only (no paths/content).
  {
    const logs = []
    const d = mk()
    installAgentPolicy(d.ctx, d.agent, { logger: { info: (m) => logs.push(m), warn() {} }, workspaceRoot: ws })
    d.guards[0]({ name: 'read', arguments: { file_path: join(root, 'outside.txt') }, agent: d.agent })
    d.guards[0]({ name: 'bash', arguments: { command: 'id' }, agent: d.agent })
    ok('policy/deny-logged', logs.some((m) => /policy deny tool=read reason=PATH_OUTSIDE_WORKSPACE/.test(m))
      && logs.some((m) => /policy deny tool=bash/.test(m)))
    ok('policy/deny-log-no-path', !logs.some((m) => m.includes('outside.txt') || m.includes(root)))
  }

  // F1: an unavailable workspace root must fail closed, never skip the pin.
  {
    const missing = join(root, 'missing-ws')
    const ident = rootIdentity(missing)
    ok('f1/root-identity-unavailable', ident.ok === false && ident.dev === undefined)
    const m = mk()
    let threw = false
    try { installAgentPolicy(m.ctx, m.agent, { logger, workspaceRoot: missing }) } catch { threw = true }
    ok('f1/install-fails-closed', threw)
    const m2 = mk()
    installAgentPolicy(m2.ctx, m2.agent, { logger, workspaceRoot: missing, requirePolicy: false })
    const r = m2.guards[0]({ name: 'read', arguments: { file_path: 'ok.txt' }, agent: m2.agent })
    ok('f1/read-denied-without-identity', /WORKSPACE_ROOT_UNAVAILABLE/.test(JSON.stringify(r)))
  }
  // F1: a root that disappears after install is denied by the inode pin.
  {
    const gone = join(root, 'gone-ws'); mkdirSync(gone, { recursive: true }); writeFileSync(join(gone, 'a.txt'), 'a')
    const m = mk()
    installAgentPolicy(m.ctx, m.agent, { logger, workspaceRoot: gone })
    rmSync(gone, { recursive: true, force: true })
    const r = m.guards[0]({ name: 'read', arguments: { file_path: 'a.txt' }, agent: m.agent })
    ok('f1/root-removed-denied', /WORKSPACE_ROOT_(CHANGED|UNAVAILABLE)/.test(JSON.stringify(r)))
  }
  // F1: a recreated workspace gets a new inode; re-installing must re-pin it
  // (otherwise the stale pin would deny forever).
  {
    const rc = join(root, 'recreate-ws'); mkdirSync(rc, { recursive: true }); writeFileSync(join(rc, 'a.txt'), 'a')
    const m = mk()
    m.agent.session.header.cwd = rc
    installAgentPolicy(m.ctx, m.agent, { logger, workspaceRoot: rc })
    rmSync(rc, { recursive: true, force: true })
    mkdirSync(rc, { recursive: true }); writeFileSync(join(rc, 'a.txt'), 'a')
    installAgentPolicy(m.ctx, m.agent, { logger, workspaceRoot: rc })
    const r = m.guards[0]({ name: 'read', arguments: { file_path: 'a.txt' }, agent: m.agent })
    ok('f1/workspace-recreated-repin', r === undefined, JSON.stringify(r))
  }
  // F1: a symlink swap must never re-target an existing guard.
  {
    const real = join(root, 'swap-real'); mkdirSync(real, { recursive: true }); writeFileSync(join(real, 'secret.txt'), 'S')
    const evil = join(root, 'swap-evil'); mkdirSync(evil, { recursive: true }); writeFileSync(join(evil, 'secret.txt'), 'S')
    const m = mk(); m.agent.session.header.cwd = real
    installAgentPolicy(m.ctx, m.agent, { logger, workspaceRoot: real })
    rmSync(real, { recursive: true, force: true }); symlinkSync(evil, real)
    let threw = false
    try { installAgentPolicy(m.ctx, m.agent, { logger, workspaceRoot: real }) } catch { threw = true }
    ok('f1/reinstall-after-symlink-swap-refused', threw)
    const r = m.guards[0]({ name: 'read', arguments: { file_path: 'secret.txt' }, agent: m.agent })
    ok('f1/swap-still-denied', /WORKSPACE_ROOT_(CHANGED|UNAVAILABLE)/.test(JSON.stringify(r)))
  }
  // F1: a symlink cannot be a trusted root even on first install.
  {
    const target = join(root, 'link-target'); mkdirSync(target, { recursive: true })
    const link = join(root, 'root-link'); symlinkSync(target, link)
    const m = mk()
    let threw = false
    try { installAgentPolicy(m.ctx, m.agent, { logger, workspaceRoot: link }) } catch { threw = true }
    ok('f1/symlink-root-refused', threw)
  }
  // F1: a trailing separator must not smuggle a symlink root past lstat.
  {
    const target = join(root, 'slash-target'); mkdirSync(target, { recursive: true })
    const link = join(root, 'slash-link'); symlinkSync(target, link)
    const m = mk()
    let threw = false
    try { installAgentPolicy(m.ctx, m.agent, { logger, workspaceRoot: link + '/' }) } catch { threw = true }
    ok('f1/symlink-root-trailing-slash-refused', threw)
  }
  // F1: no workspaceRoot must never fall back to process.cwd().
  {
    const m = mk()
    let threw = false
    try { installAgentPolicy(m.ctx, m.agent, { logger }) } catch { threw = true }
    ok('f1/workspace-root-required', threw)
    const missing = checkPath('x', join(root, 'no-root'))
    ok('f1/checkpath-missing-root', /WORKSPACE_ROOT_UNAVAILABLE/.test(String(missing.reason)))
  }

  // F2: a policy that cannot be installed must be reported as unsecured.
  {
    const m = mk()
    const res = installAgentPolicy(m.ctx, { session: null }, { logger, workspaceRoot: ws, requirePolicy: false })
    ok('f2/unsecured-result', res.secured === false)
  }

  // Adopted agent: created elsewhere (Web), secured on adoption.
  const adopted = mk()
  const liveAgent = { session: adopted.agent.session, ctx: adopted.ctx }
  const res = ensureAgentPolicy(liveAgent, { logger, workspaceRoot: ws, allowExtra: ['web_fetch'] })
  ok('policy/adopted-secured', res.secured === true && adopted.guards.length === 1)
  ok('policy/network-before-tighten', adopted.guards[0]({ name: 'web_fetch', arguments: { url: 'http://x' } }) === undefined)
  // Re-ensuring with a narrower allowlist (network removed) must tighten.
  ensureAgentPolicy(liveAgent, { logger, workspaceRoot: ws })
  const latest = adopted.guards[adopted.guards.length - 1]
  ok('policy/adopted-tightened', adopted.guards.length >= 2
    && /NOT_ALLOWED/.test(JSON.stringify(latest({ name: 'web_fetch', arguments: { url: 'http://x' } }))))
}

// ---- P0-3 approval initiator binding -------------------------------------
async function approvalTests() {
  const makeBridge = (initiator, cross = false) => createApprovalBridge({
    logger,
    config: { approvalEnabled: true, approvalTimeoutMs: 300000, allowCrossUserApproval: cross, cardArguments: 'masked' },
    deps: {
      initiatorFor: () => initiator,
      lookupTarget: () => ({ botId: 'bot0', chatKey: 'dm:c', chatKind: 'dm', channelId: 'c', rootId: undefined, botUsername: 'testbot', userId: 'last-speaker' }),
      sendCard: async () => 'post-1',
      readToolArguments: async () => '',
      updateCard: async () => true,
      isAuthorized: () => true,
    },
  })
  const request = { agent: { session: { id: 'mm-session-1' } }, toolName: 'bash', callId: 'call-1', reason: 'needs approval' }
  async function pendingId(bridge) {
    const p = bridge.handle(request, () => Promise.resolve('unavailable'))
    for (let i = 0; i < 100; i += 1) {
      const rows = bridge.pendingFor('bot0')
      if (rows.length && rows[0].card === 'posted') { void p; return rows[0].id }
      await new Promise((r) => setTimeout(r, 10))
    }
    throw new Error('no pending record')
  }
  const b1 = makeBridge('alice')
  const id1 = await pendingId(b1)
  const byBob = b1.decide({ requestId: id1, userId: 'bob', botId: 'bot0', channelId: 'c', decision: 'approved', via: 'reaction' })
  ok('approval/non-initiator-refused', byBob.ok === false && byBob.code === 'not-initiator', JSON.stringify(byBob))
  const byAlice = b1.decide({ requestId: id1, userId: 'alice', botId: 'bot0', channelId: 'c', decision: 'approved', via: 'reaction' })
  ok('approval/initiator-allowed', byAlice.ok === true, JSON.stringify(byAlice))

  const b2 = makeBridge('alice', true)
  const id2 = await pendingId(b2)
  const cross = b2.decide({ requestId: id2, userId: 'bob', botId: 'bot0', channelId: 'c', decision: 'approved', via: 'reaction' })
  ok('approval/cross-user-needs-approver-list', cross.ok === false && cross.code === 'not-initiator', JSON.stringify(cross))

  const b3 = makeBridge(undefined)
  const id3 = await pendingId(b3)
  const noAsker = b3.decide({ requestId: id3, userId: 'alice', botId: 'bot0', channelId: 'c', decision: 'approved', via: 'reaction' })
  ok('approval/missing-initiator-refused', noAsker.ok === false, JSON.stringify(noAsker))
}
await approvalTests()

console.log(`\n== summary pass=${pass} fail=${fail}`)
rmSync(root, { recursive: true, force: true })
process.exit(fail === 0 ? 0 : 1)
