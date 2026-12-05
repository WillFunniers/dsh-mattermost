/**
 * Per-agent execution policy for Mattermost conversations (R6-B2a).
 *
 * This is the plugin's capability boundary, NOT an OS sandbox: the process,
 * user and filesystem are still shared with the Web host. It is default-deny:
 * a tool runs only when its name is on the allowlist AND, for filesystem tools,
 * when the path resolves inside the Mattermost workspace.
 *
 * Why an allowlist instead of a deny list: DSH compositions can mount new tools
 * at any version. A deny list fails open for anything it has not heard of; an
 * allowlist fails closed.
 */
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path'

/** Tools a Mattermost agent may call. Everything else is denied by default. */
export const DEFAULT_ALLOW_TOOLS = Object.freeze([
  // read-only filesystem, path-fenced below
  'read', 'read_image', 'glob', 'grep',
  // Network tools (web_fetch/web_search) are NOT allowed by default: the plugin
  // cannot enforce an egress policy, so a network tool must be an explicit
  // per-deployment opt-in (agentNetworkEnabled).
  // conversation-level tools with no host side effect
  'present', 'skill', 'ask_user_question', 'todo_write',
  'create_goal', 'get_goal', 'update_goal',
  // observe background jobs (kill/list/output); read-only status
  'job_list', 'job_output',
  // agent-tree coordination (delegation tools themselves are not allowed)
  'list_agents', 'send_message', 'wait_agent',
  // this plugin's own durable scheduling
  'schedule_job', 'list_jobs', 'cancel_job',
])

/** Filesystem tools and the argument that names their path. */
export const PATH_TOOLS = Object.freeze({
  read: 'file_path',
  read_image: 'file_path',
  glob: 'path',
  grep: 'path',
})

/** Tools whose paths live in `files[].path` (and are checked one by one). */
export const FILE_LIST_TOOLS = Object.freeze(['present'])

/** Any `~`/`~user` expression is refused: the host expands `~/` to $HOME. */
export function isHomeExpression(value) {
  const raw = String(value ?? '')
  return raw === '~' || /^~[\\/]/.test(raw) || /^~[A-Za-z0-9._-]+([\\/]|$)/.test(raw)
}

/** Path-prefix argument checks are not a security boundary; this is the part
 *  that is enforced, and its limits are documented in the report. */
const SECURED = new WeakMap() // agent -> { signature, state }
export const POLICY_VERSION = '0.3.1'

function realRoot(root) {
  try { return realpathSync(root) } catch { return resolve(root) }
}

/** Resolve one user-supplied path, following symlinks of existing ancestors. */
export function resolveAgainstRoot(input, root) {
  const base = realRoot(root)
  const raw = typeof input === 'string' && input.length ? input : '.'
  const abs = isAbsolute(raw) ? raw : resolve(base, raw)
  let probe = abs
  const tail = []
  for (let i = 0; i < 64; i += 1) {
    if (existsSync(probe)) break
    const parent = dirname(probe)
    if (parent === probe) break
    tail.unshift(basename(probe))
    probe = parent
  }
  let real
  try { real = realpathSync(probe) } catch { real = probe }
  return resolve(real, ...tail)
}

/** Pin the workspace root to its inode, so swapping the directory for a symlink
 *  after policy installation cannot silently widen the allowed tree. */
export function rootIdentity(root) {
  const real = realRoot(root)
  try {
    const st = statSync(real)
    if (!Number.isInteger(st.dev) || !Number.isInteger(st.ino)) {
      return { real, dev: undefined, ino: undefined, ok: false, reason: 'ROOT_INODE_UNAVAILABLE' }
    }
    return { real, dev: st.dev, ino: st.ino, ok: true }
  } catch {
    return { real, dev: undefined, ino: undefined, ok: false, reason: 'ROOT_NOT_FOUND' }
  }
}

export function isInside(root, candidate) {
  const base = realRoot(root)
  return candidate === base || candidate.startsWith(base + sep)
}

