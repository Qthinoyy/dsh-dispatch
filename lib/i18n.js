/**
 * Host-side user-visible copy. Tool descriptions and error messages stay in
 * English (they are model-facing); everything a person reads in chat is here,
 * so a deployment can switch language without touching the plugin body.
 */

const ZH = {
  needsSession: '这个命令需要在会话里执行。',
  usage: '用法：/dispatch on | off | status',
  on: '已开启多对话分发：本会话注入分发约定，dispatch_* 可以调用。后续派发会在侧栏新增独立对话，可随时点进去接管；关闭开关不会停止它们。',
  off: '已关闭多对话分发：本会话不再注入分发约定，dispatch_* 会拒绝调用。已派出的对话继续运行、结果文件照常落盘；要汇总请重新 /dispatch on 再让模型 collect。',
  statusTitle: enabled => `多对话分发：${enabled ? '开' : '关'}`,
  statusBatches: count => `本会话批次：${count}`,
  statusLine: (id, branches, status) => `- ${id}（${branches} 支，${status}）`,
  statusMore: count => `- …另 ${count} 个更早批次（用 dispatch_status 指定 dispatch_id 查看）`,
  statusFile: path => `状态文件：${path}`,
  statusHint: '切换：/dispatch on 或 /dispatch off',
}

const EN = {
  needsSession: 'this command must run inside a Session.',
  usage: 'usage: /dispatch on | off | status',
  on: 'Multi-conversation dispatch is on for this conversation: the dispatch guidance is injected and dispatch_* tools may run. Each dispatch adds independent conversations to the sidebar that you can open and take over; turning the switch off does not stop them.',
  off: 'Multi-conversation dispatch is off for this conversation: no guidance is injected and dispatch_* calls are refused. Dispatched conversations keep running and their result files stay on disk; turn it back on with /dispatch on to collect.',
  statusTitle: enabled => `Multi-conversation dispatch: ${enabled ? 'on' : 'off'}`,
  statusBatches: count => `Dispatches from this conversation: ${count}`,
  statusLine: (id, branches, status) => `- ${id} (${branches} branches, ${status})`,
  statusMore: count => `- …${count} earlier dispatches (pass dispatch_id to dispatch_status to inspect one)`,
  statusFile: path => `State file: ${path}`,
  statusHint: 'Switch with /dispatch on or /dispatch off',
}

const TABLES = { zh: ZH, en: EN }

/** @param config - the plugin row config. */
export function pickLocale(config) {
  const value = config && typeof config.locale === 'string' ? config.locale.trim().toLowerCase() : ''
  return value.startsWith('en') ? 'en' : 'zh'
}

/** @param lang - a locale returned by pickLocale. */
export function strings(lang) {
  return TABLES[lang] === undefined ? ZH : TABLES[lang]
}
