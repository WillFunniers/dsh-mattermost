/**
 * Agent lifecycle for one Mattermost conversation.
 *
 * The whole point of the plugin architecture: the agent is created IN THIS
 * PROCESS, so `dsh web` and Mattermost share one live agent per session and no
 * cross-process session.lock (flock) contention can occur.
 *
 * FROZEN resolution order — exactly what the web host itself does
 * (dsh-api-session-controller `createOrAdopt`):
 *   1. live agent in this process      -> reuse it (never re-resume)
 *   2. persisted session on disk       -> agents.resume()
 *   3. neither                         -> agents.create()
 *
 * Existence is probed with `sessionQuery.observeSession(id)`, NOT
 * `sessionPersistence.list()` — list() returns snapshots ({header,...}) in
 * 0.1.7-rc.1, so `.id` on an element is undefined and every session would look
 * missing (the exact bug that made dsh-messaging always call create()).
 *
 * S1 (idle eviction): a live agent holds an open session.lock descriptor for as
 * long as it lives, and DSH has no idle reaper of its own. Measured: 100 short
 * tasks left 104 live agents and 104 session.lock FDs, forever. `sweep()`
 * releases agents that are idle past the TTL — never a running one, never one
 * with recent activity. Sessions stay durable, so the next message for an
 * evicted session takes the already-tested observeSession -> resume path and
 * continues in the SAME sessionId with the SAME history.
 */
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { installAgentPolicy } from './agent-policy.js'

const NOT_FOUND = 'SESSION_QUERY_SESSION_NOT_FOUND'

