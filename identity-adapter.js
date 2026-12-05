// DSH-MATTERMOST-021-B / Worker B — REFERENCE ADAPTER (NOT WIRED IN THIS PHASE)
//
// Status: this file is a *reference adapter*.  It is deliberately NOT imported
// by `mattermost.js`, `index.js`, `approvals.js`, `web-route.js` or any other
// production module, and it is not loaded by the Cordis patch.  Wiring it into
// the production plugin path is a later, separately reviewed change: it needs a
// process boundary that hands the transport-owned interaction to the Python
// governance layer (`governance/v2/identity.py`), which does not exist yet.
//
// What it demonstrates
// --------------------
// The Mattermost *server* authenticates the acting account on a WebSocket frame:
//
//   posted          -> data.post.user_id        (server sets it; a client cannot
//                                                 post as another user)
//   reaction_added  -> data.reaction.user_id    (server enforces the reactor id)
//
// Those `user_id` values are transport-owned.  Everything an agent could write —
// message text, `props`, username, display name, `props.from_bot` — is DECLARED
// and must never become `principalId`.  `interactionFromServerFrame()` therefore
// reads only server ids, and `toPythonArguments()` is shaped exactly like the
// Python `governance.v2.identity.from_server_frame(...)` keyword arguments:
//
//     { user_id, post_id, channel_type, request_id, received_at }
//
// `identity.from_server_frame` rejects anything that is not a non-empty
// server-authenticated id, rejects non-`ServerInteraction` objects, and the
// resulting one-shot context is signed with an in-process secret the agent's
// tool surface cannot reach.  This adapter carries no secret and signs nothing.
//
// Honest boundary (T-2 / T-4 / T-5)
// ---------------------------------
// * T-2 (agent fills identity fields): handled by only ever reading the ids
//   above; the adapter has no parameter that takes an agent-declared name.
// * T-4 (attacker controls the plugin process): NOT MITIGATED.  Code inside the
//   process can call this adapter with any synthetic frame object, or call the
//   Python side directly with the authority secret.  A transport-owned id is
//   only as trustworthy as the process that parsed the frame.
// * T-5 (host root / signing key compromise): NOT MITIGATED.
//
// Synthetic data only.  No network, no credentials, no real accounts.

export const REFERENCE_ONLY = true
export const AUTH_METHOD_SERVER_FRAME = 'server-websocket-frame'
export const IDENTITY_PROVIDER = 'mattermost'

//: The only frame event types this adapter understands.  Unknown events are
//: rejected rather than guessed at.
export const SUPPORTED_EVENTS = Object.freeze(['posted', 'reaction_added'])

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

function requireServerId(value, field) {
  if (typeof value !== 'string') {
    throw new TypeError(`${field} must be a server-supplied string`)
  }
  const trimmed = value.trim()
  if (!trimmed) throw new Error(`${field} is empty: no authenticated interaction`)
  if (CONTROL_CHARS.test(trimmed)) throw new Error(`${field} contains control characters`)
  if (trimmed.length > 256) throw new Error(`${field} is implausibly long`)
  return trimmed
}

//: `requestId` is the approval request the *bridge* minted when it posted the
//: card.  It must be resolved bridge-side (e.g. from the pending-request map
//: keyed by the card post id), never taken from user-controlled message text.
function requireBridgeRequestId(value) {
  return requireServerId(value, 'requestId (bridge-minted approval request id)')
}

/**
 * Turn one Mattermost WebSocket frame into the transport-owned interaction that
 * may cross the process boundary.
 *
 * @param {object} input
 * @param {object} input.frame            parsed WebSocket event (`{ event, data }`)
 * @param {string} input.requestId        bridge-minted approval request id
 * @param {string} [input.channelType]    bridge-known channel type when absent in frame
 * @param {number} [input.receivedAt]     epoch seconds; defaults to Date.now()/1000
 * @returns {Readonly<object>} interaction with server-authenticated ids only
 */
