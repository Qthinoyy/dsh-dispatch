/**
 * Lead guard: while a dispatcher owns running/queued branches, keep the
 * dispatcher conversation as a lightweight coordinator. Heavy execution and
 * project-audit tools are denied there with an actionable reason; branches,
 * subagents, dispatch_* tools and integration edits remain available. The
 * dispatcher can always opt out for a turn with `/dispatch off`.
 *
 * Pure helper (no host imports) so it is cheap to call from `ctx.tools.guard`.
 */

export const LEAD_GUARD_HEAVY_TOOLS = new Set([
  'ops_bash', 'ops_inspect_local_file', 'ops_grep', 'ops_glob',
  'bash', 'pwsh', 'terminal_send', 'read', 'read_file', 'grep', 'glob',
])

/**
 * @param exec - tool invocation (`{ name, agent: { id, session? } }`).
 * @param state - dispatch state (`{ modes, dispatches }`).
 * @param config - `{ leadGuard }`; anything but `'block'` disables the guard.
 * @returns denial reason string when blocked, otherwise undefined.
 */
export function leadGuardDenial(exec, state, config = {}) {
  try {
    if (!config || config.leadGuard !== 'block') return undefined
    if (!exec || typeof exec.name !== 'string' || !LEAD_GUARD_HEAVY_TOOLS.has(exec.name)) return undefined
    const agent = exec.agent
    const agentId = agent && typeof agent === 'object'
      ? (typeof agent.id === 'string' ? agent.id : (agent.session && typeof agent.session.id === 'string' ? agent.session.id : undefined))
      : undefined
    if (typeof agentId !== 'string' || agentId === '') return undefined
    if (!state || state.modes === null || typeof state.modes !== 'object' || state.modes[agentId] !== true) return undefined
    const active = []
    for (const [dispatchId, dispatch] of Object.entries(state.dispatches || {})) {
      if (!dispatch || dispatch.ownerSessionId !== agentId) continue
      for (const branch of Array.isArray(dispatch.branches) ? dispatch.branches : []) {
        if (branch === null || typeof branch !== 'object') continue
        // The dispatcher itself is never identified as its own branch; this
        // also keeps a branch session (which does not own dispatches) free.
        if (branch.sessionId === agentId) return undefined
        if (branch.state === 'running' || branch.state === 'queued') active.push(`${dispatchId}/${branch.branch}`)
      }
    }
    if (active.length === 0) return undefined
    const listed = active.slice(0, 4).join('、') + (active.length > 4 ? ` 等 ${active.length} 支` : '')
    return [
      `【贪心的包工头 · 轻量协调】分发者只做轻量协调：你正在运行/排队的派发分支有 ${listed}；`,
      `主会话不直接执行「${exec.name}」这类重活。请用 dispatch_spawn / dispatch_send 把读取、命令、构建/测试或项目审计交给分支，`,
      '或用 subagent / subagent_fork 交给子代理；确认/收集结果用 dispatch_wait / dispatch_status / dispatch_collect。',
      '确实需要主会话直接动手时，先 /dispatch off（做完再 /dispatch on）——关闭分发模式期间此守卫不生效；分支与子代理不受此限制。',
    ].join('')
  } catch {
    return undefined
  }
}
