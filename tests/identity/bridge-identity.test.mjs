// DSH-MATTERMOST-021-A / Worker A — adversarial identity tests for the
// Mattermost approval bridge (`approvals.js`) and its identity provenance.
//
// These tests do NOT check the happy path.  Each one tries to get a forged,
// borrowed, replayed or expired principal accepted by the bridge and asserts
// the *actual* outcome.
//
// Tags (mirrored in the project adversarial-test plan):
//   [BLOCKED]    the bridge refuses the attack; the assertion pins the refusal.
//   [GAP]        the attack succeeds at this layer.  The assertion documents the
//                vulnerable behaviour; a later fix flips the assertion.
//   [STRENGTH]   an adjacent property that genuinely holds.
//   [UNVERIFIED] the bridge has no input that could decide it (e.g. account
//                deactivation, natural-person identity).
//
// Trust-boundary note that shapes every case below: the bridge receives the
// decision identity as a plain `userId` argument (approvals.js:650).  In
// production index.js supplies it from a Mattermost WebSocket frame
// (`reaction.user_id`, `post.user_id`), which the Mattermost *server* has
// authenticated (mattermost.js:227-235, 283-302).  The bridge itself proves
// nothing about who the caller is — that is exactly what these tests pin down.
//
// Run: node --test tests/identity/bridge-identity.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createApprovalBridge } from '../../approvals.js'
import { countWebPrincipals } from '../../web-route.js'

const BOT = 'bot0'
const CHANNEL = 'chan00000000000000000001'
const DM = 'dmchan000000000000000001'
const U_ALICE = 'user-alice-000000000001'
const U_MALLORY = 'user-mallory-0000000002'
const U_ASKER = 'user-asker-000000000003'

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms))
const never = () => new Promise(() => {})

function webRoute(approvers = [U_ALICE]) {
  return {
    mode: 'actionable', reason: 'dm-target', botId: BOT, channelId: DM,
    rootId: undefined, chatKey: `dm:${DM}`, chatKind: 'dm', targetKind: 'dm',
    oneToOne: true, approverMatch: true, approvers, priority: 'binding',
  }
}

function request(callId = 'call-1') {
  return {
    agent: { session: { id: 'web-session-1' } },
    toolName: 'bash',
    callId,
    reason: 'synthetic reason',
    displayReason: { zh: '合成原因' },
    signal: undefined,
  }
}

/**
 * Build one bridge.  `mode: 'own'` = a Mattermost-conversation agent request
 * (no approver list); `mode: 'web'` = a DSH Web request whose decision card is
 * a DM to the single configured approver.
 */
function makeBridge({ mode = 'web', allowed = [U_ALICE], approvers = [U_ALICE], asker = U_ASKER } = {}) {
  const calls = { audit: [], sent: [], updated: [], warns: [] }
  const allowedSet = new Set(allowed.map(String))
  let postSeq = 0
  const bridge = createApprovalBridge({
    logger: {
      info: () => {},
      warn: (message) => calls.warns.push(String(message)),
      error: (message) => calls.warns.push(`ERROR ${message}`),
    },
    config: { approvalEnabled: true, approvalTimeoutMs: 30_000, cardArguments: 'off' },
    deps: {
      lookupTarget: mode === 'own'
        ? (sessionId) => (sessionId === 'web-session-1'
          ? {
              botId: BOT, chatKey: `ch:${CHANNEL}`, chatKind: 'ch',
              channelId: CHANNEL, rootId: undefined, userId: asker, botUsername: 'dsh',
            }
          : undefined)
        : () => undefined,
      isAuthorized: (_botId, userId) => allowedSet.has(String(userId)),
      sendCard: async (...args) => {
        calls.sent.push(args)
        postSeq += 1
        return `post-${postSeq}`
      },
      updateCard: async (...args) => {
        calls.updated.push(args)
        return true
      },
      audit: (record) => calls.audit.push(record),
      readToolArguments: async () => undefined,
      resolveWebRoute: async () => (mode === 'web' ? webRoute(approvers) : undefined),
    },
  })
  return { bridge, calls, allowedSet }
}

function decide(h, requestId, userId, overrides = {}) {
  return h.bridge.decide({
    requestId,
    userId,
    botId: BOT,
    channelId: overrides.channelId ?? (overrides.web === false ? CHANNEL : DM),
    decision: overrides.decision ?? 'approved',
    via: 'reaction',
  })
}

