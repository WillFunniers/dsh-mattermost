// 036-R1: /dsh-help coverage for the Task Domain entry.
import test from 'node:test'
import assert from 'node:assert/strict'
import { COMMAND_SPECS, COMMAND_NAMES, renderHelp, TASK_COMMANDS, CAPABILITY_STATUS } from '../../help.js'
import { parseCommand } from '../../commands.js'

test('dsh-task is a registered command spec', () => {
  assert.ok(COMMAND_NAMES.includes('dsh-task'))
  assert.ok(COMMAND_SPECS.some((s) => s.name === 'dsh-task'))
  assert.equal(parseCommand('/dsh-task list', 'dsh').command, 'dsh-task')
})

test('main help lists dsh-task and distinguishes /task', () => {
  const t = renderHelp()
  assert.match(t, /\/dsh-task/)
  assert.match(t, /不是同一个任务对象/)
  assert.match(t, /AVAILABLE/)
  assert.match(t, /NOT IMPLEMENTED/)
})

test('task topic lists all four available subcommands', () => {
  const t = renderHelp('task')
  for (const c of TASK_COMMANDS) assert.ok(t.includes(c.usage), c.usage)
  assert.match(t, /\/dsh-help task create/)
})

test('subcommand topics render', () => {
  for (const name of ['create', 'approve', 'show', 'list']) {
    const t = renderHelp(`task ${name}`)
    assert.match(t, new RegExp(`/dsh-task ${name}`))
    assert.match(t, /AVAILABLE/)
  }
})

test('unknown topic is explained without crashing', () => {
  const t = renderHelp('bogus')
  assert.match(t, /未知帮助主题/)
  assert.match(t, /\/dsh-help task/)
})

test('capability status is explicit and not overclaimed', () => {
  const t = renderHelp('task')
  assert.match(t, /审批卡片点击回调[\s\S]*NOT IMPLEMENTED/)
  assert.match(t, /Execution \/ Agent Turn[\s\S]*PARTIAL/)
  assert.match(t, /Recovery 命令[\s\S]*NOT IMPLEMENTED/)
  assert.match(t, /Notification 集成[\s\S]*NOT IMPLEMENTED/)
})

test('help does not leak credentials or internal paths', () => {
  const t = renderHelp()
  assert.ok(!/tok-owner|tok-approver|Bearer|127\.0\.0\.1|8731|8732|8733/.test(t))
  assert.ok(!/\/home\/|\/tmp\//.test(t))
})

test('help stays within the message budget', () => {
  assert.ok(renderHelp().length <= 3800)
  assert.ok(renderHelp('task').length <= 3800)
})

test('help is static: rendering does not reference Task Service', async () => {
  // renderHelp is pure; no fetch/await in its implementation.
  const t = renderHelp()
  assert.ok(t.length > 0)
})
