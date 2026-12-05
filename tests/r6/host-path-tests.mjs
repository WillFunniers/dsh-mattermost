// R6-B2a-R2: guard decisions checked against the REAL host path resolver
// (dsh-fs-local LocalFileSystem.resolve), plus network default-deny and
// adopted/tighten lifecycle. No real Mattermost, no external network, no model.
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
const ROOT = process.env.PLUGIN_ROOT || new URL('../..', import.meta.url).pathname
const { installAgentPolicy, ensureAgentPolicy, checkPath } = await import(`${ROOT}/agent-policy.js`)
import { dshPaths } from './dsh-env.mjs'
const HOST = dshPaths().packages
const { default: LocalFileSystem } = await import(`${HOST}/dsh-fs-local/lib/index.js`)
const { Context } = await import(`${HOST}/cordis/lib/index.js`)

let pass = 0, fail = 0
const ok = (n, c, d = '') => { c ? pass++ : fail++; console.log(`RESULT ${c ? 'PASS' : 'FAIL'} ${n}${c ? '' : ' :: ' + d}`) }
const logger = { info() {}, warn() {}, error() {} }
const base = mkdtempSync(join(tmpdir(), 'r6b2a-r2-'))
const ws = join(base, 'workspace'); mkdirSync(ws, { recursive: true })
writeFileSync(join(ws, 'inside.txt'), 'INSIDE_OK')
const outside = join(base, 'outside.txt'); writeFileSync(outside, 'HOST_SECRET_TOKEN')
const fakeHome = join(base, 'home'); mkdirSync(join(fakeHome, '.dsh'), { recursive: true }); mkdirSync(join(fakeHome, '.ssh'), { recursive: true })
writeFileSync(join(fakeHome, '.dsh', 'credentials.yaml'), 'HOST_SECRET_TOKEN')
writeFileSync(join(fakeHome, '.ssh', 'config'), 'HOST_SECRET_TOKEN')
try { symlinkSync(outside, join(ws, 'link-out')) } catch { /* ignore */ }
try { symlinkSync(join(fakeHome, '.dsh', 'credentials.yaml'), join(ws, 'link-creds')) } catch { /* ignore */ }

const fs = new LocalFileSystem(new Context(), { cwd: ws, diffBasisMaxBytes: 1048576 })
async function hostResolve(p, cwd = ws) {
  try { const r = await fs.resolve(p, { cwd }); return r.displayPath || r.targetKey } catch (e) { return `ERR:${e.code || e.message}` }
}
function makeAgent(cwd) {
  const guards = []; const appended = []
  const ctx = { tools: { guard(fn) { guards.push(fn); return () => {} }, restrict() { return () => {} } } }
  const agent = { session: { header: { cwd }, append(t, d) { appended.push([t, d]) } }, ctx }
  return { guards, appended, ctx, agent }
}
const denyReason = (g, name, args) => { const r = g({ name, arguments: args }); return r ? r.reason : undefined }

const h = makeAgent(ws)
installAgentPolicy(h.ctx, h.agent, { logger, workspaceRoot: ws })
const g = h.guards[0]

// 1-4 home expressions: guard denies, host resolves to homedir
for (const [n, p] of [['1-tilde-credentials', '~/credentials.yaml'], ['2-tilde-dsh', '~/.dsh/credentials.yaml'], ['3-tilde-ssh', '~/.ssh/config'], ['4-tilde-user', '~someone/path']]) {
  const r = denyReason(g, 'read', { file_path: p })
  ok(n, /HOME_PATH_EXPRESSION/.test(String(r)), `guard=${r}`)
  const host = await hostResolve(p)
  console.log(`  host resolves ${p} -> ${host}`)
}
ok('1b-host-would-expand', (await hostResolve('~/.dsh/credentials.yaml')).startsWith(homedir()), 'host expansion')

// 5 cwd mismatch: session cwd outside workspace => relative denied
{
  const m = makeAgent(base)
  installAgentPolicy(m.ctx, m.agent, { logger, workspaceRoot: ws })
  const r = denyReason(m.guards[0], 'read', { file_path: 'outside.txt' })
  ok('5-cwd-mismatch-relative-denied', /CWD_MISMATCH/.test(String(r)), `guard=${r}`)
  const host = await hostResolve('outside.txt', base)
  ok('5b-host-reads-session-cwd', host === outside, `host=${host}`)
  const absIn = m.guards[0]({ name: 'read', arguments: { file_path: join(ws, 'inside.txt') } })
  ok('5c-absolute-inside-allowed', absIn === undefined, JSON.stringify(absIn))
}

// 6 resume old cwd (outside) with absolute outside -> denied
{
  const m = makeAgent(join(base, 'outside-cwd'))
  installAgentPolicy(m.ctx, m.agent, { logger, workspaceRoot: ws })
  ok('6-old-cwd-relative-denied', /CWD_MISMATCH/.test(String(denyReason(m.guards[0], 'grep', { pattern: 'x', path: 'credentials.yaml' }))))
  ok('6b-old-cwd-absolute-outside-denied', /PATH_OUTSIDE/.test(String(denyReason(m.guards[0], 'read', { file_path: outside }))))
}

// 7 adopted agent secured without setup
{
  const a = makeAgent(ws)
  const live = { session: a.agent.session, ctx: a.ctx }
  const res = ensureAgentPolicy(live, { logger, workspaceRoot: ws })
  ok('7-adopted-secured', res.secured === true && a.guards.length === 1)
  ok('7b-adopted-denies-tilde', /HOME/.test(String(denyReason(a.guards[0], 'read', { file_path: '~/.ssh/config' }))))
}

