/**
 * Minimal durable inbound inbox (R6-B1 P0-4).
 *
 * Scope is deliberately small: make an inbound post observable across a crash
 * and prevent a duplicate frame from starting a second Agent turn. It is NOT a
 * full delivery queue and it does NOT replay unknown outcomes.
 *
 * Record lifecycle:
 *   received   -> handler started
 *   dispatched -> Agent accepted the message (followup/steer resolved)
 *   skipped    -> admission rejected it on purpose (no turn)
 *   failed     -> handler threw; the frame was not committed to `seen`
 *   unknown    -> a crash left it before `dispatched`; never replayed blindly
 *
 * A retry is only safe while the record is absent or `failed`; anything else
 * means "a turn may already have run", which must go to a human, not to a retry.
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ID = /^[A-Za-z0-9._:-]{1,128}$/

export function createInbox({ dir, logger, staleMs = 120_000 } = {}) {
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }) } catch { /* reported by caller */ }

  const pathOf = (postId) => join(dir, `${postId}.json`)

  /** Bound the directory: terminal records older than maxAgeMs are removed. */
  function prune({ maxAgeMs = 24 * 60 * 60 * 1000, maxFiles = 2000, now = Date.now() } = {}) {
    let removed = 0
    let names = []
    try { names = readdirSync(dir) } catch { return removed }
    const terminal = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -'.json'.length)
      const record = read(id)
      if (!record) continue
      const updated = record.updatedAt || record.at || 0
      if (record.status !== 'received' && record.status !== 'dispatched') {
        if (now - updated > maxAgeMs) { try { unlinkSync(pathOf(id)) ; removed += 1 } catch { /* ignore */ } }
        else terminal.push({ id, updated })
      }
    }
    if (terminal.length > maxFiles) {
      terminal.sort((a, b) => a.updated - b.updated)
      for (const row of terminal.slice(0, terminal.length - maxFiles)) {
        try { unlinkSync(pathOf(row.id)); removed += 1 } catch { /* ignore */ }
      }
    }
    return removed
  }

  function read(postId) {
    if (!ID.test(String(postId))) return null
    try { return JSON.parse(readFileSync(pathOf(postId), 'utf8')) } catch { return null }
  }

  function write(postId, record) {
    const path = pathOf(postId)
    const tmp = `${path}.tmp.${process.pid}`
    writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 })
    renameSync(tmp, path)
  }

  return {
    dir,

    /** Start (or resume) a record. Returns the record, or null when untrackable. */
    begin(postId, meta = {}) {
      if (!ID.test(String(postId))) return null
      const existing = read(postId)
      if (existing) {
        // A duplicate frame while the first is in flight must not start a turn.
        return existing
      }
      const record = { postId: String(postId), status: 'received', at: Date.now(), ...meta }
      try { write(postId, record) } catch (error) { logger?.warn?.(`inbox write failed: ${error.message}`); return null }
      return record
    },

    setStatus(postId, status, extra = {}) {
      if (!ID.test(String(postId))) return null
      const record = read(postId) || { postId: String(postId), at: Date.now() }
      const next = { ...record, ...extra, status, updatedAt: Date.now() }
      try { write(postId, next) } catch (error) { logger?.warn?.(`inbox update failed: ${error.message}`) }
      return next
    },

    get: read,

    /**
     * Crash recovery: anything still `received` after `staleMs` may have had a
     * turn started. Never replay it; mark it `unknown` for a human to inspect.
     * @returns {string[]} post ids marked unknown
     */
    prune,

    recover(now = Date.now()) {
      const marked = []
      let names = []
      try { names = readdirSync(dir) } catch { return marked }
      for (const name of names) {
        if (!name.endsWith('.json')) continue
        const postId = name.slice(0, -'.json'.length)
        const record = read(postId)
        if (!record) continue
        // `received` may have crashed before any Agent call; `dispatched` may
        // have reached `followup` before the process died. Neither outcome is
        // knowable from disk, so both become `unknown` and are never replayed.
        if ((record.status === 'received' || record.status === 'dispatched')
            && now - (record.at || 0) > staleMs) {
          this.setStatus(postId, 'unknown', { reason: `crashed in state ${record.status}` })
          marked.push(postId)
        }
      }
      if (marked.length) {
        logger?.warn?.(`inbox recovery: ${marked.length} inbound message(s) marked unknown (not replayed)`)
      }
      return marked
    },
  }
}