/**
 * @returns {{allowed:boolean, reason?:string, resolved?:string}}
 */
export function checkPath(input, root, { sessionCwd, identity } = {}) {
  if (isHomeExpression(input)) {
    return { allowed: false, reason: 'HOME_PATH_EXPRESSION', resolved: String(input) }
  }
  const raw = String(input ?? '.')
  // The host resolves `..` PHYSICALLY (a symlinked directory followed by `..`
  // can leave the workspace even though lexical normalisation looks contained:
  // `ws/link-to-/ + .. + etc/passwd`). Reject any `..` segment outright.
  if (/(^|[\\/])\.\.([\\/]|$)/.test(raw)) {
    return { allowed: false, reason: 'PATH_DOTDOT', resolved: raw }
  }
  const base = realRoot(root)
  // A root that cannot be stat'ed is never a pass, even when the caller did not
  // supply an identity object (direct API use).
  if (!identity && !existsSync(base)) {
    return { allowed: false, reason: 'WORKSPACE_ROOT_UNAVAILABLE:ROOT_NOT_FOUND', resolved: base }
  }
  // An identity we could not capture is NOT a pass: fail closed. This covers a
  // missing workspace, a permission error and an inode we cannot trust.
  if (identity && identity.ok === false) {
    return { allowed: false, reason: `WORKSPACE_ROOT_UNAVAILABLE:${identity.reason || 'UNKNOWN'}`, resolved: base }
  }
  if (identity && identity.dev !== undefined) {
    let now
    try { const st = statSync(base); now = { dev: st.dev, ino: st.ino } } catch { now = undefined }
    if (!now || now.dev !== identity.dev || now.ino !== identity.ino) {
      return { allowed: false, reason: 'WORKSPACE_ROOT_CHANGED', resolved: base }
    }
  }
  const cwd = sessionCwd ? realRoot(sessionCwd) : undefined
  // The host resolves relative paths against the SESSION cwd. The guard may
  // only allow a relative path when that root is provably the workspace.
  if (!isAbsolute(raw)) {
    if (!cwd || cwd !== base) {
      return { allowed: false, reason: 'CWD_MISMATCH', resolved: raw }
    }
  }
  const resolved = resolveAgainstRoot(raw, cwd && !isAbsolute(raw) ? cwd : base)
  if (!isInside(base, resolved)) return { allowed: false, reason: 'PATH_OUTSIDE_WORKSPACE', resolved }
  return { allowed: true, resolved }
}

function toolPath(exec) {
  const name = exec && exec.name
  const field = PATH_TOOLS[name]
  if (!field) return undefined
  const args = exec && exec.arguments
  if (!args || typeof args !== 'object') return undefined
  return { field, value: args[field] }
}

/**
 * Install (or tighten) the policy on one agent.
 *
 * Re-installation is supported: the signature of the effective policy is
 * recorded per agent, and a changed policy installs an ADDITIONAL guard. Guards
 * are additive, so tightening works; loosening cannot remove an older guard
 * (documented, and the safe direction).
 *
 * @returns {{secured:boolean, dispose?:()=>void, reason?:string}}
 */
