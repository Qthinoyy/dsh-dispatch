/**
 * 贪心的包工头 — 侧边栏「贪心包工头任务看板」（Client 半，单文件，无构建）
 *
 * 挂载：`sidebar.panellist` 图标「贪心包工头任务看板」（id = dispatch-board）打开 `main` 槽（key = dispatch-board）里的 Workbench；
 * 数据：只读 GET `/api/dispatch-board.data`（宿主 index.js 注册的路由读取状态文件并探测会话是否还在）。
 */
window.__ModuleLoader__.load({
  id: '@ouyangqiusheng/dsh-dispatch',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React
    const PANEL_ID = 'dispatch-board'
    const ROUTE = 'api/dispatch-board.data'
    const POLL_MS = 4000
    const NS = 'dispatchBoard'
    const zh = {
      title: '贪心包工头任务看板',
      refresh: '刷新',
      refreshing: '刷新中…',
      empty: '暂无派发批次。在对话里发 /dispatch on 后让模型调用 dispatch_spawn。',
      fail: '加载失败：',
      loading: '加载中…',
      capWorkers: '并发上限',
      capBatch: '单批上限',
      running: '运行',
      queued: '排队',
      activeBatches: '进行中批次',
      pending: '待审批',
      summarySent: '已回传摘要',
      deps: '依赖',
      result: '结果',
      cancelReason: '原因',
      perm: '权限',
      team: 'team',
      tokenIn: '入',
      tokenCache: '缓存',
      tokenOut: '出',
      tokenWrite: '写缓',
      subagents: '子代理(活跃/累计)',
      notCounted: '不占名额',
      subagentShort: '子代理',
      windowTruncatedShort: '窗口已截断',
      noTokens: '尚无 Token 数据',
      sRunning: '运行中', sQueued: '排队', sCancelled: '已取消', sFailed: '失败', sDone: '完成', sBlocked: '阻塞', sAborted: '中止', sHistory: '历史/已结束', sLost: '会话已删除',
      stRunning: '进行中', stCollected: '已收集', stEnded: '已结束', stFailed: '失败', stOrphaned: '会话已删除', stLegacy: '历史记录', stLegacyOrphaned: '历史记录 · 已删除',
      deletedTag: '会话已删除',
      legacyTag: '旧版本记录',
      orphanNote: '这些分支的会话已被删除或不在本机，批次不再计入运行。',
      showDeleted: '显示已删除/历史批次',
      hideDeleted: '隐藏已删除/历史批次',
      showMore: '展开全部',
      showLess: '收起',
      errorLabel: '错误',
      approvalLabel: '待审批',
      approvalCardHint: '请在下方卡片上选择「允许一次 / 拒绝」。',
      vDone: '完成', vPartial: '部分', vBlocked: '阻塞', vChanged: '改向', vAborted: '中止', vMissing: '无结果', vInvalid: '不合格',
      cardAllow: '允许一次', cardReject: '拒绝', cardAllowed: '已允许一次（仅本次调用）', cardRejected: '已拒绝',
      cardCancelled: '已取消或超时', cardExpired: '审批已失效', cardProcessing: '处理中…',
      cardFailed: '请求未送达，请重试', cardUnavailable: '操作不可用',
    }
    const en = {
      title: 'Greedy foreman · task board',
      refresh: 'Refresh',
      refreshing: 'Refreshing…',
      empty: 'No dispatches yet. Run /dispatch on in a conversation, then let the model call dispatch_spawn.',
      fail: 'Failed to load: ',
      loading: 'Loading…',
      capWorkers: 'Max workers',
      capBatch: 'Max batch',
      running: 'running',
      queued: 'queued',
      activeBatches: 'active batches',
      pending: 'pending approval',
      summarySent: 'summary sent',
      deps: 'depends on',
      result: 'result',
      cancelReason: 'reason',
      perm: 'permission',
      team: 'team',
      tokenIn: 'in',
      tokenCache: 'cache',
      tokenOut: 'out',
      tokenWrite: 'write',
      subagents: 'subagents (active/seen)',
      notCounted: 'not counted',
      subagentShort: 'subagents',
      windowTruncatedShort: 'window truncated',
      noTokens: 'no token data yet',
      sRunning: 'Running', sQueued: 'Queued', sCancelled: 'Cancelled', sFailed: 'Failed', sDone: 'Done', sBlocked: 'Blocked', sAborted: 'Aborted', sHistory: 'History/ended', sLost: 'Session deleted',
      stRunning: 'active', stCollected: 'collected', stEnded: 'ended', stFailed: 'failed', stOrphaned: 'session deleted', stLegacy: 'legacy', stLegacyOrphaned: 'legacy · deleted',
      deletedTag: 'session deleted',
      legacyTag: 'legacy record',
      orphanNote: 'Sessions of these branches were deleted or are no longer on this host; the batch no longer counts as running.',
      showDeleted: 'Show deleted / legacy batches',
      hideDeleted: 'Hide deleted / legacy batches',
      showMore: 'Show all',
      showLess: 'Collapse',
      errorLabel: 'Error',
      approvalLabel: 'Pending approval',
      approvalCardHint: 'Choose “Allow once / Reject” on the card below.',
      vDone: 'done', vPartial: 'partial', vBlocked: 'blocked', vChanged: 'changed', vAborted: 'aborted', vMissing: 'missing', vInvalid: 'invalid',
      cardAllow: 'Allow once', cardReject: 'Reject', cardAllowed: 'Allowed once', cardRejected: 'Rejected',
      cardCancelled: 'Cancelled or timed out', cardExpired: 'Approval expired', cardProcessing: 'Working…',
      cardFailed: 'Request not delivered, try again', cardUnavailable: 'Unavailable',
    }
    let dict = zh
    const t = key => (dict[key] !== undefined ? dict[key] : zh[key])

    const fmt = (n) => {
      const v = Number(n) || 0
      if (v >= 1000000) return `${(v / 1000000).toFixed(2)}M`
      if (v >= 1000) return `${(v / 1000).toFixed(1)}k`
      return String(v)
    }

    const stateTone = (entry) => {
      if (entry.state === 'legacy') return { label: t('sHistory'), color: 'var(--dsw-alias-label-secondary, #8a94a6)', muted: true }
      if (entry.state === 'lost') return { label: t('sLost'), color: 'var(--dsw-alias-label-secondary, #8a94a6)', muted: true }
      if (entry.state === 'queued') return { label: t('sQueued'), color: 'var(--dsw-alias-label-secondary, #8a94a6)', muted: true }
      if (entry.state === 'running') return { label: t('sRunning'), color: 'var(--dsw-alias-text-accent, #3b82f6)' }
      const outcome = entry.outcome
      if (outcome === 'done') return { label: t('sDone'), color: 'var(--dsw-alias-text-success, #30a46c)' }
      if (outcome === 'failed') return { label: t('sFailed'), color: 'var(--dsw-alias-state-error-primary, #e5484d)' }
      if (outcome === 'blocked') return { label: t('sBlocked'), color: 'var(--dsw-alias-state-warning-primary, #f5a524)' }
      if (outcome === 'aborted' || outcome === 'interrupted') return { label: t('sAborted'), color: 'var(--dsw-alias-state-warning-primary, #f5a524)' }
      if (outcome === 'cancelled') return { label: t('sCancelled'), color: 'var(--dsw-alias-label-secondary, #8a94a6)', muted: true }
      return { label: t('sHistory'), color: 'var(--dsw-alias-label-secondary, #8a94a6)', muted: true }
    }

    const dispatchTone = (status) => {
      if (status === 'running') return { label: t('stRunning'), color: 'var(--dsw-alias-text-accent, #3b82f6)' }
      if (status === 'collected') return { label: t('stCollected'), color: 'var(--dsw-alias-text-success, #30a46c)' }
      if (status === 'failed') return { label: t('stFailed'), color: 'var(--dsw-alias-state-error-primary, #e5484d)' }
      if (status === 'orphaned') return { label: t('stOrphaned'), color: 'var(--dsw-alias-label-secondary, #8a94a6)' }
      if (status === 'legacy') return { label: t('stLegacy'), color: 'var(--dsw-alias-label-secondary, #8a94a6)' }
      if (status === 'legacy-orphaned') return { label: t('stLegacyOrphaned'), color: 'var(--dsw-alias-label-secondary, #8a94a6)' }
      return { label: t('stEnded'), color: 'var(--dsw-alias-label-secondary, #8a94a6)' }
    }

    const verdictKey = { done: 'vDone', partial: 'vPartial', blocked: 'vBlocked', changed: 'vChanged', aborted: 'vAborted', missing: 'vMissing', invalid: 'vInvalid' }

    const styles = {
      root: { padding: '16px 20px', color: 'var(--dsw-alias-label-primary, inherit)', fontSize: 13, lineHeight: 1.5, overflowY: 'auto', height: '100%', boxSizing: 'border-box' },
      header: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 10 },
      title: { fontSize: 16, fontWeight: 600 },
      muted: { color: 'var(--dsw-alias-label-secondary, #8a94a6)', fontSize: 12 },
      card: { border: '1px solid var(--dsw-alias-border-inverted, rgba(127,127,127,.28))', borderRadius: 8, padding: '10px 12px', marginBottom: 12 },
      cardHead: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'baseline', marginBottom: 6, flexWrap: 'wrap' },
      row: { display: 'flex', gap: 8, alignItems: 'baseline', padding: '6px 0', borderTop: '1px solid var(--dsw-alias-border-inverted, rgba(127,127,127,.18))' },
      badge: { fontSize: 11, padding: '1px 6px', borderRadius: 999, border: '1px solid currentColor', whiteSpace: 'nowrap' },
      name: { fontWeight: 600, whiteSpace: 'nowrap' },
      grow: { flex: 1, minWidth: 0, wordBreak: 'break-word' },
      button: { fontSize: 12, padding: '3px 10px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-inverted, rgba(127,127,127,.3))', background: 'transparent', color: 'inherit', cursor: 'pointer' },
      linkButton: { fontSize: 12, padding: '2px 0', border: 'none', background: 'transparent', color: 'var(--dsw-alias-text-accent, #3b82f6)', cursor: 'pointer' },
      error: { color: 'var(--dsw-alias-state-error-primary, #e5484d)', fontSize: 12, wordBreak: 'break-word' },
      notice: { fontSize: 12, padding: '6px 8px', borderRadius: 6, border: '1px dashed var(--dsw-alias-border-inverted, rgba(127,127,127,.35))', marginBottom: 10, color: 'var(--dsw-alias-label-secondary, #8a94a6)' },
      footer: { display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', marginTop: 6 },
      cardBody: { marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 },
      cardButtons: { display: 'flex', gap: 8, marginTop: 4 },
      primaryBtn: { fontSize: 12, padding: '4px 12px', borderRadius: 6, border: '1px solid transparent', background: 'var(--dsw-alias-text-accent, #3b82f6)', color: '#fff', cursor: 'pointer' },
      dangerBtn: { fontSize: 12, padding: '4px 12px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-inverted, rgba(127,127,127,.3))', background: 'transparent', color: 'var(--dsw-alias-state-error-primary, #e5484d)', cursor: 'pointer' },
    }

    function BranchRow({ entry }) {
      const tone = stateTone(entry)
      const verdict = entry.result && entry.result.verdict ? (t(verdictKey[entry.result.verdict] || '') || entry.result.verdict) : null
      const meta = []
      if (entry.dependsOn && entry.dependsOn.length) meta.push(`${t('deps')} ${entry.dependsOn.join(',')}`)
      if (verdict) meta.push(`${t('result')}：${verdict}`)
      if (entry.permission) meta.push(`${t('perm')}：${entry.permission}`)
      if (entry.team) meta.push(`${t('team')}：${entry.team}`)
      if (Number(entry.subagentsActive) > 0 || Number(entry.subagentsSeen) > 0) meta.push(`${t('subagentShort')} ${Number(entry.subagentsActive) || 0}/${Number(entry.subagentsSeen) || 0}（${t('notCounted')}）`)
      if (entry.windowTruncated === true) meta.push(t('windowTruncatedShort'))
      const token = entry.tokens
      return h('div', { style: styles.row },
        h('span', { style: styles.name }, entry.branch),
        h('span', { style: Object.assign({}, styles.badge, { color: tone.color }) }, tone.label),
        h('div', { style: styles.grow },
          h('div', null, entry.title || entry.goal || ''),
          entry.result && entry.result.summary ? h('div', { style: styles.muted }, entry.result.summary) : null,
          h('div', { style: styles.muted }, meta.join(' · ')),
          entry.approval
            ? h('div', { style: { color: 'var(--dsw-alias-state-warning-primary, #f5a524)', fontSize: 12 } },
                `${t('approvalLabel')}：${entry.approval.toolName}（${entry.approval.id}）— ${t('approvalCardHint')}`)
            : null,
          entry.error
            ? h('div', { style: styles.error }, `${t('errorLabel')}${entry.errorKind ? ` [${entry.errorKind}]` : ''}：${entry.error}`)
            : null,
          entry.cancelReason ? h('div', { style: styles.muted }, `${t('cancelReason')}：${entry.cancelReason}`) : null,
          token
            ? h('div', { style: styles.muted }, `Token ${t('tokenIn')} ${fmt(token.input)}（${t('tokenCache')} ${fmt(token.cacheRead)}${token.cacheWrite ? `+${t('tokenWrite')} ${fmt(token.cacheWrite)}` : ''}）/ ${t('tokenOut')} ${fmt(token.output)}`)
            : null,
          entry.sessionGone && entry.state !== 'lost'
            ? h('div', { style: styles.muted }, `${t('deletedTag')}${entry.legacy ? ` · ${t('legacyTag')}` : ''}`)
            : (entry.legacy ? h('div', { style: styles.muted }, t('legacyTag')) : null),
        ),
        h('span', { style: styles.muted }, entry.sessionId ? entry.sessionId.slice(-8) : '—'),
      )
    }

    function Panel() {
      const [state, setState] = useState({ status: 'loading', data: null, error: '' })
      const [showDeleted, setShowDeleted] = useState(false)
      const [expanded, setExpanded] = useState(false)
      const timer = useRef(null)
      const mounted = useRef(true)
      const load = useCallback(async () => {
        try {
          if (typeof document !== 'undefined' && document.hidden) return
          setState(prev => ({ ...prev, status: prev.data ? 'refreshing' : 'loading', error: '' }))
          const transport = window.__DSH_TRANSPORT__
          const doFetch = transport && typeof transport.fetch === 'function'
            ? (route, init) => transport.fetch(route, init)
            : (route, init) => window.fetch(route, init)
          const response = await doFetch(ROUTE, { method: 'GET', headers: { accept: 'application/json' }, credentials: 'same-origin' })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const data = await response.json()
          if (mounted.current) setState({ status: 'ready', data, error: '' })
        } catch (error) {
          if (mounted.current) setState(prev => ({ ...prev, status: 'failed', error: String((error && error.message) || error) }))
        }
      }, [])
      useEffect(() => {
        mounted.current = true
        load()
        timer.current = setInterval(load, POLL_MS)
        return () => {
          mounted.current = false
          if (timer.current) clearInterval(timer.current)
        }
      }, [load])

      const data = state.data
      const all = (data && Array.isArray(data.dispatches) && data.dispatches) || []
      const archivedCount = all.filter(d => d.orphaned === true || d.legacy === true).length
      const base = all.filter(d => showDeleted || (d.orphaned !== true && d.legacy !== true))
      const shown = expanded ? base : base.slice(0, 8)
      const hiddenCount = base.length - shown.length
      const totals = (data && data.totals) || { running: 0, queued: 0, activeBatches: 0 }
      const pendingCount = (data && Array.isArray(data.approvals)) ? data.approvals.length : 0
      const agents = data && data.agents && typeof data.agents === 'object' ? data.agents : null
      const agentText = agents ? ` · ${t('subagents')} ${Number(agents.active) || 0}/${Number(agents.seen) || 0}（${t('notCounted')}）` : ''

      return h('div', { style: styles.root, 'data-panel': PANEL_ID },
        h('div', { style: styles.header },
          h('div', null,
            h('div', { style: styles.title }, t('title')),
            h('div', { style: styles.muted },
              `${t('capWorkers')} ${data ? data.maxWorkers : '—'} · ${t('capBatch')} ${data ? data.maxBranches : '—'} · ${t('running')} ${totals.running} · ${t('queued')} ${totals.queued} · ${t('activeBatches')} ${totals.activeBatches}${pendingCount > 0 ? ` · ${t('pending')} ${pendingCount}` : ''}${agentText}`),
          ),
          h('button', { type: 'button', style: styles.button, onClick: load }, state.status === 'refreshing' ? t('refreshing') : t('refresh')),
        ),
        state.error ? h('div', { style: Object.assign({}, styles.error, { marginBottom: 8 }) }, `${t('fail')}${state.error}`) : null,
        all.length === 0
          ? h('div', { style: styles.muted }, state.status === 'loading' ? t('loading') : t('empty'))
          : (shown.length === 0
            ? h('div', { style: styles.muted }, t('empty'))
            : shown.map((dispatch) => {
                const dtone = dispatchTone(dispatch.status)
                return h('div', { key: dispatch.id, style: styles.card, 'data-dispatch': dispatch.id, 'data-status': dispatch.status },
                  h('div', { style: styles.cardHead },
                    h('div', { style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' } },
                      h('span', { style: styles.name }, dispatch.id),
                      h('span', { style: Object.assign({}, styles.badge, { color: dtone.color }) }, dtone.label),
                      dispatch.summarySent ? h('span', { style: styles.muted }, t('summarySent')) : null,
                    ),
                    h('div', { style: styles.muted }, new Date(dispatch.createdAt || 0).toLocaleString()),
                  ),
                  dispatch.orphaned
                    ? h('div', { style: styles.notice }, `${t('orphanNote')}${dispatch.legacy ? `（${t('legacyTag')}）` : ''}`)
                    : null,
                  ...(dispatch.branches || []).map((entry) => h(BranchRow, { key: entry.branch, entry })),
                )
              })),
        h('div', { style: styles.footer },
          archivedCount > 0
            ? h('button', { type: 'button', style: styles.linkButton, onClick: () => setShowDeleted(v => !v) },
                `${showDeleted ? t('hideDeleted') : t('showDeleted')} (${archivedCount})`)
            : null,
          hiddenCount > 0
            ? h('button', { type: 'button', style: styles.linkButton, onClick: () => setExpanded(true) }, `${t('showMore')} (+${hiddenCount})`)
            : null,
          expanded && base.length > 8
            ? h('button', { type: 'button', style: styles.linkButton, onClick: () => setExpanded(false) }, t('showLess'))
            : null,
        ),
      )
    }

    function PanelIcon() {
      return h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 3, y: 5, width: 18, height: 14, rx: 2.5, stroke: 'currentColor', strokeWidth: 1.6 }),
        h('path', { d: 'M3 9.5h18', stroke: 'currentColor', strokeWidth: 1.6 }),
        h('path', { d: 'M7 13h4M7 16h7', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
        h('circle', { cx: 17, cy: 15, r: 1.7, fill: 'currentColor' }),
      )
    }

    function ApprovalCardBody(props) {
      const { proposal, decision, summary, act, fallback } = props
      const details = (proposal && proposal.details) || {}
      const approvalId = typeof details.approvalId === 'string' ? details.approvalId : ''
      const [pending, setPending] = useState(null)
      const [error, setError] = useState('')
      if (approvalId === '') return fallback
      const phase = decision && decision.phase ? decision.phase : undefined
      const run = async (verb) => {
        if (pending !== null) return
        setPending(verb)
        setError('')
        try {
          const result = await act(verb)
          if (result === undefined) setError(t('cardFailed'))
          else if (result.status === 'refused' || result.status === 'unconfirmed') setError(t('cardUnavailable'))
        } catch {
          setError(t('cardFailed'))
        } finally {
          setPending(null)
        }
      }
      const phaseText = phase === undefined ? '' : ({
        'allowed-once': t('cardAllowed'),
        rejected: t('cardRejected'),
        cancelled: t('cardCancelled'),
        timeout: t('cardCancelled'),
        expired: t('cardExpired'),
        dismissed: t('cardCancelled'),
      }[phase] || '')
      return h('div', { style: styles.cardBody },
        summary,
        h('div', { style: styles.muted }, `approval: ${approvalId}`),
        phaseText !== '' ? h('div', { style: { fontWeight: 600 } }, phaseText) : null,
        phase === undefined ? h('div', { style: styles.cardButtons },
          h('button', { type: 'button', disabled: pending !== null, style: styles.primaryBtn, onClick: () => run('allow') }, pending === 'allow' ? t('cardProcessing') : t('cardAllow')),
          h('button', { type: 'button', disabled: pending !== null, style: styles.dangerBtn, onClick: () => run('reject') }, pending === 'reject' ? t('cardProcessing') : t('cardReject')),
        ) : null,
        error !== '' ? h('div', { style: styles.error }, error) : null,
      )
    }

    function apply(ctx) {
      const disposers = []
      const track = (disposer) => {
        if (typeof disposer === 'function') disposers.push(disposer)
        return disposer
      }
      try {
        if (ctx.locale && typeof ctx.locale.register === 'function') {
          track(ctx.locale.register(NS, { zh, en }))
        }
        const lang = (typeof navigator !== 'undefined' && navigator.language) ? String(navigator.language) : 'zh'
        dict = lang.toLowerCase().startsWith('zh') ? zh : en
      } catch { /* keep the built-in dictionary */ }
      const slots = ctx.slots
      try {
        track(slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, Panel)))
      } catch { /* main slot unavailable */ }
      try {
        track(slots.inject('sidebar.panellist', () => slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 44, label: '贪心包工头任务看板',
        }, PanelIcon)))
      } catch { /* sidebar slot unavailable */ }
      try {
        if (typeof ctx.inject === 'function') {
          ctx.inject(['actionCards'], (scoped) => {
            try {
              if (typeof scoped.actionCards?.register !== 'function') return
              const registerBody = () => scoped.actionCards.register({
                action: 'dispatch-approval',
                locale: NS,
                Body: ApprovalCardBody,
              })
              track(typeof scoped.effect === 'function'
                ? scoped.effect(registerBody, 'dsh-dispatch: approval card body')
                : registerBody())
            } catch { /* card body unavailable */ }
          })
        }
      } catch { /* actionCards registry unavailable */ }
      return () => {
        for (const dispose of disposers.splice(0)) {
          try { dispose() } catch { /* ignore */ }
        }
      }
    }

    return { inject: ['slots'], apply }
  },
})