export function interactionFromServerFrame ({ frame, requestId, channelType, receivedAt } = {}) {
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
    throw new TypeError('frame must be a parsed WebSocket event object')
  }
  const event = frame.event
  if (!SUPPORTED_EVENTS.includes(event)) {
    throw new Error(`unsupported event ${String(event)}: only server ids are understood`)
  }
  const request = requireBridgeRequestId(requestId)
  const data = frame.data
  if (!data || typeof data !== 'object') {
    throw new Error(`${event} frame has no data object`)
  }

  let userId
  let postId
  let channel
  let interactionId

  if (event === 'posted') {
    const post = data.post
    if (!post || typeof post !== 'object') throw new Error('posted frame has no post')
    // `user_id` is set by the server from the authenticated session.
    userId = requireServerId(post.user_id, 'post.user_id')
    postId = requireServerId(post.id, 'post.id')
    channel = post.channel_id
    interactionId = postId
  } else {
    const reaction = data.reaction
    if (!reaction || typeof reaction !== 'object') {
      throw new Error('reaction_added frame has no reaction')
    }
    userId = requireServerId(reaction.user_id, 'reaction.user_id')
    postId = requireServerId(reaction.post_id, 'reaction.post_id')
    // Upstream Mattermost carries channel_id on the reaction; accept the post
    // fallback for older servers, otherwise leave it empty rather than invent.
    channel = reaction.channel_id ?? data.post?.channel_id
    interactionId = `reaction:${postId}:${userId}:${String(receivedAt ?? Date.now() / 1000)}`
  }

  const at = typeof receivedAt === 'number' ? receivedAt : Date.now() / 1000

  return Object.freeze({
    authMethod: AUTH_METHOD_SERVER_FRAME,
    identityProvider: IDENTITY_PROVIDER,
    // NOTE: these four fields are the transport-owned identity.  There is no
    // field here for username, display name, message text or props.
    userId,
    postId,
    channelType: typeof channelType === 'string' ? channelType : String(channel ?? ''),
    requestId: request,
    interactionId,
    receivedAt: at,
    // Bookkeeping for humans reading a log — not identity, never sent as one.
    referenceOnly: REFERENCE_ONLY
  })
}

/**
 * Shape the interaction exactly like the Python `from_server_frame(**kwargs)`
 * call.  This is the payload that would cross the process boundary.
 *
 * @param {Readonly<object>} interaction result of `interactionFromServerFrame`
 * @returns {Readonly<object>}
 */
export function toPythonArguments (interaction) {
  if (!interaction || interaction.referenceOnly !== true) {
    throw new TypeError('not a reference-adapter interaction')
  }
  return Object.freeze({
    user_id: interaction.userId,
    post_id: interaction.postId,
    channel_type: interaction.channelType,
    request_id: interaction.requestId,
    received_at: interaction.receivedAt
  })
}

/**
 * Reference handoff to the Python governance side.
 *
 * There is no live bridge in this phase.  A production integration must run the
 * `identity.from_server_frame` / `identity.issue` / `approval_flow.decide` calls
 * in a process the agent's tool surface cannot reach (the authority secret must
 * never be readable from the agent process).  Passing `invoke` here is only for
 * tests/demos: it receives the Python-shaped argument object.
 *
 * @param {Readonly<object>} interaction
 * @param {{ invoke?: (args: object) => unknown }} [options]
 */
export function handoffToGovernance (interaction, { invoke } = {}) {
  const args = toPythonArguments(interaction)
  if (typeof invoke !== 'function') {
    throw new Error(
      'reference adapter: no governance process wired in this phase; ' +
      'supply an explicit invoke() only in tests/demos'
    )
  }
  return invoke(args)
}

// Small self-demo: `node identity-adapter.js` prints one synthetic interaction.
// It performs no network I/O and touches no real account.
if (import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const syntheticFrame = {
    event: 'reaction_added',
    data: {
      reaction: {
        user_id: 'test-owner-id',
        post_id: 'test-card-post-id',
        channel_id: 'test-channel-id'
      }
    }
  }
  const interaction = interactionFromServerFrame({
    frame: syntheticFrame,
    requestId: 'test-approval-request-id',
    channelType: 'D'
  })
  process.stdout.write(JSON.stringify({
    referenceOnly: REFERENCE_ONLY,
    pythonArguments: toPythonArguments(interaction)
  }, null, 2) + '\n')
}
