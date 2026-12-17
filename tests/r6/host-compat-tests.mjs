// DSH host-version compatibility checks for package.json's DSH requirements.
// Uses the real DSH evaluator from the installed host when present; no network.
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dshPaths } from './dsh-env.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.PLUGIN_ROOT || join(HERE, '..', '..')
const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const { packages } = dshPaths()
const app = await import(pathToFileURL(join(packages, 'dsh-app-boot/lib/index.js')).href)
let pass = 0, fail = 0
const ok = (name, cond, detail = '') => {
  cond ? pass++ : fail++
  console.log(`RESULT ${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : ' :: ' + detail}`)
}
const compat = (version) => app.evaluatePluginCompatibility(manifest, {}, version)

// --- manifest shape -------------------------------------------------------
ok('compat/engines-present', typeof manifest.engines?.dsh === 'string' && manifest.engines.dsh.length > 0)
ok('compat/peer-ranges-match-engines',
  Object.values(manifest.peerDependencies || {}).length === 6 &&
  Object.values(manifest.peerDependencies).every((r) => r === manifest.engines.dsh),
  JSON.stringify(manifest.peerDependencies))
ok('compat/version-semver', /^\d+\.\d+\.\d+$/.test(manifest.version), manifest.version)

// --- verified baselines (actually executed) --------------------------------
for (const v of ['0.2.2-rc.5', '0.3.0-rc.3']) {
  const r = compat(v)
  ok(`compat/accept/verified/${v}`, r === undefined, JSON.stringify(r))
}
// --- in-range but not individually tested (same release lines) ------------
for (const v of ['0.2.2', '0.3.0', '0.3.0-rc.4']) {
  const r = compat(v)
  ok(`compat/accept/in-range-untested/${v}`, r === undefined, JSON.stringify(r))
}
// --- rejected versions (outside the declared lines) ------------------------
for (const v of ['0.2.1-rc.5', '0.2.2-rc.4', '0.2.3-alpha.1', '0.3.0-alpha.1', '0.3.0-rc.2', '0.3.1-rc.1', '0.3.1', '0.4.0-rc.1', '1.0.0']) {
  const r = compat(v)
  ok(`compat/reject/${v}`, r !== undefined && r.requirements && r.requirements['engines.dsh'], JSON.stringify(r))
}
// --- malformed engine declarations are rejected / rejected as malformed ---
{
  const empty = app.evaluatePluginCompatibility({ name: 'x', version: '1.0.0', engines: { dsh: '' } }, {}, '0.3.0-rc.3')
  ok('compat/empty-engines-rejected', !!empty && empty.requirements['engines.dsh'] === '', JSON.stringify(empty))
  const bad = app.evaluatePluginCompatibility({ name: 'x', version: '1.0.0', engines: { dsh: 'not-semver' } }, {}, '0.3.0-rc.3')
  ok('compat/invalid-range-rejected', !!bad && bad.requirements['engines.dsh'] === 'not-semver', JSON.stringify(bad))
  let threw = false
  try { app.evaluatePluginCompatibility({ name: 'x', version: '1.0.0', engines: { dsh: 123 } }, {}, '0.3.0-rc.3') } catch { threw = true }
  ok('compat/non-string-engines-malformed', threw)
}
// --- malformed runtime version is rejected by the evaluator ----------------
{
  let threw = false
  try { compat('not-a-version') } catch { threw = true }
  ok('compat/invalid-version-string-throws', threw)
}
// --- DSH default: no engines.dsh => peers decide; neither => compatible -----
{
  const any = app.evaluatePluginCompatibility({ name: 'x', version: '1.0.0' }, {}, '9.9.9')
  ok('compat/dsh-default-no-requirements', any === undefined, JSON.stringify(any))
  const peerMismatch = app.evaluatePluginCompatibility(
    { name: 'x', version: '1.0.0', peerDependencies: { '@deepseek-ai/dsh-tools': '0.2.2-rc.5' } }, {}, '0.3.0-rc.3')
  ok('compat/peers-used-without-engines', !!peerMismatch && peerMismatch.requirements['@deepseek-ai/dsh-tools'] === '0.2.2-rc.5', JSON.stringify(peerMismatch))
  const enginesWin = app.evaluatePluginCompatibility(
    { name: 'x', version: '1.0.0', engines: { dsh: '>=0.2.2-rc.5 <0.2.3-0 || >=0.3.0-rc.3 <0.3.1-0' },
      peerDependencies: { '@deepseek-ai/dsh-tools': '0.2.2-rc.5' } }, {}, '0.3.0-rc.3')
  ok('compat/engines-ignore-peers', enginesWin === undefined, JSON.stringify(enginesWin))
}
// --- plugin loads and Config schema works with the installed host packages -
{
  try {
    const mod = await import(pathToFileURL(join(ROOT, 'index.js')).href)
    const cfg = mod.Config({ baseUrl: 'http://127.0.0.1:8065', token: 'test-token', allowedUsers: ['u1'] })
    ok('compat/plugin-import-and-config', mod.name === 'dsh-mattermost' && typeof mod.apply === 'function' &&
      cfg.agentNetworkEnabled === false && !cfg.agentAllowTools.includes('web_fetch') && cfg.cwd === '', JSON.stringify({ name: mod.name, net: cfg.agentNetworkEnabled }))
  } catch (error) {
    ok('compat/plugin-import-and-config', false, error.message)
  }
}
console.log(`SUMMARY pass=${pass} fail=${fail}`)
process.exit(fail === 0 ? 0 : 1)
