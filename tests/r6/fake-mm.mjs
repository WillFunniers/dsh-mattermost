// Loopback fake Mattermost for the R6 fault-injection suite.
// Speaks just enough of the v4 API for the REAL ../mattermost.js client.
// No real Mattermost, no DSH host, no model turn.
import http from 'node:http'
import { createRequire } from 'node:module'

import { dshPaths } from './dsh-env.mjs'
const { root: DSH_ROOT } = dshPaths()
let WebSocketServer
try {
  ;({ WebSocketServer } = createRequire(`${DSH_ROOT}/package.json`)('ws'))
} catch (error) {
  try { ;({ WebSocketServer } = createRequire(import.meta.url)('ws')) } catch {
    throw new Error('ws is required by the fake Mattermost server; install ws or set DSH_INSTALL_ROOT to a DSH install that provides it. ' + error.message)
  }
}

export const BOT = { id: 'bot00000000000000000000000001', username: 'testbot', is_bot: true, delete_at: 0 }
export const HUMAN = { id: 'human0000000000000000000001', username: 'alice', is_bot: false, delete_at: 0 }

export async function startFakeMm(opts = {}) {
  const cfg = {
    channelId: 'dmchan000000000000000000001',
    channelType: 'D',
    identityFailures: 0,        // number of /users/me calls that answer 500
    identityDelayMs: 0,         // delay before answering /users/me
    backfillDelayMs: 0,         // delay before answering GET /channels/:id/posts
    rejectRoots: false,         // answer 400 when a POST /posts carries root_id
    sendFailures: [],           // array of status codes consumed by POST /posts, in order
    posts: [],                  // pre-existing posts (backfill source)
    ...opts,
  }
  const channel = {
    id: cfg.channelId,
    type: cfg.channelType,
    name: cfg.channelType === 'D' ? 'dm' : 'chan',
    display_name: 'fake',
  }
  const state = {
    posts: [...(cfg.posts || [])],
    connections: 0,
    totalConnections: 0,
    sockets: new Set(),
    requests: [],
    received: [],       // frames the client sent over WS
    created: [],        // posts created through POST /posts
    identityCalls: 0,
    backfillCalls: 0,
    sendFailures: [...cfg.sendFailures],
  }
  let seq = 0
  const nextId = () => `post${String(++seq).padStart(26, '0')}`

  const server = http.createServer(async (r, res) => {
    const url = new URL(r.url, 'http://127.0.0.1')
    state.requests.push(`${r.method} ${url.pathname}${url.search}`)
    const json = (code, value) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
    let body = {}
    if (r.method === 'POST' || r.method === 'PUT') {
      body = await new Promise((resolve) => {
        const chunks = []
        r.on('data', (c) => chunks.push(c))
        r.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')) } catch { resolve({}) } })
      })
    }

    // ---- control plane --------------------------------------------------
    if (url.pathname === '/__state') return json(200, {
      connections: state.connections,
      totalConnections: state.totalConnections,
      created: state.created,
      requests: state.requests,
      identityCalls: state.identityCalls,
      backfillCalls: state.backfillCalls,
      received: state.received,
      posts: state.posts,
    })
    if (url.pathname === '/__push') {
      const frame = body
      if (frame.post) state.posts.push(frame.post)
      for (const socket of state.sockets) {
        if (socket.readyState === 1) socket.send(JSON.stringify({ event: 'posted', data: frame }))
      }
      return json(200, { pushed: state.sockets.size })
    }
    if (url.pathname === '/__reset') {
      state.created.length = 0; state.received.length = 0; state.requests.length = 0
      return json(200, { ok: true })
    }

    // ---- Mattermost v4 API ----------------------------------------------
    if (url.pathname === '/api/v4/users/me' && r.method === 'GET') {
      state.identityCalls += 1
      if (cfg.identityDelayMs) await new Promise((resolve) => setTimeout(resolve, cfg.identityDelayMs))
      if (cfg.identityFailures > 0) { cfg.identityFailures -= 1; return json(500, { message: 'injected identity failure' }) }
      return json(200, BOT)
    }
    if (url.pathname === '/api/v4/users/me/channels' && r.method === 'GET') {
      return json(200, [channel])
    }
    const chMatch = /^\/api\/v4\/channels\/([A-Za-z0-9_-]+)$/.exec(url.pathname)
    if (chMatch && r.method === 'GET') return json(200, { ...channel, id: chMatch[1] })
    const membersMatch = /^\/api\/v4\/channels\/([A-Za-z0-9_-]+)\/members$/.exec(url.pathname)
    if (membersMatch && r.method === 'GET') {
      return json(200, [{ user_id: BOT.id }, { user_id: HUMAN.id }])
    }
    const listMatch = /^\/api\/v4\/channels\/([A-Za-z0-9_-]+)\/posts$/.exec(url.pathname)
    if (listMatch && r.method === 'GET') {
      state.backfillCalls += 1
      const since = Number(url.searchParams.get('since') || 0)
      if (cfg.backfillDelayMs) await new Promise((resolve) => setTimeout(resolve, cfg.backfillDelayMs))
      const rows = state.posts.filter((p) => (p.update_at || p.create_at) > since)
        .sort((a, b) => a.create_at - b.create_at)
      const posts = {}
      for (const p of rows) posts[p.id] = p
      return json(200, { order: rows.map((p) => p.id), posts, next_post_id: '', prev_post_id: '' })
    }
    if (url.pathname === '/api/v4/posts' && r.method === 'POST') {
      if (state.sendFailures.length) {
        const code = state.sendFailures.shift()
        return json(code, { message: `injected ${code}` })
      }
      if (cfg.rejectRoots && body.root_id) return json(400, { id: 'api.context.invalid_body_param', message: 'invalid root_id' })
      const post = {
        id: nextId(), channel_id: body.channel_id, root_id: body.root_id || '',
        user_id: BOT.id, message: String(body.message ?? ''), props: body.props || {},
        create_at: Date.now(), update_at: Date.now(), delete_at: 0, type: '',
      }
      state.created.push(post)
      state.posts.push(post)
      return json(201, post)
    }
    const putMatch = /^\/api\/v4\/posts\/([A-Za-z0-9_]+)$/.exec(url.pathname)
    if (putMatch && (r.method === 'PUT' || r.method === 'PATCH')) {
      const found = state.posts.find((p) => p.id === putMatch[1])
      if (!found) return json(404, { message: 'no such post' })
      found.message = body.message ?? found.message
      return json(200, found)
    }
    if (url.pathname === '/api/v4/users/me/typing' && r.method === 'POST') return json(200, {})
    return json(404, { message: `fake-mm: no route ${r.method} ${url.pathname}` })
  })

  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (request, socket, head) => {
    if (!/\/api\/v4\/websocket/.test(request.url || '')) { socket.destroy(); return }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request))
  })
  wss.on('connection', (ws) => {
    state.connections += 1
    state.totalConnections += 1
    state.sockets.add(ws)
    ws.on('message', (raw) => { try { state.received.push(JSON.parse(String(raw))) } catch { state.received.push(String(raw)) } })
    ws.on('close', () => { state.sockets.delete(ws); state.connections = Math.max(0, state.connections - 1) })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    channel,
    state,
    cfg,
    async pushPosted(post, { channelType = cfg.channelType } = {}) {
      const frame = { post, channel_type: channelType, channel_name: channel.name, channel_display_name: channel.display_name }
      state.posts.push(post)
      let pushed = 0
      for (const socket of state.sockets) {
        if (socket.readyState === 1) { socket.send(JSON.stringify({ event: 'posted', data: frame })); pushed += 1 }
      }
      return pushed
    },
    /** Push a raw frame to every connected socket (fault injection: duplicate/bad frames). */
    sendRaw(frame) {
      for (const socket of state.sockets) if (socket.readyState === 1) socket.send(typeof frame === 'string' ? frame : JSON.stringify(frame))
    },
    async close() {
      for (const socket of state.sockets) { try { socket.terminate() } catch { /* ignore */ } }
      await new Promise((resolve) => wss.close(resolve))
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

export function makePost(overrides = {}) {
  return {
    id: `post${Math.random().toString(36).slice(2, 18)}`,
    channel_id: 'dmchan000000000000000000001',
    root_id: '',
    user_id: HUMAN.id,
    message: 'hello',
    create_at: Date.now(),
    update_at: Date.now(),
    delete_at: 0,
    type: '',
    props: {},
    ...overrides,
  }
}
