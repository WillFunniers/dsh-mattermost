/**
 * Mattermost transport: WebSocket in, REST out.
 *
 * Reuses the patterns already proven in production by mattermost-mcp/server.mjs
 * and bridge.mjs:
 *   - Bearer header auth on the WS upgrade (verified against the live server:
 *     a header-authenticated socket receives `posted`, an unauthenticated one is
 *     closed with 1006 and receives nothing)
 *   - application-level ping every 30s
 *   - `closedByUs` so an intentional stop never schedules a reconnect
 *   - REST backfill on reconnect (`?since=<update_at>`) + a bounded dedup set,
 *     because WS frames are not a durable queue we can rely on across a long drop
 */
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'
import { shortId } from './logsafe.js'

// `ws` ships inside the DSH installation; resolve it there so this plugin needs
// no dependency install of its own. Anchor on a host-provided peer package
// rather than a hard-coded installation path, which differs per machine.
const require = createRequire(import.meta.resolve('@deepseek-ai/dsh-storage-domain'))
const WebSocket = require('ws')

const PING_INTERVAL_MS = 30_000
const DEDUP_MAX = 5_000

export function createMattermostClient({ baseUrl, token, botId = 'bot0', logger, stateFile, debug }) {
  let ws = null
  let pingTimer = null
  let retryDelay = 1_000
  let closedByUs = false
  let started = false
  // `{ onPost, onReaction }` — set by start(). A bare function is still accepted
  // and treated as `onPost`, so nothing that predates reactions has to change.
  let handler = null

  let me = null
  const seen = new Set()
  const seenOrder = []
  let lastSeenAt = 0

  const state = { connected: false, replies: 0, errors: 0, reconnects: 0, backfilled: 0 }

  function log(message) { logger.info(`[mm] ${message}`) }
  function dbg(message) { if (debug) logger.info(`[mm:debug] ${message}`) }

  // ---------------------------------------------------------------- persistence
  function loadState() {
    if (!stateFile || !existsSync(stateFile)) return
    try {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
      if (Number.isFinite(parsed.lastSeenAt)) lastSeenAt = parsed.lastSeenAt
      if (Array.isArray(parsed.seen)) {
        for (const id of parsed.seen.slice(-DEDUP_MAX)) { seen.add(id); seenOrder.push(id) }
      }
      log(`state loaded: ${seen.size} seen, lastSeen=${lastSeenAt}`)
    } catch (error) {
      logger.warn(`state load failed: ${error.message}`)
    }
  }

  function saveState() {
    if (!stateFile) return
    try {
      // Explicit modes: the umask (0022) would otherwise create the directory
      // 0755 and, more importantly, every rewritten state file 0644 — and a
      // `chmod` on the live file would be undone by the next atomic rename.
      mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 })
      const tmp = `${stateFile}.tmp`
      // The mode is applied when the temp file is CREATED, and `rename` carries
      // it onto the target, so the final file stays 0600 after every save.
      writeFileSync(tmp, JSON.stringify({ lastSeenAt, seen: seenOrder.slice(-DEDUP_MAX) }), { mode: 0o600 })
      renameSync(tmp, stateFile)
    } catch (error) {
      logger.warn(`state save failed: ${error.message}`)
    }
  }

  /** postId -> create_at for posts whose handler failed (unresolved). */
  const failedPosts = new Map()
  /** Post ids whose handler is currently running (not yet committed to seen). */
  const processing = new Set()

  /**
   * Advance the backfill watermark without skipping a post whose handler
   * failed: a later success must not move `lastSeenAt` past it, or the retry
   * would never be fetched again.
   */
  function advanceSeen(createdAt) {
    if (!Number.isFinite(createdAt)) return
    let limit = createdAt
    for (const at of failedPosts.values()) limit = Math.min(limit, at - 1)
    if (limit > lastSeenAt) { lastSeenAt = limit; saveState() }
  }

  function noteFailed(post) {
    if (post && post.id && Number.isFinite(post.create_at)) failedPosts.set(post.id, post.create_at)
  }

  function noteHandled(post) {
    if (post && post.id) failedPosts.delete(post.id)
  }

  /** Returns true when this post id is new (and records it). */
  function markSeen(postId) {
    if (seen.has(postId)) return false
    seen.add(postId)
    seenOrder.push(postId)
    if (seenOrder.length > DEDUP_MAX) {
      const dropped = seenOrder.splice(0, seenOrder.length - DEDUP_MAX)
      for (const id of dropped) seen.delete(id)
    }
    return true
  }

  // ---------------------------------------------------------------------- REST
  async function api(method, path, body, { timeoutMs } = {}) {
    const res = await fetch(`${baseUrl}/api/v4/${path.replace(/^\//, '')}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      // Reads used while deciding where to announce an approval must not hang: a
      // stalled probe would delay or lose the announcement. Sends keep the
      // default (no client timeout) because they carry the user's message.
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    })
    if (res.status === 204) return undefined
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(`mattermost ${method} ${path} -> HTTP ${res.status} ${data.message || ''}`.trim())
    return data
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  /**
   * Deliver one message.
   *
   * Two failure modes are handled here rather than dropped by the caller, because
   * a lost answer is worse than a late one:
   *   - transient transport errors (`fetch failed`, 5xx, 429) -> bounded retry
   *   - an unusable thread root (deleted root, 400) -> retry once as a channel post
   * Measured before this existed: 1 reply in 10 was lost to a `fetch failed`
   * during a suspend/resume transition.
   */
  async function send(channelId, message, rootId, props) {
    let useRoot = rootId
    let lastError
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        const result = await api('POST', '/posts', {
          channel_id: channelId,
          message,
          ...(useRoot ? { root_id: useRoot } : {}),
          ...(props ? { props } : {}),
        })
        state.replies += 1
        if (attempt > 1) log(`delivered after ${attempt} attempts`)
        return result
      } catch (error) {
        lastError = error
        const text = String(error && error.message)
        // A rejected thread root is permanent for this send: drop threading, keep the reply.
        if (useRoot && /HTTP 400/.test(text)) {
          logger.warn(`root_id ${String(useRoot).slice(0, 8)} rejected; falling back to a channel post`)
          useRoot = undefined
          continue
        }
        // Transient: back off and retry. Permanent 4xx (other than 400) will not improve.
        const retriable = /fetch failed|HTTP 5\d\d|HTTP 429|ECONNRESET|ETIMEDOUT|socket hang up/i.test(text)
        if (!retriable || attempt === 4) throw error
        await sleep(300 * attempt * attempt)
      }
    }
    throw lastError
  }

  async function sendTyping(channelId) {
    if (!me) return
    try { await api('POST', `/users/${me.id}/typing`, { channel_id: channelId }) } catch { /* best effort */ }
  }

  /** Reads used to place an approval notification must answer quickly or not at all. */
  const PROBE_TIMEOUT_MS = 3_000

  async function fetchUser(userId) {
    try { return await api('GET', `/users/${userId}`, undefined, { timeoutMs: PROBE_TIMEOUT_MS }) } catch { return undefined }
  }

  async function fetchChannel(channelId) {
    try { return await api('GET', `/channels/${channelId}`, undefined, { timeoutMs: PROBE_TIMEOUT_MS }) } catch { return undefined }
  }

  /**
   * Channel members, as `[{ user_id }]`.
   *
   * Needed to answer a question a chat *key* cannot: is this conversation a
   * one-to-one DM? The key is `dm:<channelId>`, which only says the channel was
   * created as a DM — a group DM (type `G`) and a direct channel that gained a
   * third member are both possible. Only the member list can settle it.
   */
  async function fetchMembers(channelId) {
    try { return await api('GET', `/channels/${channelId}/members?per_page=200`, undefined, { timeoutMs: PROBE_TIMEOUT_MS }) } catch { return undefined }
  }

  /**
   * REST catch-up. `since` compares UpdateAt strictly greater, so edits are
   * included; the endpoint caps at 1000 and offers no ordering guarantee, so we
   * page forward until a short batch comes back.
   */
  async function backfill(onPost) {
    if (!lastSeenAt) return 0
    let added = 0
    try {
      const channels = await api('GET', '/users/me/channels')
      for (const channel of channels || []) {
        let since = lastSeenAt
        for (let page = 0; page < 10; page += 1) {
          const list = await api('GET', `/channels/${channel.id}/posts?since=${since}&per_page=200`)
          const posts = Object.values(list?.posts || {})
            .filter((p) => p && p.create_at > lastSeenAt)
            .sort((a, b) => a.create_at - b.create_at)
          if (!posts.length) break
          let failed = false
          for (const post of posts) {
            if (seen.has(post.id) || processing.has(post.id)) continue
            processing.add(post.id)
            let ok = false
            try {
              await onPost(post, channel, true)
              ok = true
            } catch (error) {
              logger.error(`backfill post handler failed: ${error.stack || error.message}`)
            } finally {
              processing.delete(post.id)
            }
            if (!ok) { failed = true; noteFailed(post); break }
            markSeen(post.id)
            noteHandled(post)
            added += 1
            advanceSeen(post.create_at)
          }
          if (failed) break
          const newest = posts[posts.length - 1].create_at
          if (newest <= since || posts.length < 200) break
          since = newest
        }
      }
    } catch (error) {
      logger.warn(`backfill failed: ${error.message}`)
    }
    if (added) { state.backfilled += added; log(`backfilled ${added} message(s)`) }
    saveState()
    return added
  }

  // ----------------------------------------------------------------- WebSocket
  /** Normalize the `start()` argument: a function means "post handler only". */
  function asHandlers(value) {
    if (typeof value === 'function') return { onPost: value, onReaction: null }
    if (value && typeof value === 'object') {
      return {
        onPost: typeof value.onPost === 'function' ? value.onPost : null,
        onReaction: typeof value.onReaction === 'function' ? value.onReaction : null,
      }
    }
    return { onPost: null, onReaction: null }
  }

  /** Parse one reaction frame's `data.reaction` (a JSON string in the protocol). */
  function reactionOf(frame) {
    let reaction = frame.data?.reaction
    if (typeof reaction === 'string') {
      try { reaction = JSON.parse(reaction) } catch { return undefined }
    }
    if (!reaction || typeof reaction !== 'object') return undefined
    if (!reaction.post_id || !reaction.user_id || !reaction.emoji_name) return undefined
    return reaction
  }

  function connect(handlers) {
    if (ws || closedByUs) return
    const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/api/v4/websocket`
    const socket = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` } })
    ws = socket

    socket.on('open', async () => {
      retryDelay = 1_000
      state.connected = true
      log(`websocket connected (bot ${me ? me.username : '?'})`)
      try { await backfill(handlers.onPost) } catch { /* logged inside */ }
    })

    socket.on('message', (raw) => {
      let frame
      try { frame = JSON.parse(String(raw)) } catch { return }
      // Exactly two event families are consumed. Everything else is dropped
      // HERE — before any handler exists to misread it, and before anything can
      // mark a post id as seen. A reaction must never reach the post pipeline:
      // reactions carry no message body, so the post handler would either
      // crash-adjacent no-op or (worse) consume the shared dedup slot.
      if (frame.event === 'posted') {
        let post = frame.data?.post
        if (typeof post === 'string') { try { post = JSON.parse(post) } catch { return } }
        if (!post || !post.id || !post.channel_id || !post.user_id) return
        // `me` decides whether a post is our own. Acting before the identity is
        // known could answer ourselves and start a loop, so an unattributable
        // frame is dropped rather than guessed at. (Normally `me` is known
        // before the socket exists; only the test-only fast resume races it.)
        if (!me) return
        // R6-B1 P0-4: commit to `seen` only after the handler accepted the
        // message, so a thrown/failed handler is retried on the next backfill
        // instead of being silently lost. `processing` prevents a duplicate
        // frame from starting a second turn while the first is in flight.
        if (seen.has(post.id) || processing.has(post.id)) return
        processing.add(post.id)
        const channel = {
          id: post.channel_id,
          type: frame.data?.channel_type,
          name: frame.data?.channel_name,
          display_name: frame.data?.channel_display_name,
        }
        Promise.resolve()
          .then(() => handlers.onPost(post, channel, false))
          .then(() => {
            markSeen(post.id)
            noteHandled(post)
            if (Number.isFinite(post.create_at)) advanceSeen(post.create_at)
          })
          .catch((error) => {
            noteFailed(post)
            logger.error(`post handler failed: ${error.stack || error.message}`)
          })
          .finally(() => processing.delete(post.id))
        return
      }

      if (frame.event === 'reaction_added' || frame.event === 'reaction_removed') {
        if (!handlers.onReaction) return
        const reaction = reactionOf(frame)
        if (!reaction) return
        // Transport-level visibility for approval diagnosis: which reaction,
        // on which post, by whom. Ids are shortened; no message text exists in a
        // reaction frame, so there is nothing else to leak.
        dbg(`reaction ${frame.event === 'reaction_removed' ? 'removed' : 'added'} post=${shortId(reaction.post_id)} ` +
            `user=${shortId(reaction.user_id)} emoji=${reaction.emoji_name}`)
        // Our own acknowledgement reaction must never count as a decision.
        if (me && reaction.user_id === me.id) return
        Promise.resolve(handlers.onReaction({
          removed: frame.event === 'reaction_removed',
          postId: reaction.post_id,
          userId: reaction.user_id,
          emojiName: reaction.emoji_name,
          channelId: reaction.channel_id,
          createAt: reaction.create_at,
        })).catch((error) => logger.error(`reaction handler failed: ${error.stack || error.message}`))
        return
      }
    })

    socket.on('close', (code) => {
      state.connected = false
      ws = null
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null }
      if (closedByUs) return
      state.reconnects += 1
      log(`websocket closed (${code}); reconnect in ${retryDelay}ms`)
      setTimeout(() => connect(handlers), retryDelay)
      retryDelay = Math.min(60_000, retryDelay * 2)
    })

    socket.on('error', (error) => logger.warn(`websocket error: ${error.message}`))

    if (pingTimer) clearInterval(pingTimer)
    pingTimer = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) {
        try { socket.send(JSON.stringify({ seq: Date.now() % 1_000_000, action: 'ping' })) } catch { /* close handler reconnects */ }
      }
    }, PING_INTERVAL_MS)
  }

  // -------------------------------------------------------------------- public
  async function refreshIdentity() {
    try {
      me = await api('GET', '/users/me')
      log(`bot identity: ${me.username} (${shortId(me.id)})`)
      return me
    } catch (error) {
      logger.warn(`users/me failed: ${error.message}`)
      return undefined
    }
  }

  /**
   * @param onPost - handlers, or a bare post handler.
   * @param options.identity - `'await'` (boot: know ourselves before listening)
   *   or `'background'` (fast reconnect: the socket is up immediately and posts
   *   are ignored until the identity arrives).
   */
  async function start(onPost, { identity = 'await' } = {}) {
    if (onPost) handler = asHandlers(onPost)
    if (started) return
    started = true
    closedByUs = false
    loadState()
    if (identity === 'await') await refreshIdentity()
    else void refreshIdentity()
    connect(handler)
  }

  /**
   * TEST-ONLY: hold the transport down so messages genuinely arrive while we are
   * offline, then `resume()` reconnects and the open handler runs backfill.
   * Without this the exponential backoff reconnects in ~1s and the missed-message
   * path is never exercised.
   */
  function suspend() { stop(); return true }
  async function resume() {
    if (!handler) return false
    started = false
    closedByUs = false
    await start(handler, { identity: 'background' })
    return true
  }

  function stop() {
    closedByUs = true
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null }
    const socket = ws
    ws = null
    state.connected = false
    saveState()
    if (socket) { try { socket.close() } catch { /* ignore */ } }
  }

  /**
   * Create one interactive card post and return its id.
   * A missing id is a delivery failure, not a "no card" outcome — callers treat
   * it as such (the approval bridge fails closed rather than waiting forever).
   */
  async function sendCard(channelId, rootId, card) {
    const created = await send(channelId, card.message, rootId, card.props)
    return created && created.id ? String(created.id) : undefined
  }

  /**
   * Rewrite an existing post in place (a card's status line).
   *
   * `PUT /posts/{id}` is author-only, which is why the bot must be the one that
   * posted the card. No retry: a stale card is cosmetic, and retrying an edit
   * during an outage would only delay the caller.
   */
  async function updatePost(postId, card) {
    if (!postId) return false
    await api('PUT', `/posts/${postId}`, { id: postId, message: card.message, props: card.props })
    return true
  }

  /**
   * TEST-ONLY: simulate an abrupt transport loss. Deliberately does NOT set
   * closedByUs, so the close handler treats it as a real drop and reconnects,
   * which is what exercises backfill + dedup.
   */
  function dropSocket() {
    const socket = ws
    if (!socket) return false
    try { socket.terminate ? socket.terminate() : socket.close() } catch { /* ignore */ }
    return true
  }

  return {
    botId,
    start, stop, suspend, resume, send, sendCard, updatePost, sendTyping, fetchChannel, fetchMembers, fetchUser,
    api, state, markSeen, saveState, dropSocket,
    get me() { return me },
  }
}
