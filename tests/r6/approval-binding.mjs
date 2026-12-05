// Initiator-binding check that can run against any approvals.js build:
//   APPROVALS_PATH=/path/to/approvals.js node tests/r6/approval-binding.mjs
const path = process.env.APPROVALS_PATH || new URL('../../approvals.js', import.meta.url).pathname
const { createApprovalBridge } = await import(path)
const logger = { info() {}, warn() {}, error() {} }
let pass = 0, fail = 0
const ok = (n, c, d = '') => { c ? pass++ : fail++; console.log(`RESULT ${c ? 'PASS' : 'FAIL'} ${n}${c ? '' : ' :: ' + d}`) }

function bridgeFor(initiator) {
  return createApprovalBridge({
    logger,
    config: { approvalEnabled: true, approvalTimeoutMs: 300000, cardArguments: 'masked' },
    deps: {
      initiatorFor: () => initiator,
      lookupTarget: () => ({ botId: 'bot0', chatKey: 'dm:c', chatKind: 'dm', channelId: 'c', botUsername: 'testbot', userId: 'last-speaker' }),
      sendCard: async () => 'post-1',
      readToolArguments: async () => '',
      updateCard: async () => true,
      isAuthorized: () => true,
    },
  })
}
async function idOf(bridge) {
  bridge.handle({ agent: { session: { id: 'mm-1' } }, toolName: 'bash', callId: 'c1', reason: 'r' }, () => Promise.resolve('unavailable'))
  for (let i = 0; i < 100; i += 1) {
    const rows = bridge.pendingFor('bot0')
    if (rows.length && rows[0].card === 'posted') return rows[0].id
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('no pending')
}
const b = bridgeFor('alice')
const id = await idOf(b)
const bob = b.decide({ requestId: id, userId: 'bob', botId: 'bot0', channelId: 'c', decision: 'approved', via: 'reaction' })
ok('approval/non-initiator-refused', bob.ok === false, JSON.stringify(bob))
const alice = b.decide({ requestId: id, userId: 'alice', botId: 'bot0', channelId: 'c', decision: 'approved', via: 'reaction' })
ok('approval/initiator-allowed', alice.ok === true, JSON.stringify(alice))
console.log(`\n== summary pass=${pass} fail=${fail}`)
process.exit(fail === 0 ? 0 : 1)
