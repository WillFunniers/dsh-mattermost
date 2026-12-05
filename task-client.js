/**
 * DSH-036 Task Service client for the Mattermost plugin (isolated integration).
 *
 * Identity bridge (test scope): the Mattermost user id is mapped to a Task
 * Service actor token by DSH_TASK_TOKENS (JSON). A missing mapping fails closed.
 * This is NOT the production 021-025 bridge; it is the isolated test seam.
 */
const BASE = process.env.DSH_TASK_URL || 'http://127.0.0.1:8731'

function tokens() {
  try { return JSON.parse(process.env.DSH_TASK_TOKENS || '{}') } catch { return {} }
}

export function actorTokenFor(userId) {
  const humans = new Set((process.env.DSH_TASK_HUMANS || '').split(',').filter(Boolean))
  if (!humans.has(String(userId))) return null
  return tokens()[String(userId)] || null
}

async function call(path, token, init = {}) {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
    signal: AbortSignal.timeout(8000),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(body.error || `HTTP_${res.status}`)
    err.status = res.status
    throw err
  }
  return body
}

export async function handleTaskCommand({ userId, channelId, text }) {
  const token = actorTokenFor(userId)
  if (!token) return '🚫 当前 Mattermost 用户未映射到 Task 身份（fail closed）。'
  const parts = String(text || '').trim().split(/\s+/)
  const sub = parts.shift()
  try {
    if (sub === 'create') {
      const goal = parts.join(' ').trim()
      if (!goal) return '用法：`/dsh-task create <目标>`'
      const task = await call('/api/tasks', token, { method: 'POST', body: JSON.stringify({
        title: goal.slice(0, 80), goal, approver: 'bob',
        entry: { type: 'mattermost', threadId: `${channelId}-${Date.now()}`, channelId },
        plan: { steps: [{ stepId: 's1', action: 'read', tool: 'fs.read',
          resources: ['docs/a.md'], sideEffect: 'none' }], toolScope: ['fs.read'],
          resourceScope: { read: ['docs'], write: [], external: [] }, sideEffects: {},
          acceptanceCriteria: ['summary'], riskLevel: 'LOW', requiresToolApproval: [] },
      }) })
      return `✅ Task 已创建：${task.task.taskId} · 状态 ${task.task.status} · plan v${task.plan.versionNo}`
    }
    if (sub === 'list') {
      const data = await call('/api/tasks', token)
      if (!data.tasks.length) return '当前没有可见 Task。'
      return data.tasks.map(t => `${t.taskId} · ${t.status} · ${t.title}`).join('\n')
    }
    if (sub === 'show') {
      if (!parts[0]) return '用法：`/dsh-task show <taskId>`'
      const d = await call(`/api/tasks/${encodeURIComponent(parts[0])}/detail`, token)
      return `Task ${d.task.taskId}\n状态 ${d.task.status} · version ${d.task.version}\n目标 ${d.task.goal}\n审批 ${d.approval?.status || '-'}`
    }
    if (sub === 'recovery') {
      const action = parts.shift()
      const base = process.env.DSH_RECOVERY_URL || 'http://127.0.0.1:8732'
      async function rcall(path, init = {}) {
        const r = await fetch(base + path, {
          ...init,
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(10000),
        })
        const b = await r.json().catch(() => ({}))
        if (!r.ok) throw Object.assign(new Error(b.error || r.status), { status: r.status })
        return b
      }
      try {
        if (action === 'list') {
          const data = await rcall(`/api/tasks/${encodeURIComponent(parts[0] || '')}/recovery`)
          return data.recoveries.length ? data.recoveries.map(x => `${x.recoveryId} · ${x.status} · ${x.reason}`).join('\n') : '没有恢复记录'
        }
        if (action === 'show' || action === 'evidence') {
          const d = await rcall(`/api/recovery/${encodeURIComponent(parts[0] || '')}`)
          const ev = d.evidence.map(e => `- ${e.stepId} ${e.sourceType} ${e.integrityStatus || ''}`)
          return [`recovery ${parts[0]} ${d.recovery.status}`, `integrity ${d.integrityOk}`, ...ev].join('\n')
        }
        if (action === 'verify') {
          const [rid, stepId, classification, evidenceId] = parts
          const cur = await rcall(`/api/recovery/${encodeURIComponent(rid)}`)
          await rcall(`/api/recovery/${encodeURIComponent(rid)}/verifications`, {
            method: 'POST', body: JSON.stringify({ stepId, classification,
              evidenceIds: [evidenceId], note: 'mattermost',
              expectedVersion: cur.recovery.version }) })
          return `✅ 核验已记录 ${stepId} ${classification}`
        }
        if (action === 'decision') {
          const [rid, decision, stepsArg] = parts
          const cur = await rcall(`/api/recovery/${encodeURIComponent(rid)}`)
          const payload = { decision, reason: 'mattermost',
            idempotencyKey: 'mm-' + rid + '-' + decision,
            expectedVersion: cur.recovery.version }
          // FIX-1: approve must name the steps it authorizes (`approve s2,s3`).
          // Without steps we omit scope so the server raises SCOPE_REQUIRED;
          // deny never carries a scope (it authorizes nothing).
          if (decision === 'approve' && stepsArg) {
            payload.scope = { steps: stepsArg.split(',').map(s => s.trim()).filter(Boolean) }
          }
          await rcall(`/api/recovery/${encodeURIComponent(rid)}/decisions`, {
            method: 'POST', body: JSON.stringify(payload) })
          return `✅ 恢复决定 ${decision} 已记录`
        }
        if (action === 'resume') {
          const cur = await rcall(`/api/recovery/${encodeURIComponent(parts[0])}`)
          const d = await rcall(`/api/recovery/${encodeURIComponent(parts[0])}/resume`, {
            method: 'POST', body: JSON.stringify({ idempotencyKey: 'mm-resume-' + parts[0],
              expectedVersion: cur.recovery.version }) })
          return `▶️ 已恢复：新执行 ${d.intentId} (${d.status})`
        }
        return '用法：`/dsh-task recovery list|show|evidence|verify|decision <rid> approve s2,s3|decision <rid> deny|resume ...`'
      } catch (err) {
        return `⚠️ Recovery 服务错误：${err.status ? err.status + ' ' : ''}${err.message}`
      }
    }
    if (sub === 'run') {
      if (!parts[0]) return '用法：`/dsh-task run <task_id>`'
      const res = await fetch((process.env.DSH_EXEC_URL || 'http://127.0.0.1:8742') + '/api/execute', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`,
                   'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: parts[0] }),
        signal: AbortSignal.timeout(250000),
      })
      const out = await res.json().catch(() => ({}))
      if (!res.ok) return `⚠️ 执行失败：${out.error || res.status}`
      const t = out.task || {}
      return `▶️ 执行 ${parts[0]} → ${t.status || '?'}${out.tool?.code ? ' · ' + out.tool.code : ''}${out.marker ? ' · marker=PRESENT' : ''}`
    }
    if (sub === 'approve') {
      if (!parts[0]) return '用法：`/dsh-task approve <taskId>`'
      const id = encodeURIComponent(parts[0])
      const t = await call(`/api/tasks/${id}`, token)
      const d = await call(`/api/tasks/${id}/commands`, token, { method: 'POST', body: JSON.stringify({
        command: 'approve', expectedVersion: t.version,
      }) })
      return `✅ 已批准 ${d.task.taskId} → ${d.task.status}`
    }
    return '用法：`/dsh-task create|list|show|approve|run ...`'
  } catch (err) {
    return `⚠️ Task 服务错误：${err.status ? err.status + ' ' : ''}${err.message}`
  }
}
