// P0-4 evidence: a failed post handler must not commit the post to `seen`.
//   MM_PATH=/path/to/mattermost.js node tests/r6/delivery-retry.mjs
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startFakeMm, makePost } from './fake-mm.mjs'
const path = process.env.MM_PATH || new URL('../../mattermost.js', import.meta.url).pathname
const { createMattermostClient } = await import(path)
let pass = 0, fail = 0
const ok = (n, c, d = '') => { c ? pass++ : fail++; console.log(`RESULT ${c ? 'PASS' : 'FAIL'} ${n}${c ? '' : ' :: ' + d}`) }
const logger = { info() {}, warn() {}, error() {} }
const dir = mkdtempSync(join(tmpdir(), 'r6b1-retry-'))
const mm = await startFakeMm()
const client = createMattermostClient({ baseUrl: mm.url, token: 'fake-token', botId: 'bot0', logger, stateFile: join(dir, 'state.json') })
let calls = 0
await client.start({
  onPost: async () => { calls += 1; if (calls === 1) throw new Error('handler-failed-once') },
  onReaction: async () => {},
})
const deadline = Date.now() + 5000
while (mm.state.connections !== 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25))
ok('client/connected', mm.state.connections === 1, `connections=${mm.state.connections}`)
const post = makePost({ channel_id: mm.channel.id })
await mm.pushPosted(post)
await new Promise((r) => setTimeout(r, 300))
await mm.pushPosted(post) // same id re-delivered (backfill/reconnect equivalent)
await new Promise((r) => setTimeout(r, 500))
ok('delivery/failed-post-retried', calls >= 2, `handler calls=${calls} (1 means the post was committed to seen before handling)`)
// After the failed post is successfully handled, a newer success must advance
// the watermark past it (otherwise every reconnect re-backfills from the pin).
const second = makePost({ channel_id: mm.channel.id, create_at: post.create_at + 5000 })
await mm.pushPosted(second)
await new Promise((r) => setTimeout(r, 400))
const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
ok('delivery/watermark-advances-after-success', state.lastSeenAt >= second.create_at, `lastSeenAt=${state.lastSeenAt} second=${second.create_at}`)
await client.stop(); await mm.close()
process.exit(fail === 0 ? 0 : 1)