async function pendingId(h, botId = BOT) {
  const rows = h.bridge.pendingFor(botId)
  assert.ok(rows.length >= 1, 'expected one pending approval request')
  return rows[0].id
}

// ==========================================================================
// B1 — the bridge takes identity as a bare argument
// ==========================================================================
test('B1 [GAP] a web card is approved by any caller that supplies the approver string', async (t) => {
  const h = makeBridge({ mode: 'web' })
  t.after(() => h.bridge.dispose())
  const done = h.bridge.handle(request(), never)
  await tick()
  const id = await pendingId(h)

  // This call is indistinguishable from a real reaction frame: the bridge has
  // no credential, no session, no signature — only the string it is handed.
  const result = decide(h, id, U_ALICE)
  assert.equal(result.ok, true)
  assert.equal(result.code, 'ok')
  assert.equal(await done, 'allowed-once')
  await tick()
  assert.equal(h.calls.audit.length, 1)
  assert.equal(h.calls.audit[0].decidedBy, U_ALICE)
  assert.equal(h.calls.audit[0].outcome, 'approved')
})

test('B2 [BLOCKED] an allowlisted non-approver cannot decide a web card', async (t) => {
  const h = makeBridge({ mode: 'web', allowed: [U_ALICE, U_MALLORY], approvers: [U_ALICE] })
  t.after(() => h.bridge.dispose())
  const done = h.bridge.handle(request(), never)
  await tick()
  const id = await pendingId(h)

  const result = decide(h, id, U_MALLORY)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'not-allowed')
  assert.equal(h.bridge.pending(id).outcome, 'pending')
  assert.equal(h.calls.audit.length, 0)
  h.bridge.dispose()
  assert.equal(await done, 'cancelled')
})

// ==========================================================================
// B3 — Mattermost-origin requests have no per-request approver scope
// ==========================================================================
test('B3a [FIXED] a non-initiator cannot decide another user\'s Mattermost request', async (t) => {
  const h = makeBridge({ mode: 'own', allowed: [U_ALICE, U_MALLORY], asker: U_ALICE })
  t.after(() => h.bridge.dispose())
  const done = h.bridge.handle(request(), never)
  await tick()
  const id = await pendingId(h)
  const serialized = h.bridge.pending(id)
  assert.equal(serialized.askerUserId, U_ALICE)
  assert.equal(serialized.approvers, undefined, 'Mattermost-origin cards carry no approver list')

  // R6-B1 P0-3: Mallory is allowed for the bot but is NOT the initiator: refused.
  const result = decide(h, id, U_MALLORY, { web: false })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'not-initiator')
  assert.equal(h.bridge.pending(id).outcome, 'pending')

  // The initiator can still decide, and the audit records the real asker.
  const byAlice = decide(h, id, U_ALICE, { web: false })
  assert.equal(byAlice.ok, true)
  assert.equal(await done, 'allowed-once')
  await tick()
  assert.equal(h.calls.audit[0].decidedBy, U_ALICE)
  assert.equal(h.calls.audit[0].asker, U_ALICE)
})

test('B3b [GAP/design] the asker can approve their own request (no separation)', async (t) => {
  const h = makeBridge({ mode: 'own', allowed: [U_ALICE], asker: U_ALICE })
  t.after(() => h.bridge.dispose())
  const done = h.bridge.handle(request(), never)
  await tick()
  const id = await pendingId(h)
  const result = decide(h, id, U_ALICE, { web: false })
  assert.equal(result.ok, true)
  assert.equal(await done, 'allowed-once')
})

// ==========================================================================
// B4 — authorization is re-checked at decision time (no stale context)
// ==========================================================================
test('B4 [STRENGTH] removing the user from the allowlist voids a pending card', async (t) => {
  const h = makeBridge({ mode: 'own', allowed: [U_ALICE], asker: U_ALICE })
  t.after(() => h.bridge.dispose())
  const done = h.bridge.handle(request(), never)
  await tick()
  const id = await pendingId(h)

  h.allowedSet.delete(U_ALICE)                 // operator revokes access now
  const denied = decide(h, id, U_ALICE, { web: false })
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'not-allowed')
  assert.equal(h.bridge.pending(id).outcome, 'pending')

  h.allowedSet.add(U_ALICE)                    // ...and it can be decided again
  const allowed = decide(h, id, U_ALICE, { web: false })
  assert.equal(allowed.ok, true)
  assert.equal(await done, 'allowed-once')
})