export function installAgentPolicy(agentCtx, agent, {
  logger, allow = DEFAULT_ALLOW_TOOLS, workspaceRoot, denyExtra = [],
  allowExtra = [], sandboxMode = 'read-only', approvalPolicy = 'ask', requirePolicy = true,
  resolveCwd,
} = {}) {
  if (!agent || typeof agent !== 'object') {
    if (requirePolicy) throw new Error('POLICY_UNAVAILABLE: agent missing')
    return { secured: false, reason: 'agent-missing' }
  }
  const allowSet = new Set([...allow, ...allowExtra])
  const denySet = new Set(denyExtra)
  if (typeof workspaceRoot !== 'string' || workspaceRoot.length === 0) {
    throw new Error('POLICY_UNAVAILABLE: workspaceRoot is required')
  }
  // Normalise away trailing separators: lstat("link/") follows the final
  // symlink on POSIX, which would otherwise trust a symlinked root.
  const root = resolve(workspaceRoot)
  const checked = rootIdentity(root)
  let lstat
  try { lstat = lstatSync(root) } catch { lstat = undefined }
  const isRealDirectory = Boolean(lstat && lstat.isDirectory())
  // A symlink (or anything that is not a real directory) is never a trusted
  // workspace root, even if it resolves to one.
  const ident = isRealDirectory && checked.ok
    ? checked
    : { real: checked.real, dev: undefined, ino: undefined, ok: false,
        reason: isRealDirectory ? (checked.reason || 'ROOT_INODE_UNAVAILABLE') : 'ROOT_NOT_DIRECTORY' }
  const securedState = SECURED.get(agent)
  const previous = securedState ? securedState.state.ident : undefined
  if (securedState) {
    // Re-pinning is allowed only for a genuine recreate at the same canonical
    // path. A swap to a symlink or a different path must never re-target the
    // existing guards (that would silently widen the fence).
    if (!ident.ok) throw new Error(`POLICY_UNAVAILABLE: workspace root unavailable (${ident.reason})`)
    if (previous && previous.ok && ident.real !== previous.real) {
      throw new Error('POLICY_UNAVAILABLE: workspace root path changed; refusing to re-pin')
    }
  } else if (!ident.ok && requirePolicy) {
    throw new Error(`POLICY_UNAVAILABLE: workspace root unavailable (${ident.reason})`)
  }
  const signature = JSON.stringify({
    allow: [...allowSet].sort(), deny: [...denySet].sort(),
    root: realRoot(root), dev: ident.dev, ino: ident.ino, ok: ident.ok,
    sandboxMode, approvalPolicy,
  })
  // All guards for one agent share the mutable identity state, so a workspace
  // recreated with a new inode is re-pinned instead of failing forever.
  if (securedState && securedState.signature === signature) {
    securedState.state.ident = ident
    return { secured: true }
  }
  if (securedState && previous && previous.ok && ident.ok
      && (previous.dev !== ident.dev || previous.ino !== ident.ino)) {
    try { logger?.warn?.('policy re-pin workspace inode changed (same path)') } catch { /* logging only */ }
  }
  const state = securedState ? securedState.state : { ident }
  if (!agentCtx || !agentCtx.tools || typeof agentCtx.tools.guard !== 'function') {
    throw new Error('POLICY_UNAVAILABLE: agentCtx.tools.guard missing')
  }

  const session = agent.session
  if (!session || typeof session.append !== 'function') {
    if (requirePolicy) throw new Error('POLICY_UNAVAILABLE: agent.session missing')
    return { secured: false, reason: 'session-missing' }
  }
  // The host resolves relative paths against the SESSION cwd. Read it now (the
  // header is durable) and re-check it on every call: a session can be resumed
  // with an older cwd, including one outside this workspace.
  const headerCwd = session.header && typeof session.header.cwd === 'string'
    ? session.header.cwd : undefined

  // The effective cwd is the host's workingDirectory projection, not the
  // creation header. It can be moved at runtime (ourselves or another entry),
  // so it must be read on every call; resolving it once would be a bypass.
  const effectiveCwd = (exec) => {
    const agent = exec && exec.agent
    if (agent) {
      try {
        if (typeof resolveCwd === 'function') {
          const live = resolveCwd(agent)
          if (typeof live === 'string' && live) return live
        }
      } catch { /* fall back to the session header */ }
      const header = agent.session && agent.session.header
      if (header && typeof header.cwd === 'string') return header.cwd
    }
    return headerCwd
  }

  const deny = (exec, tool, reason) => {
    try {
      const agent = exec && exec.agent
      const session = agent && agent.session ? String(agent.session.id || '') : ''
      logger?.info?.(`policy deny tool=${tool} reason=${reason} session=${session.slice(0, 12)} policy=${POLICY_VERSION}`)
    } catch { /* logging must never affect enforcement */ }
    return { reason: `TOOL_DENIED_BY_MATTERMOST_POLICY:${reason}` }
  }

  const checkTargets = (exec, raw) => {
    const check = checkPath(raw, root, { sessionCwd: effectiveCwd(exec), identity: state.ident })
    if (!check.allowed) return check.reason
    return undefined
  }

  const dispose = agentCtx.tools.guard((exec) => {
    const name = String((exec && exec.name) || '')
    if (!name) return deny(exec, 'unnamed', 'unnamed')
    if (denySet.has(name)) return deny(exec, name, name)
    if (!allowSet.has(name)) return deny(exec, name, `NOT_ALLOWED`)
    const args = (exec && exec.arguments) || {}

    const target = toolPath(exec)
    if (target) {
      // `glob`/`grep` without a path search the session cwd; require that root.
      if ((name === 'glob' || name === 'grep') && (target.value === undefined || target.value === null || target.value === '')) {
        if (!headerCwd) return deny(exec, name, 'NO_SESSION_CWD')
      }
      const raw = target.value === undefined || target.value === null || target.value === ''
        ? (name === 'glob' || name === 'grep' ? '.' : target.value)
        : target.value
      const denial = checkTargets(exec, raw)
      if (denial) return deny(exec, name, denial)
    }
    if (FILE_LIST_TOOLS.includes(name)) {
      const files = args.files
      if (!Array.isArray(files) || files.length === 0) {
        return deny(exec, name, 'PRESENT_NO_FILES')
      }
      for (const entry of files) {
        const raw = entry && typeof entry === 'object' ? entry.path : undefined
        if (typeof raw !== 'string' || !raw) {
          return deny(exec, name, 'PRESENT_BAD_PATH')
        }
        const denial = checkTargets(exec, raw)
        if (denial) return deny(exec, name, denial)
      }
    }
    if ((name === 'glob' || name === 'grep') && typeof args.pattern === 'string'
        && /(^|[\\/])\.\.([\\/]|$)/.test(args.pattern)) {
      return deny(exec, name, 'PATTERN_ESCAPE')
    }
    return undefined
  })

  // Defence in depth: restrict is all-or-nothing on known names, so a failure
  // must not be fatal; the guard above is authoritative.
  if (typeof agentCtx.tools.restrict === 'function') {
    try { agentCtx.tools.restrict({ allow: [...allowSet] }) } catch { /* guard is authoritative */ }
  }

  // Same events the host helpers append. They only fill MISSING knobs on
  // agent/created, so they must be appended here, before publication.
  session.append('sandbox/mode', { mode: sandboxMode })
  session.append('approval/policy', { policy: approvalPolicy })

  state.ident = ident
  SECURED.set(agent, { signature, state })
  return { secured: true, dispose }
}

/** True when this exact agent object already has the policy installed. */
export function isAgentSecured(agent) {
  return Boolean(agent) && SECURED.has(agent)
}

/**
 * Ensure a live/adopted agent is secured. Setup() covers agents we create; this
 * covers agents another component created (e.g. Web) and we adopt by session id.
 */
export function ensureAgentPolicy(agent, options = {}) {
  if (!agent) return { secured: false, reason: 'agent-missing' }
  // Do NOT short-circuit on "already secured": installAgentPolicy compares the
  // stored signature, so a changed allow/deny/root tightens a live agent while
  // an unchanged policy is a no-op.
  const ctx = agent.ctx
  if (!ctx) {
    // An agent already secured by setup() has no need for ctx; a policy change
    // cannot be applied without it, so that case fails closed.
    if (isAgentSecured(agent)) return { secured: true, reason: 'ctx-unavailable' }
    if (options.requirePolicy !== false) throw new Error('POLICY_UNAVAILABLE: adopted agent has no ctx')
    return { secured: false, reason: 'no-ctx' }
  }
  return installAgentPolicy(ctx, agent, options)
}