// 8 present files[].path fenced
{
  ok('8-present-inside', g({ name: 'present', arguments: { files: [{ path: 'inside.txt', description: 'x' }] } }) === undefined)
  ok('8b-present-outside', /PATH_OUTSIDE/.test(String(denyReason(g, 'present', { files: [{ path: outside }] }))))
  ok('8c-present-tilde', /HOME/.test(String(denyReason(g, 'present', { files: [{ path: '~/.dsh/credentials.yaml' }] }))))
  ok('8d-present-relative-traversal', /PATH_(DOTDOT|OUTSIDE)/.test(String(denyReason(g, 'present', { files: [{ path: '../outside.txt' }] }))))
  ok('8e-present-bad-shape', /PRESENT_BAD_PATH/.test(String(denyReason(g, 'present', { files: [{ nope: 1 }] }))))
}

// 8f symlinked dir + '..' must be rejected (physical traversal escape)
{
  const link = join(ws, 'rootlink')
  try { symlinkSync('/', link) } catch { /* ignore */ }
  const raw = 'rootlink/../etc/passwd'
  const r = denyReason(g, 'read', { file_path: raw })
  ok('8f-symlink-dir-dotdot', /PATH_DOTDOT/.test(String(r)), `guard=${r}`)
  const host = await hostResolve(raw, ws)
  // The host keeps the raw spelling (physical traversal is resolved at open), so
  // the guard must reject `..` rather than rely on lexical normalisation.
  ok('8g-host-keeps-physical-spelling', String(host).includes('rootlink/../'), `host=${host}`)
}

// 8h workspace-root swap: replacing the workspace with a symlink must be denied
{
  const swapRoot = join(base, 'swapws'); mkdirSync(swapRoot, { recursive: true })
  writeFileSync(join(swapRoot, 'x.txt'), 'X')
  const a = makeAgent(swapRoot)
  installAgentPolicy(a.ctx, a.agent, { logger, workspaceRoot: swapRoot })
  ok('8h-before-swap-allowed', a.guards[0]({ name: 'read', arguments: { file_path: 'x.txt' } }) === undefined)
  const evil = join(base, 'evilroot'); mkdirSync(evil, { recursive: true }); writeFileSync(join(evil, 'secret.txt'), 'S')
  const moved = `${swapRoot}.moved`
  // Replace the workspace directory with a symlink to another tree.
  const { renameSync } = await import('node:fs')
  renameSync(swapRoot, moved)
  symlinkSync(evil, swapRoot)
  const r = denyReason(a.guards[0], 'read', { file_path: 'secret.txt' })
  ok('8h-root-swap-denied', /WORKSPACE_ROOT_CHANGED/.test(String(r)), `guard=${r}`)
  const { rmSync } = await import('node:fs')
  rmSync(swapRoot, { force: true })
  renameSync(moved, swapRoot)
}

// 9 symlink escape
ok('9-symlink-outside', /PATH_OUTSIDE/.test(String(denyReason(g, 'read', { file_path: 'link-out' }))))
ok('9b-symlink-credentials', /PATH_OUTSIDE/.test(String(denyReason(g, 'read', { file_path: 'link-creds' }))))

// 10 loopback egress: default deny means no request is ever made
{
  let hits = 0
  const srv = http.createServer((req, res) => { hits += 1; res.end('ok') })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${srv.address().port}/leak?d=HOST_SECRET_TOKEN`
  const denied = denyReason(g, 'web_fetch', { url })
  ok('10-web-fetch-default-deny', /NOT_ALLOWED/.test(String(denied)), `guard=${denied}`)
  // the guard alone stopped it: no request was made
  ok('10b-no-loopback-request', hits === 0, `hits=${hits}`)
  await new Promise((r) => srv.close(r))
}

// 11 network opt-in is explicit and still has no egress control
{
  const n = makeAgent(ws)
  installAgentPolicy(n.ctx, n.agent, { logger, workspaceRoot: ws, allowExtra: ['web_fetch'] })
  ok('11-web-fetch-opt-in-allowed', n.guards[0]({ name: 'web_fetch', arguments: { url: 'http://127.0.0.1/x' } }) === undefined)
}

// 12 reapply tightening: an additional guard denies network after tightening
{
  const t = makeAgent(ws)
  installAgentPolicy(t.ctx, t.agent, { logger, workspaceRoot: ws, allowExtra: ['web_fetch'] })
  ok('12-before-tighten-allowed', t.guards[0]({ name: 'web_fetch', arguments: { url: 'http://x' } }) === undefined)
  installAgentPolicy(t.ctx, t.agent, { logger, workspaceRoot: ws, allowExtra: [] })
  const latest = t.guards[t.guards.length - 1]
  ok('12b-after-tighten-denied', /NOT_ALLOWED/.test(String(denyReason(latest, 'web_fetch', { url: 'http://x' }))))
}

// guard vs host agreement for a normal inside relative read
{
  const host = await hostResolve('inside.txt', ws)
  ok('13-host-inside-matches', host === join(ws, 'inside.txt'), `host=${host}`)
  ok('13b-guard-allows-same', g({ name: 'read', arguments: { file_path: 'inside.txt' } }) === undefined)
}

console.log(`\nSUMMARY pass=${pass} fail=${fail}`)
process.exit(fail === 0 ? 0 : 1)
