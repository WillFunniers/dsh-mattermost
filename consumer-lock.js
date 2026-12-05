/**
 * Process-level single-consumer guard.
 *
 * Why a file lock and not a memory flag: the failure mode this prevents is two
 * DSH processes consuming the same Mattermost bot (duplicate Agent turns). A
 * process-local singleton cannot see the other process at all.
 *
 * Scope: one lock per (stateDir, botId). The state directory is the natural
 * ownership domain: two instances sharing a state directory also share the
 * dedup state and the session map, so they must not both consume.
 *
 * Safety rules:
 *   - acquisition is atomic (`wx` create), never "read then write";
 *   - a lock is only broken when its owner is provably gone (same boot id and
 *     dead pid, or heartbeat older than `staleMs`);
 *   - release only removes a lock we still own (pid + boot id match);
 *   - on any doubt we fail closed: no connection, no consumption.
 */
import {
  closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync,
  unlinkSync, writeFileSync, writeSync, utimesSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'

function readBootId() {
  try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() } catch { return 'unknown' }
}

// Module-level: lock files currently held by THIS process. A second apply in
// the same process must not reclaim the first one's lock, while a lock left by
// a previous (disposed) apply in this process must be reclaimable.
const heldByThisProcess = new Set()

export function createConsumerLock({
  stateDir, botId, logger, staleMs = 120_000, heartbeatMs = 20_000,
} = {}) {
  const dir = join(stateDir, 'locks')
  const file = join(dir, `consumer.${String(botId).replace(/[^A-Za-z0-9._-]/g, '_')}.lock`)
  const bootId = readBootId()
  const owner = { pid: process.pid, bootId, host: hostname(), botId: String(botId) }
  let owned = false
  let beat = null

  function readRecord() {
    try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
  }

  function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
  }

  function age() {
    try { return Date.now() - statSync(file).mtimeMs } catch { return Infinity }
  }

  /** True only when the current file's owner is provably gone. */
  function ownerIsGone(record) {
    // Corrupt/empty file: only reclaim it after the staleness window, otherwise
    // a contender could unlink a lock that is mid-creation.
    if (!record || typeof record !== 'object') return age() > staleMs
    if (record.bootId && record.bootId !== bootId) return true // previous boot
    if (!pidAlive(Number(record.pid))) return true // dead process
    // Our own pid: either another live instance in this process (must NOT be
    // reclaimed) or a lock left behind by a disposed instance (safe to clear).
    if (Number(record.pid) === process.pid) return !heldByThisProcess.has(file)
    // A live process on the same boot OWNS the lock even if its heartbeat is
    // late (blocked event loop, suspended container). Never steal from it.
    return false
  }

  function writeOwner() {
    const tmp = `${file}.tmp.${process.pid}`
    writeFileSync(tmp, JSON.stringify(owner), { mode: 0o600 })
    renameSync(tmp, file)
  }

  function touch() {
    if (!owned) return
    const record = readRecord()
    if (!record || record.pid !== owner.pid || record.bootId !== owner.bootId) return
    try { const now = new Date(); utimesSync(file, now, now) } catch { /* best effort */ }
  }

  return {
    file,
    get owned() { return owned },

    /**
     * @returns {{ok:true} | {ok:false, code:'LOCKED'|'LOCK_IO', holder?:object, error?:string}}
     */
    acquire() {
      try { mkdirSync(dir, { recursive: true, mode: 0o700 }) } catch (error) {
        return { ok: false, code: 'LOCK_IO', error: error.message }
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          // Publish the record atomically: a hard link either appears with the
          // full content or not at all. `open('wx')` alone exposes an empty
          // file between create and write, which a contender could read as a
          // corrupt (therefore stale) lock and steal.
          const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`
          writeFileSync(tmp, JSON.stringify(owner), { mode: 0o600 })
          try { linkSync(tmp, file) } finally { try { unlinkSync(tmp) } catch { /* ignore */ } }
          owned = true
          heldByThisProcess.add(file)
          beat = setInterval(touch, heartbeatMs)
          if (typeof beat.unref === 'function') beat.unref()
          return { ok: true }
        } catch (error) {
          if (error.code !== 'EEXIST') return { ok: false, code: 'LOCK_IO', error: error.message }
          const record = readRecord()
          if (!ownerIsGone(record)) {
            logger?.warn?.(`consumer lock held bot=${botId} pid=${record?.pid ?? '?'} ageMs=${Math.round(age())}`)
            return { ok: false, code: 'LOCKED', holder: record }
          }
          // The previous owner is gone: remove its file and retry exactly once.
          try { unlinkSync(file) } catch { /* someone else may have removed it */ }
        }
      }
      return { ok: false, code: 'LOCKED' }
    },

    release() {
      if (beat) { clearInterval(beat); beat = null }
      if (!owned) return false
      const record = readRecord()
      if (record && record.pid === owner.pid && record.bootId === owner.bootId) {
        try { unlinkSync(file) } catch { /* already gone */ }
      }
      heldByThisProcess.delete(file)
      owned = false
      return true
    },
  }
}