// ==========================================================================
// B5 — replaying a historical decision
// ==========================================================================
test('B5 [BLOCKED] a settled request cannot be re-decided or replayed by reaction', async (t) => {
  const h = makeBridge({ mode: 'web' })
  t.after(() => h.bridge.dispose())
  const done = h.bridge.handle(request(), never)
  await tick()
  const id = await pendingId(h)
  const postId = h.bridge.pending(id).postId
  assert.ok(postId, 'card must be posted before a reaction can route')

  assert.equal(decide(h, id, U_ALICE).ok, true)
  assert.equal(await done, 'allowed-once')
  await tick()

  const replay = decide(h, id, U_ALICE)
  assert.equal(replay.ok, false)
  assert.equal(replay.code, 'settled')

  const routed = h.bridge.handleReaction({
    botId: BOT, userId: U_ALICE, postId, emojiName: 'white_check_mark', removed: false,
  })
  // `settle()` deletes the postId->requestId route, so the reaction is not even
  // routed: false means "closed", not "settled".
  assert.equal(routed, false, 'the reaction route must be closed after settling')
  await tick()
  assert.equal(h.calls.audit.length, 1, 'a replay must not produce a second audit decision')
})

// ==========================================================================
// B6 — replaying the same approval ASK (same callId) is not deduplicated
// ==========================================================================
test('B6 [GAP] two approvals for the same callId are independently decidable', async (t) => {
  const h = makeBridge({ mode: 'own', allowed: [U_ALICE], asker: U_ALICE })
  t.after(() => h.bridge.dispose())
  const first = h.bridge.handle(request('call-duplicate'), never)
  await tick()
  const second = h.bridge.handle(request('call-duplicate'), never)
  await tick()

  const rows = h.bridge.pendingFor(BOT).filter((row) => row.outcome === 'pending')
  assert.equal(rows.length, 2, 'the bridge has no callId idempotency key')
  assert.deepEqual(rows.map((row) => row.callId), ['call-duplicate', 'call-duplicate'])

  const a = decide(h, rows[0].id, U_ALICE, { web: false })
  const b = decide(h, rows[1].id, U_ALICE, { web: false })
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  assert.equal(await first, 'allowed-once')
  assert.equal(await second, 'allowed-once')
  await tick()
  assert.equal(h.calls.audit.length, 2)
})

// ==========================================================================
// B7 — what the audit trail actually records about the decider
// ==========================================================================
test('B7 [GAP] the audit line records only the claimed string, no identity proof', async (t) => {
  const h = makeBridge({ mode: 'web' })
  t.after(() => h.bridge.dispose())
  const done = h.bridge.handle(request(), never)
  await tick()
  const id = await pendingId(h)
  decide(h, id, U_ALICE)
  await done
  await tick()

  const audit = h.calls.audit[0]
  assert.deepEqual(Object.keys(audit).sort(), [
    'asker', 'at', 'botId', 'callId', 'card', 'chatKey', 'decidedBy', 'outcome',
    'requestId', 'sessionId', 'settledBy', 'source', 'toolName', 'via',
  ])
  assert.equal(audit.decidedBy, U_ALICE)
  for (const absent of ['verified', 'accountId', 'authContext', 'identityProof',
                        'signature', 'principal', 'adjudicationId']) {
    assert.equal(audit[absent], undefined, `audit must not claim a field it cannot verify: ${absent}`)
  }
})