export function createAgentManager(ctx, { logger, cwd, idleTtlMs = 30 * 60_000, onEvict, policy } = {}) {
  /** sessionId -> AgentHandle (kept whole, so dispose() stays reachable) */
  const handles = new Map()
  /** sessionId -> in-flight creation promise (single-flight) */
  const creations = new Map()
  /** sessionId -> last inbound/outbound activity timestamp */
  const activity = new Map()

  function touchActivity(sessionId) {
    activity.set(sessionId, Date.now())
  }

  function installSelection(agentCtx) {
    const defaults = ctx.get('agentDefaultModel')
    if (!defaults || typeof defaults.currentSelection !== 'function') return
    // DSH 0.2.2-rc.5 changed this API to a single argument: it only installs
    // the model-switch notice listener and no longer accepts a selection
    // adapter. The old second argument was silently ignored, so the plugin's
    // per-session override intent is dropped here (functional limitation, not
    // a security change); modelOptions() below still reports the default.
    installModelSelection(agentCtx)
  }

  // One place for the effective policy options; used by setup(), adoption and
  // the creation fallback. Declared at manager scope so all three see it.
  const workingDirectory = (holder) => {
    try {
      if (holder && typeof holder.get === 'function') {
        const svc = holder.get('workingDirectory')
        if (svc) return svc
      }
    } catch { /* fall through to the manager context */ }
    try { return ctx.get('workingDirectory') } catch { return undefined }
  }

  const effectiveCwd = (agent) => {
    const svc = workingDirectory(agent && agent.ctx)
    try { if (svc && typeof svc.get === 'function') return svc.get(agent.session) } catch { /* ignore */ }
    return agent && agent.session && agent.session.header ? agent.session.header.cwd : undefined
  }

  // The host resolves tool paths against the Session's *working directory*
  // projection, not the creation header. Point that projection at our
  // workspace for every agent we create, resume or adopt, then let the guard
  // read the same projection back (resolveCwd).
  const alignWorkspace = async (holder, agent) => {
    const svc = workingDirectory(holder)
    if (!svc || typeof svc.set !== 'function' || typeof svc.get !== 'function') {
      throw new Error('POLICY_UNAVAILABLE: workingDirectory service missing')
    }
    const current = svc.get(agent.session)
    if (current !== cwd) await svc.set(agent, cwd)
    return svc
  }

  const policyOptions = () => ({ logger, ...(policy || {}), resolveCwd: effectiveCwd })

  const secureAgent = async (holder, agent) => {
    if (!policy || policy.enabled === false) return
    await alignWorkspace(holder, agent)
    const result = installAgentPolicy(holder, agent, policyOptions())
    // `requireAgentPolicy:false` may return { secured:false } instead of throwing.
    // Never hand an unguarded agent to a Mattermost turn.
    if (!result || result.secured !== true) {
      throw new Error('POLICY_UNAVAILABLE: policy was not installed (fail-closed)')
    }
  }

  async function composeSetup() {
    const presets = ctx.get('agentPresets')
    // R6-B1 P0-5: the preset must be mounted FIRST so its tools are in the
    // ancestor scope and can be masked by tools.restrict/guard afterwards.
    const applyPolicy = async (agentCtx, agent) => {
      await secureAgent(agentCtx, agent)
    }
    if (!presets) {
      return {
        agentPreset: undefined,
        setup: async (agentCtx, agent) => {
          installSelection(agentCtx)
          await applyPolicy(agentCtx, agent)
        },
      }
    }
    const resolved = await presets.resolve(undefined)
    return {
      agentPreset: resolved && resolved.id,
      setup: async (agentCtx, agent) => {
        installSelection(agentCtx)
        await presets.mount(agentCtx, resolved.id)
        await applyPolicy(agentCtx, agent)
      },
    }
  }

  function modelOptions() {
    const defaults = ctx.get('agentDefaultModel')
    const sel = defaults && typeof defaults.currentSelection === 'function' ? defaults.currentSelection() : undefined
    return sel ? { provider: sel.provider, model: sel.model } : {}
  }

  /** True when the session is persisted and observable. Never uses list(). */
  async function sessionExists(sessionId) {
    const query = ctx.get('sessionQuery')
    if (!query || typeof query.observeSession !== 'function') {
      logger.warn('sessionQuery.observeSession unavailable; falling back to resume-then-create')
      return undefined
    }
    try {
      await query.observeSession(sessionId)
      return true
    } catch (error) {
      if (error && error.code === NOT_FOUND) return false
      logger.warn(`observeSession(${sessionId}) failed: ${error.message}`)
      return undefined
    }
  }

  async function open(sessionId) {
    const composition = await composeSetup()
    const agentOptions = modelOptions()
    const setup = composition.setup
    const meta = { cwd, ...(composition.agentPreset ? { agentPreset: composition.agentPreset } : {}) }

    const exists = await sessionExists(sessionId)
    if (exists === true) {
      return ctx.agents.resume({ resumeSessionId: sessionId, agentOptions, setup })
    }
    if (exists === false) {
      return ctx.agents.create({ sessionId, meta, agentOptions, setup })
    }
    try {
      return await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions, setup })
    } catch (error) {
      logger.warn(`resume(${sessionId}) failed (${error.message}); attempting create`)
      return ctx.agents.create({ sessionId, meta, agentOptions, setup })
    }
  }

  /**
   * Resolve the live agent for a session id, creating or resuming it at most once.
   * Concurrent callers for the same id share one creation promise.
   */
  async function ensureAgent(sessionId) {
    const live = ctx.agents.get(sessionId)
    if (live) {
      // R6-B2a: an adopted agent may have been created by another entry (Web)
      // and therefore never passed through our setup(). Secure it before use,
      // and fail closed if the policy cannot be installed.
      if (policy && policy.enabled !== false) await secureAgent(live.ctx, live)
      if (!handles.has(sessionId)) {
        // Track it for activity/eviction bookkeeping, but never force-dispose an
        // agent another entry owns (that would interfere with Web). Releasing it
        // from OUR map is all this plugin may do on unload.
        handles.set(sessionId, {
          agent: live,
          adopted: true,
          async dispose() { handles.delete(sessionId) },
        })
      }
      touchActivity(sessionId)
      return live
    }

    let creation = creations.get(sessionId)
    if (!creation) {
      creation = (async () => {
        const wasLive = Boolean(ctx.agents.get(sessionId))
        const handle = await open(sessionId)
        if (policy && policy.enabled !== false) await secureAgent(handle.agent.ctx, handle.agent)
        handles.set(sessionId, handle)
        touchActivity(sessionId)
        logger.info(`agent ready session=${sessionId} ${wasLive ? '(adopted)' : ''}`.trim())
        return handle.agent
      })()
        .catch(async (error) => {
          const concurrent = ctx.agents.get(sessionId)
          if (concurrent) {
            // R6-B2a-R2: never hand back an agent that bypassed setup().
            if (policy && policy.enabled !== false) await secureAgent(concurrent.ctx, concurrent)
            return concurrent
          }
          throw error
        })
        .finally(() => { creations.delete(sessionId) })
      creations.set(sessionId, creation)
    }
    return creation
  }

  async function disposeAgent(sessionId) {
    const handle = handles.get(sessionId)
    handles.delete(sessionId)
    activity.delete(sessionId)
    if (!handle) return false
    try { await handle.dispose() } catch (error) { logger.warn(`dispose(${sessionId}) failed: ${error.message}`) }
    return true
  }

  async function disposeAll() {
    const owned = [...handles.values()]
    handles.clear()
    activity.clear()
    for (const handle of owned) {
      try { await handle.dispose() } catch (error) { logger.warn(`dispose failed: ${error.message}`) }
    }
  }

  /**
   * Release agents that have been idle past the TTL.
   *
   * Guards, in order:
   *   - never a running agent (a queued followup keeps status 'running')
   *   - never an agent with activity newer than the TTL
   *   - never while a creation for that id is still in flight
   *
   * The session itself is untouched: mapping, durable log and history all remain,
   * so the next message resumes the SAME sessionId.
   */
  async function sweep(now = Date.now()) {
    const evicted = []
    for (const [sessionId, handle] of [...handles]) {
      if (creations.has(sessionId)) continue
      let status
      try { status = handle.agent.status } catch { status = undefined }
      if (status === 'running') { touchActivity(sessionId); continue }
      const last = activity.get(sessionId)
      if (last === undefined) { touchActivity(sessionId); continue }
      if (now - last < idleTtlMs) continue

      handles.delete(sessionId)
      activity.delete(sessionId)
      try {
        await handle.dispose()
        evicted.push(sessionId)
        logger.info(`evicted idle agent session=${sessionId} idleMs=${now - last}`)
        if (typeof onEvict === 'function') onEvict(sessionId)
      } catch (error) {
        logger.warn(`evict(${sessionId}) failed: ${error.message}`)
      }
    }
    return evicted
  }

  return { ensureAgent, disposeAgent, disposeAll, touchActivity, sweep, handles, activity }
}
