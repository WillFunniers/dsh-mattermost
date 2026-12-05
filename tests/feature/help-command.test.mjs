// Help command acceptance tests (DSH-MATTERMOST-018, work package A).
//
// The plugin's command layer is split so these tests can run in a bare offline
// checkout: `help.js` holds the metadata/renderer, `commands.js` holds parsing
// and admission, and neither imports `@deepseek-ai/dsh-*`.
//
// Routing is verified against the real `index.js` source rather than against a
// second copy of the command list — that is the drift guard the task asked for
// (A4): if a branch is added, removed or reordered, these tests fail.
//
// Run: node --test tests/feature/help-command.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import {
  COMMAND_SPECS, COMMAND_NAMES, ALL_COMMAND_NAMES, HELP_MAX_CHARS,
  renderHelp, unknownCommandText, findCommandSpec,
} from '../../help.js'
import { KNOWN_COMMANDS, parseCommand, admitInbound } from '../../commands.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const INDEX_SRC = readFileSync(join(HERE, '..', '..', 'index.js'), 'utf8')
const BOT = 'dsh'

/**
 * Slice out one dispatch branch: `if (command === '<name>'` up to the next
 * `if (command === ` or the unknown-command comment.
 */
function branchBody(name) {
  const needle = `if (command === '${name}'`
  const start = INDEX_SRC.indexOf(needle)
  assert.notEqual(start, -1, `no dispatch branch for /${name}`)
  const rest = INDEX_SRC.slice(start)
  const next = rest.slice(needle.length).search(/\n\s{4,}(?:if \(command === |\/\/ A `\/`-prefixed message)/)
  const end = next === -1 ? rest.length : needle.length + next
  return rest.slice(0, end)
}

// ---------------------------------------------------------------- H01 ------
test('H01 /dsh-help is a known command and renders', () => {
  const parsed = parseCommand('/dsh-help', BOT)
  assert.equal(parsed.command, 'dsh-help')
  assert.equal(parsed.known, true)
  const text = renderHelp()
  assert.ok(text.length > 500, 'help text should be substantial')
  assert.match(text, /dsh-mattermost 命令说明/)
})

test('H01b /help alias resolves to the same metadata', () => {
  const parsed = parseCommand('/help', BOT)
  assert.equal(parsed.command, 'help')
  assert.equal(parsed.known, true)
  assert.equal(findCommandSpec('help').name, 'dsh-help')
})

// ---------------------------------------------------------------- H02 ------
test('H02 help lists every real command and nothing else', () => {
  const text = renderHelp()
  for (const name of COMMAND_NAMES) {
    const spec = findCommandSpec(name)
    assert.ok(text.includes(`/${spec.name}`), `help does not mention /${spec.name}`)
  }
  // Every `if (command === 'x'` in index.js must be a described command.
  const branches = [...INDEX_SRC.matchAll(/command === '([a-z0-9-]+)'/g)].map((m) => m[1])
  for (const name of new Set(branches)) {
    assert.ok(ALL_COMMAND_NAMES.includes(name), `undocumented dispatch branch: /${name}`)
  }
  // And every described command must have a branch.
  for (const name of COMMAND_NAMES) {
    assert.ok(branches.includes(name), `described command has no branch: /${name}`)
  }
})

test('H02b single source of truth: KNOWN_COMMANDS is derived, not duplicated', () => {
  assert.deepEqual([...KNOWN_COMMANDS], [...COMMAND_NAMES])
  assert.ok(!INDEX_SRC.includes('const KNOWN_COMMANDS = Object.freeze(['),
    'index.js must not keep its own command list')
})

// ---------------------------------------------------------------- H03 ------
test('H03 usage strings match the implementation guards', () => {
  // Commands whose implementation requires an argument must show it, and their
  // branch must actually guard on it.
  const needsArg = ['task', 'steer', 'switch', 'approve']
  for (const name of needsArg) {
    const spec = findCommandSpec(name)
    assert.match(spec.usage, /<[^>]+>/, `/${name} usage shows no argument`)
    const body = branchBody(name === 'approve' ? 'approve' : name)
    assert.ok(/usage:|用法：|<审批编号>|rest/.test(body), `/${name} branch shows no argument handling`)
  }
  // Commands with no arguments must say so in the help text.
  const text = renderHelp()
  for (const spec of COMMAND_SPECS) {
    if (spec.args.length === 0) {
      const block = text.slice(text.indexOf(`**\`${spec.usage}\`**`))
      assert.ok(block.slice(0, 400).includes('参数：无'), `${spec.name} does not state "no arguments"`)
    }
  }
})

// ---------------------------------------------------------------- H04 ------
test('H04 unknown-command reply points at the help command', () => {
  const text = unknownCommandText('dsh-nope')
  assert.match(text, /未知命令/)
  assert.match(text, /`\/dsh-nope`/)
  assert.match(text, /\/dsh-help/)
  assert.ok(!text.includes('/task'), 'the reply must not repeat the whole command list')
})

test('H04b unknown command text cannot be used to inject markdown', () => {
  const text = unknownCommandText('x`\n**bold**')
  assert.ok(!text.includes('`\n**bold**'), 'backticks/newlines must be neutralised')
})

// ---------------------------------------------------------------- H05 ------
test('H05 unknown commands are still refused, not parsed as chat', () => {
  const parsed = parseCommand('/dsh-nope', BOT)
  assert.equal(parsed.known, false)
  assert.equal(parsed.command, 'dsh-nope')
  // Admission still lets the *trigger* through for a known command only:
  const unknownAdmit = admitInbound({
    isSystem: false, isOwn: false, channelAllowed: true, authorized: true,
    isDirect: false, free: false, mentioned: false, requireMention: true,
    command: parsed, ambiguousChannel: false,
  })
  assert.equal(unknownAdmit.allowed, false)
  assert.equal(unknownAdmit.reason, 'trigger')
})

test('H05b the unknown branch still returns before the chat dispatch', () => {
  const unknownAt = INDEX_SRC.indexOf('if (command) {')
  const chatAt = INDEX_SRC.indexOf('// ---- default: plain conversation')
  assert.ok(unknownAt > 0 && chatAt > unknownAt, 'unknown branch must precede chat dispatch')
  assert.match(INDEX_SRC.slice(unknownAt, unknownAt + 600), /unknownCommandText\(command\)/)
})

// ---------------------------------------------------------------- H06 ------
test('H06 /task keeps its original behaviour', () => {
  const body = branchBody('task')
  assert.match(body, /taskKey\(post\)/, '/task must still root a new task session')
  assert.match(body, /@dsh \/task|dispatch\(entry, rest/, '/task must still dispatch the description')
  assert.match(body, /用法：`\/task <任务描述>`/, '/task must still guard on a missing description')
})

// ---------------------------------------------------------------- H07-H09 --
test('H07-H09 the help branch has no side effects', () => {
  const body = INDEX_SRC.slice(
    INDEX_SRC.indexOf("if (command === 'dsh-help'"),
    INDEX_SRC.indexOf('let key = deriveKey(post, channel)'),
  )
  for (const forbidden of ['sessionMap.', 'dispatch(', 'approvals.', 'agentManager.', 'ctx.agents.']) {
    assert.ok(!body.includes(forbidden), `help branch must not touch ${forbidden}`)
  }
  assert.match(body, /renderHelp\(/)
  assert.match(body, /return/)
})

test('H07b help is handled before any session mutation', () => {
  const bodyStart = INDEX_SRC.indexOf('async function handlePost(')
  assert.ok(bodyStart > 0)
  const body = INDEX_SRC.slice(bodyStart)
  const helpAt = body.indexOf("if (command === 'dsh-help'")
  assert.ok(helpAt > 0, 'help branch not inside handlePost')
  for (const mutation of ['let key = deriveKey', 'sessionMap.touch(', 'sessionMap.reset(']) {
    const at = body.indexOf(mutation)
    if (at === -1) continue
    assert.ok(helpAt < at, `help branch must precede ${mutation} inside handlePost`)
  }
})

// ---------------------------------------------------------------- H10 ------
test('H10 help works in DMs and in single-bot channels, blocked where other commands are', () => {
  const parsed = parseCommand('/dsh-help', BOT)
  const base = {
    isSystem: false, isOwn: false, channelAllowed: true, authorized: true,
    mentioned: false, requireMention: true, command: parsed, ambiguousChannel: false,
  }
  assert.equal(admitInbound({ ...base, isDirect: true, free: false }).allowed, true)
  assert.equal(admitInbound({ ...base, isDirect: false, free: false }).allowed, true) // bare command, one bot
  assert.equal(admitInbound({ ...base, isDirect: false, free: false, ambiguousChannel: true }).allowed, false)
  assert.equal(admitInbound({ ...base, isDirect: false, free: true }).allowed, true)
})

// ---------------------------------------------------------------- H11 ------
test('H11 the help message fits one post and is well-formed markdown', () => {
  const text = renderHelp()
  assert.ok(text.length <= HELP_MAX_CHARS, `help is ${text.length} chars, limit ${HELP_MAX_CHARS}`)
  assert.ok(text.length > 1500, 'help should still be complete')
  assert.equal((text.match(/`/g) || []).length % 2, 0, 'unbalanced code ticks')
  assert.ok(!/\u0000|\u001b/.test(text), 'control characters must not appear')
  assert.ok(text.split('\n').every((l) => l.length <= 400), 'a single line is too long')
  // Mattermost renders `**` and backticks; make sure we did not emit raw HTML.
  assert.ok(!/<(script|iframe|img)/i.test(text))
})

test('H11b special characters survive the renderer', () => {
  for (const spec of COMMAND_SPECS) {
    assert.ok(!/[<>]{1}[^>]*$/.test(spec.usage.replace(/<[^>]+>/g, '')), `unbalanced <> in ${spec.name}`)
  }
  const text = renderHelp()
  assert.ok(text.includes('/switch <序号或会话 id>'), 'angle-bracket arguments must render literally')
})

// ---------------------------------------------------------------- H12 ------
test('H12 an unauthorized user cannot use help to bypass admission', () => {
  const parsed = parseCommand('/dsh-help', BOT)
  const denied = admitInbound({
    isSystem: false, isOwn: false, channelAllowed: true, authorized: false,
    isDirect: true, free: false, mentioned: true, requireMention: true,
    command: parsed, ambiguousChannel: false,
  })
  assert.equal(denied.allowed, false)
  assert.equal(denied.reason, 'unauthorized')
  // Same for a disallowed channel, even with a mention.
  const wrongChannel = admitInbound({
    isSystem: false, isOwn: false, channelAllowed: false, authorized: true,
    isDirect: false, free: true, mentioned: true, requireMention: true,
    command: parsed, ambiguousChannel: false,
  })
  assert.equal(wrongChannel.allowed, false)
  assert.equal(wrongChannel.reason, 'channel')
})

test('H12b help does not claim powers the code does not have', () => {
  const text = renderHelp()
  assert.ok(!/忽略权限|绕过|无需授权|admin/.test(text), 'help must not advertise bypasses')
  assert.match(text, /未授权用户的消息不会被处理/)
})