// ==========================================================================
// B8 — provenance contract: where the identity string comes from (static scan)
// ==========================================================================
test('B8 [provenance] the server-supplied ids are the only identity source; no ledger link', () => {
  const source = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
  const approvals = source('approvals.js')
  const index = source('index.js')
  const mattermost = source('mattermost.js')
  const webRoute = source('web-route.js')

  // The bridge's decision identity is a destructured plain argument...
  assert.match(approvals, /function decide\(\{\s*requestId,\s*userId,\s*botId,\s*channelId,\s*decision,\s*via\s*\}\)/)
  // ...authorized by an allowlist lookup, before any state change.
  assert.match(approvals, /if \(!deps\.isAuthorized\(botId, userId\)\) return \{ ok: false, code: 'not-allowed' \}/)
  // `/approve <id>` takes the author id Mattermost assigned to the post.
  assert.match(index, /userId:\s*post\.user_id,\s*botId:\s*bot\.id,\s*channelId:\s*post\.channel_id/)
  // A reaction takes the reactor id from the frame.
  assert.match(mattermost, /userId:\s*reaction\.user_id,/)
  assert.match(index, /userId:\s*reaction\.userId,/)
  // There is NO path from a Mattermost approval to the governance adjudication
  // ledger: the bridge never mentions it and its audit line has no ledger field.
  for (const [name, text] of Object.entries({ approvals, index, mattermost, webRoute })) {
    assert.doesNotMatch(text, /adjudicat/i,
      `${name} must not touch the adjudication ledger in this work unit`)
  }
})

// ==========================================================================
// B9 — "one web principal" is a count, not a mapping to the Mattermost approver
// ==========================================================================
test('B9 [UNVERIFIED] countWebPrincipals counts local accounts; no id mapping exists', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh021a-web-auth-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const write = (name, value) => {
    const path = join(dir, name)
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
    return path
  }
  assert.equal(countWebPrincipals(join(dir, 'missing.json')), 0)
  assert.equal(countWebPrincipals(write('one.json', { username: 'alice', passwordHash: 'x' })), 1)
  assert.equal(countWebPrincipals(write('broken.json', '{not json')), 0)
  assert.equal(countWebPrincipals(write('many.json', { users: [{}, {}, {}] })), 3)

  // The module that does the counting states the gap explicitly (web-route.js:145).
  const webRoute = readFileSync(new URL('../../web-route.js', import.meta.url), 'utf8')
  assert.match(webRoute, /no mapping between them and Mattermost\s+\*\s+ids/)
  // Nothing maps a Mattermost user id to a natural person or to this account.
  assert.doesNotMatch(webRoute, /displayName|realName|firstName|lastName|email/i)
})

// ==========================================================================
// B10 — a web card with multiple configured approvers is undecidable
// ==========================================================================
test('B10 [BLOCKED] a web card with two approvers cannot be decided at all', async (t) => {
  const h = makeBridge({ mode: 'web', allowed: [U_ALICE, U_MALLORY], approvers: [U_ALICE, U_MALLORY] })
  t.after(() => h.bridge.dispose())
  const done = h.bridge.handle(request(), never)
  await tick()
  const id = await pendingId(h)
  const result = decide(h, id, U_ALICE)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'not-allowed')
  h.bridge.dispose()
  assert.equal(await done, 'cancelled')
})

// ==========================================================================
// B11 — a decision is scoped to its bot (identity cannot cross bots)
// ==========================================================================
test('B11 [BLOCKED] a decision attributed to another bot is forbidden', async (t) => {
  const h = makeBridge({ mode: 'web' })
  t.after(() => h.bridge.dispose())
  const done = h.bridge.handle(request(), never)
  await tick()
  const id = await pendingId(h)
  const result = h.bridge.decide({
    requestId: id, userId: U_ALICE, botId: 'bot-other',
    channelId: DM, decision: 'approved', via: 'reaction',
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'forbidden')
  assert.equal(h.bridge.pending(id).outcome, 'pending')
  h.bridge.dispose()
  assert.equal(await done, 'cancelled')
})

// ==========================================================================
// B12 — UNVERIFIED: account deactivation / natural-person identity
// ==========================================================================
test('B12 [UNVERIFIED] the bridge cannot observe account deactivation or a natural person', async (t) => {
  const h = makeBridge({ mode: 'web' })
  t.after(() => h.bridge.dispose())
  const done = h.bridge.handle(request(), never)
  await tick()
  const id = await pendingId(h)
  // Only the allowlist is re-checked (B4).  There is no account-status input,
  // no IdP session and no person record in the decision path: the test records
  // the absence rather than asserting that a deactivated account is caught.
  const result = decide(h, id, U_ALICE)
  assert.equal(result.ok, true, 'an active-looking id is all the bridge knows how to check')
  assert.equal(await done, 'allowed-once')
})
