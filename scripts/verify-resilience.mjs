/**
 * Resilience / diagnostics checks (0.5.0):
 *   - runtime failure cause capture + classification in state/status/collect/report
 *   - token usage aggregation in status/collect/report/board
 *   - deleted/vanished sessions: reconcile running branches to failed, cancel dependents
 *   - board normalisation: legacy & orphaned batches never look "running"; active first
 *   - dispatch_wait: resolves on settle, times out cleanly, returns immediately when done
 * Run: node scripts/verify-resilience.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const plugin = path.dirname(here)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-resilience-'))
fs.mkdirSync(path.join(tmp, 'lib'), { recursive: true })
fs.cpSync(path.join(plugin, 'lib'), path.join(tmp, 'lib'), { recursive: true })
fs.copyFileSync(path.join(plugin, 'index.js'), path.join(tmp, 'index.js'))
const home = path.join(tmp, 'home')
const work = path.join(tmp, 'work')
fs.mkdirSync(home, { recursive: true })
fs.mkdirSync(work, { recursive: true })
process.env.DSH_HOME = home
const mod = await import(pathToFileURL(path.join(tmp, 'index.js')).href)
const keepAlive = setInterval(() => {}, 100)
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

const tools = new Map()
const commands = new Map()
const listeners = new Map()
const routes = new Map()
const calls = { created: [], prompts: [], archived: [] }
const knownSessions = new Set(['sess-A'])
const inactiveSessions = new Set()
const deletedSessions = new Set()
const coldSessions = new Set()
const transientSessions = new Map()
const eventsHasMore = new Set()
const branchEvents = new Map()
const presetOf = new Map([['sess-A', 'danger-full-access']])

const owner = { id: 'sess-A', session: { id: 'sess-A' } }
const fakePermissions = {
  current(session) { return presetOf.get(session && session.id) ?? 'workspace-write' },
  resolve(name) {
    const table = { 'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' }, 'workspace-write': { sandbox: 'workspace-write', approval: 'ask' } }
    if (table[name] === undefined) throw new Error('unknown preset')
    return table[name]
  },
  set(session, name) { presetOf.set(session && session.id, name) },
}

const ensureSession = (sessionId) => {
  if (deletedSessions.has(sessionId) || !knownSessions.has(sessionId)) throw new Error(`session not found: ${sessionId}`)
}

const ctx = {
  tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
  systemPrompt: { section() { return () => {} } },
  commands: { register(def) { commands.set(def.name, def); return () => commands.delete(def.name) } },
  sessionController: {
    async create() { const sessionId = `s-${calls.created.length + 1}`; calls.created.push(sessionId); knownSessions.add(sessionId); return { sessionId } },
    async prompt(request) { ensureSession(request.sessionId); calls.prompts.push(request); return { accepted: true } },
    async rename(request) { return { title: request.title, seq: 1 } },
    async state({ sessionId }) {
      ensureSession(sessionId)
      const remaining = transientSessions.get(sessionId) || 0
      if (remaining > 0) {
        transientSessions.set(sessionId, remaining - 1)
        throw new Error('ETIMEDOUT: state read timed out')
      }
      if (coldSessions.has(sessionId)) return { running: false, active: false, queue: null, pendingInput: [] }
      const running = !inactiveSessions.has(sessionId)
      return { running, active: running, queue: null, pendingInput: [] }
    },
    async events({ address }) {
      ensureSession(address.sessionId)
      return { records: branchEvents.get(address.sessionId) || [], hasMore: eventsHasMore.has(address.sessionId), cursor: 0 }
    },
    async resolveAgent(sessionId) { ensureSession(sessionId); return { agent: { id: sessionId, session: { id: sessionId } } } },
    async cancel() { return { accepted: true } },
  },
  workspaceRegistry: { async archiveSession(id) { calls.archived.push(id) }, async resolveByPath() { return { id: 'ws-1', path: work } } },
  workingDirectory: { get() { return work } },
  agents: { list() { return [owner] }, get(id) { return id === owner.id ? owner : undefined } },
  get(name) {
    if (name === 'permissionPresets') return fakePermissions
    if (name === 'sandboxPolicy') return { defaultMode: 'danger-full-access', resolve() { return { mode: 'danger-full-access' } } }
    return undefined
  },
  connection: { fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } } },
  on(event, listener, options) { const list = listeners.get(event) ?? []; list.push({ listener, options }); listeners.set(event, list); return () => {} },
  effect(fn) { fn(); return () => {} },
}

mod.apply(ctx, { maxWorkers: 2, reconcileAfterMs: 20, eventWindowMessages: 120 })
const tool = name => tools.get(name)
const exec = () => ({ agent: owner, signal: new AbortController().signal })
const statePath = path.join(home, 'storages', 'dsh-dispatch', 'state.json')
const saved = () => JSON.parse(fs.readFileSync(statePath, 'utf8'))
const dispatchOf = id => saved().dispatches[id]
const branchOf = (id, name) => dispatchOf(id).branches.find(b => b.branch === name)
let checked = 0
const ok = (label, condition) => { assert.ok(condition, label); checked += 1 }

const turnEnd = (sessionId, kind = 'completed', error) => {
  if (kind !== 'error') inactiveSessions.add(sessionId)
  const reason = kind === 'error' ? { kind: 'error', error: error || { message: 'boom', code: 'ERR' } } : { kind }
  for (const { listener } of listeners.get('session/event') || []) listener({ id: sessionId }, { type: 'turn/end', data: { reason } })
}

let pumpTriggered = 0
const triggerPump = async () => {
  // dispatch_status kicks pump() asynchronously; give it a tick to land.
  await tool('dispatch_status').execute({}, exec())
  pumpTriggered += 1
  await sleep(40)
}

commands.get('dispatch').handler({ rawInput: 'on', agent: owner })
ok('dispatch_wait is registered', typeof tool('dispatch_wait') === 'object')
ok('eight dispatch tools are registered', ['dispatch_mode', 'dispatch_spawn', 'dispatch_status', 'dispatch_wait', 'dispatch_send', 'dispatch_cancel', 'dispatch_collect', 'dispatch_archive'].every(name => tools.has(name)))
ok('approval bridge still registers', (listeners.get('approval/request') || []).length === 1)

/* ---------- A. failure cause + token usage ---------- */
const a = await tool('dispatch_spawn').execute({ tasks: [{ title: 'A1', goal: '做 A1', write_scopes: ['a1.txt'] }, { title: 'A2', goal: '做 A2', write_scopes: ['a2.txt'] }] }, exec())
const idA = a.dispatch_id
const sA1 = a.branches[0].session_id
const sA2 = a.branches[1].session_id
ok('A: two branches start under maxWorkers 2', a.branches.every(b => b.state === 'running'))
branchEvents.set(sA1, [
  { type: 'event', event: { type: 'assistant/message', time: Date.now(), data: { usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 800 } } } },
  { type: 'event', event: { type: 'assistant/message', time: Date.now(), data: { usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 150 } } } },
  { type: 'event', event: { type: 'tool/call', time: Date.now(), data: { name: 'ops_bash' } } },
])
branchEvents.set(sA2, [
  { type: 'assistant/message', data: { usage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 100 } } },
])
turnEnd(sA1, 'completed')
turnEnd(sA2, 'error', { code: 'TIMEOUT', message: 'Request timed out.: Connect Timeout Error (attempted addresses: 10.98.132.110:443, timeout: 10000ms) (UND_ERR_CONNECT_TIMEOUT)' })
await sleep(60)
const statusA = await tool('dispatch_status').execute({ dispatch_id: idA }, exec())
const sb1 = statusA.branches.find(b => b.branch === 'b1')
const sb2 = statusA.branches.find(b => b.branch === 'b2')
ok('status carries per-branch token usage incl cacheWrite (real wrapped event shape)', sb1.tokens && sb1.tokens.input === 2000 && sb1.tokens.cacheRead === 1600 && sb1.tokens.cacheWrite === 150 && sb1.tokens.output === 400 && sb1.tokens.total === 4150 && sb1.tokens.steps === 2)
ok('status aggregates batch tokens incl cacheWrite', statusA.tokens.total === 4800 && statusA.tokens.input === 2500 && statusA.tokens.cacheWrite === 150 && statusA.tokens.output === 450)
ok('failed branch keeps a readable error message', sb2.error.includes('Connect Timeout Error') && sb2.error.includes('UND_ERR_CONNECT_TIMEOUT'))
ok('failed branch error is classified', sb2.error_kind === '连接/请求超时')
ok('status board still rendered', statusA.board.includes('b1') && statusA.board.includes('b2'))
ok('failed branch persisted error + kind in state', branchOf(idA, 'b2').outcome === 'failed' && branchOf(idA, 'b2').errorKind === '连接/请求超时' && branchOf(idA, 'b2').error.includes('Connect Timeout'))
const collectA = await tool('dispatch_collect').execute({ dispatch_id: idA }, exec())
ok('collect reports token total including cacheWrite', collectA.tokens.total === 4800 && collectA.tokens.cacheWrite === 150 && collectA.summary.includes('Token 输入 2500（缓存 1700+写 150）/ 输出 450 / 合计 4800'))
ok('collect failed gap carries the classified cause', collectA.gaps.some(g => g.branch === 'b2' && g.kind === 'failed' && g.detail.includes('[连接/请求超时]') && g.detail.includes('Connect Timeout Error')))
const reportA = fs.readFileSync(collectA.report_path, 'utf8')
ok('REPORT.md has a token section (with cacheWrite) and failure cause', reportA.includes('## Token 用量') && reportA.includes('合计 4150') && reportA.includes('缓存写 150') && reportA.includes('总计 4800') && reportA.includes('连接/请求超时') && reportA.includes('Token：输入 2000（缓存读 1600，缓存写 150）/ 输出 400'))

/* ---------- B. deleted session is reconciled instead of ghost-running ---------- */
const b = await tool('dispatch_spawn').execute({ tasks: [{ title: 'B1', goal: '做 B1', write_scopes: ['b1.txt'] }, { title: 'B2', goal: '做 B2', write_scopes: ['b2.txt'], depends_on: [0] }] }, exec())
const idB = b.dispatch_id
const sB1 = b.branches[0].session_id
ok('B: only b1 starts (b2 waits on depends_on)', b.branches[0].state === 'running' && b.branches[1].state === 'queued')
deletedSessions.add(sB1)
await sleep(35)
await triggerPump()
ok('first unreachable read does not fail the branch yet', branchOf(idB, 'b1').state === 'running')
await sleep(70)
await triggerPump()
ok('second unreachable read settles the ghost branch as failed', branchOf(idB, 'b1').state === 'settled' && branchOf(idB, 'b1').outcome === 'failed')
ok('lost-session error is classified', branchOf(idB, 'b1').errorKind === '会话不存在/已删除' && branchOf(idB, 'b1').error.includes('session unavailable'))
ok('dependents of the lost branch are cancelled', branchOf(idB, 'b2').state === 'settled' && branchOf(idB, 'b2').outcome === 'cancelled' && branchOf(idB, 'b2').cancelReason === 'dependency_failed')
const statusB = await tool('dispatch_status').execute({ dispatch_id: idB }, exec())
ok('status shows both branches terminal with error kind', statusB.branches[0].status === 'failed' && statusB.branches[0].error_kind === '会话不存在/已删除' && statusB.branches[1].status === 'cancelled')

/* ---------- C. board: legacy / orphaned / deleted never show as running ---------- */
const legacyLive = 'legacy-live-session'
knownSessions.add(legacyLive)
inactiveSessions.add(legacyLive)
const rawState = saved()
rawState.dispatches['d-legacy00001'] = {
  id: 'd-legacy00001', createdAt: Date.now() - 86400000, ownerSessionId: 'sess-A', cwd: work, status: 'running',
  branches: [
    { branch: 'b1', title: '旧任务', goal: '旧', sessionId: 'gone-old-session', outcome: 'done' },
    { branch: 'b2', title: '旧任务2', goal: '旧2', sessionId: legacyLive },
  ],
}
rawState.dispatches['d-legacy00002'] = {
  id: 'd-legacy00002', createdAt: Date.now() - 172800000, ownerSessionId: 'sess-A', cwd: work, status: 'running',
  branches: [{ branch: 'b1', title: '旧孤儿', goal: '旧', sessionId: 'gone-old-session-2' }],
}
fs.writeFileSync(statePath, JSON.stringify(rawState, null, 2))
const res = await routes.get('/api/dispatch-board.data').fetch({ url: '/api/dispatch-board.data' })
const board = await res.json()
ok('board exposes defaults maxWorkers 2 / maxBranches 16', board.maxWorkers === 2 && board.maxBranches === 16)
const leg = board.dispatches.find(d => d.id === 'd-legacy00001')
const legOrphan = board.dispatches.find(d => d.id === 'd-legacy00002')
ok('legacy batch with one live session is marked legacy, not running', leg.status === 'legacy' && leg.orphaned === false && leg.rawStatus === 'running')
ok('legacy branches carry state=legacy, never running', leg.branches.every(x => x.state === 'legacy') && leg.branches[0].outcome === 'done' && leg.branches[1].outcome === 'legacy')
ok('deleted legacy session is flagged sessionGone', leg.branches[0].sessionGone === true && leg.branches[1].sessionGone === false && leg.branches[0].sessionAlive === false)
ok('fully orphaned legacy batch is marked orphaned', legOrphan.orphaned === true && legOrphan.branches[0].sessionGone === true && (legOrphan.status === 'legacy-orphaned' || legOrphan.status === 'orphaned'))
const boardB = board.dispatches.find(d => d.id === idB)
ok('deleted running branch on board is terminal failed (not running)', boardB.branches[0].state === 'settled' && boardB.branches[0].outcome === 'failed' && boardB.branches[0].sessionGone === true && boardB.branches[0].errorKind === '会话不存在/已删除')
ok('board totals only count live running/queued branches', board.totals.running === 0 && board.totals.queued === 0 && board.totals.orphanedBatches >= 1)
ok('board branch tokens available from events', (() => { const x = board.dispatches.find(d => d.id === idA).branches.find(y => y.branch === 'b1'); return x.tokens && x.tokens.total === 4150 && x.tokens.cacheWrite === 150 })())
ok('board failed branch carries error + kind', board.dispatches.find(d => d.id === idA).branches.find(y => y.branch === 'b2').error.includes('Connect Timeout'))
ok('board sorts active first, then newest', board.dispatches[0].id === idA || board.dispatches[0].id === idB)

/* board while a live branch is deleted but before pump settles it → state lost, not running */
const c0 = await tool('dispatch_spawn').execute({ tasks: [{ title: 'C0', goal: '做 C0', write_scopes: ['c0.txt'] }] }, exec())
const sC0 = c0.branches[0].session_id
deletedSessions.add(sC0)
const resLost = await routes.get('/api/dispatch-board.data').fetch({ url: '/api/dispatch-board.data' })
const boardLost = await resLost.json()
const lostBranch = boardLost.dispatches.find(d => d.id === c0.dispatch_id).branches[0]
ok('board shows a vanished running session as lost, not running', lostBranch.state === 'lost' && lostBranch.sessionGone === true)
ok('lost branch is not counted as running', boardLost.totals.running === 0)

/* ---------- D. dispatch_wait ---------- */
inactiveSessions.add(sB1)
turnEnd(sC0, 'completed') // settled; sC0 is deleted → prompt irrelevant; branch state already? C0 was running → settles done
await sleep(40)
const waitSettledA = await tool('dispatch_wait').execute({ dispatch_id: idA, timeout_seconds: 1 }, exec())
ok('wait returns immediately for an already settled batch', waitSettledA.settled === true && waitSettledA.timed_out === false && waitSettledA.summary.includes('b1') && waitSettledA.branches.length === 2)

const c = await tool('dispatch_spawn').execute({ tasks: [{ title: 'C1', goal: '做 C1', write_scopes: ['c1.txt'] }, { title: 'C2', goal: '做 C2', write_scopes: ['c2.txt'] }] }, exec())
const idC = c.dispatch_id
const sC1 = c.branches[0].session_id
const sC2 = c.branches[1].session_id
let waitDone = false
let waitC
const ownerPromptsBeforeWait = calls.prompts.filter(request => request.sessionId === 'sess-A').length
const waitPromise = tool('dispatch_wait').execute({ dispatch_id: idC, timeout_seconds: 3 }, exec()).then(value => { waitDone = true; waitC = value; return value })
await sleep(60)
ok('wait is still pending while branches run', waitDone === false)
turnEnd(sC1, 'completed')
await sleep(80)
ok('wait stays pending while one branch still runs', waitDone === false)
turnEnd(sC2, 'completed')
await sleep(550)
ok('wait resolves when every branch settles', waitDone === true && waitC.settled === true && waitC.timed_out === false && waitC.summary.includes('b1') && waitC.summary.includes('b2') && waitC.branches.every(x => x.outcome === 'done'))
ok('wait suppresses the duplicate batch summary prompt', calls.prompts.filter(request => request.sessionId === 'sess-A').length === ownerPromptsBeforeWait)
ok('waited batch is marked so no summary is sent later', dispatchOf(idC).summarySent === true)
await waitPromise

const d = await tool('dispatch_spawn').execute({ tasks: [{ title: 'D1', goal: '做 D1', write_scopes: ['d1.txt'] }] }, exec())
const idD = d.dispatch_id
const startedAt = Date.now()
const waitTimeout = await tool('dispatch_wait').execute({ dispatch_id: idD, timeout_seconds: 0.15 }, exec())
const elapsed = Date.now() - startedAt
ok('wait times out cleanly with the current board', waitTimeout.settled === false && waitTimeout.timed_out === true && waitTimeout.summary.includes('b1') && waitTimeout.board.includes('b1') && elapsed >= 100 && elapsed < 2000)
turnEnd(d.branches[0].session_id, 'completed')
await sleep(30)

/* ---------- E. cold-but-existing sessions: completed round → done; unfinished → failed ---------- */
const e = await tool('dispatch_spawn').execute({ tasks: [{ title: 'E1', goal: '做 E1', write_scopes: ['e1.txt'] }, { title: 'E2', goal: '做 E2', write_scopes: ['e2.txt'] }] }, exec())
const idE = e.dispatch_id
const sE1 = e.branches[0].session_id
const sE2 = e.branches[1].session_id
ok('E: both branches running', e.branches.every(x => x.state === 'running'))
coldSessions.add(sE1)
branchEvents.set(sE1, [
  { type: 'event', event: { type: 'turn/start', time: Date.now() - 500, data: { turn: 1 } } },
  { type: 'event', event: { type: 'turn/end', time: Date.now() + 1000, data: { reason: { kind: 'completed' } } } },
])
await sleep(40)
await triggerPump()
ok('cold session with a fresh completed turn/end settles done (missed-event path)', branchOf(idE, 'b1').state === 'settled' && branchOf(idE, 'b1').outcome === 'done' && (branchOf(idE, 'b1').error === undefined || branchOf(idE, 'b1').error === ''))

/* cold unfinished branch with a dependent: must fail as interrupted, never done */
const f = await tool('dispatch_spawn').execute({ tasks: [{ title: 'F1', goal: '做 F1', write_scopes: ['f1.txt'] }, { title: 'F2', goal: '做 F2', write_scopes: ['f2.txt'], depends_on: [0] }] }, exec())
const idF = f.dispatch_id
const sF1 = f.branches[0].session_id
ok('F: b1 starts while E2 holds the other slot; b2 waits on depends_on', branchOf(idF, 'b1').state === 'running' && branchOf(idF, 'b2').state === 'queued')
coldSessions.add(sF1)
branchEvents.set(sF1, [{ type: 'event', event: { type: 'turn/start', time: Date.now() - 500, data: { turn: 1 } } }])
await sleep(40)
await triggerPump()
await sleep(80)
await triggerPump()
await sleep(80)
ok('cold unfinished branch fails as interrupted (never done)', branchOf(idF, 'b1').state === 'settled' && branchOf(idF, 'b1').outcome === 'failed' && branchOf(idF, 'b1').errorKind === '会话中断/已卸载' && branchOf(idF, 'b1').error.includes('did not finish'))
ok('its dependent is cancelled, not started', branchOf(idF, 'b2').state === 'settled' && branchOf(idF, 'b2').outcome === 'cancelled' && branchOf(idF, 'b2').cancelReason === 'dependency_failed')
turnEnd(sE2, 'completed')
await sleep(40)

/* pending button-card approval + cold-looking state must not be settled underneath the bridge */
const g = await tool('dispatch_spawn').execute({ tasks: [{ title: 'G1', goal: '做 G1', write_scopes: ['g1.txt'] }] }, exec())
const idG = g.dispatch_id
const sG = g.branches[0].session_id
const stG = saved()
stG.approvals = stG.approvals || {}
stG.approvals['ap-coldpend1'] = { id: 'ap-coldpend1', dispatchId: idG, branch: 'b1', sessionId: sG, ownerSessionId: 'sess-A', toolName: 'ops_bash', reason: 'x', createdAt: Date.now() }
fs.writeFileSync(statePath, JSON.stringify(stG, null, 2))
coldSessions.add(sG)
await sleep(40)
await triggerPump()
await sleep(80)
await triggerPump()
await sleep(60)
ok('branch waiting for a button-card approval is not settled by reconcile', branchOf(idG, 'b1').state === 'running' && !branchOf(idG, 'b1').outcome)
ok('pending approval record is left untouched', saved().approvals['ap-coldpend1'] !== undefined && saved().approvals['ap-coldpend1'].decision === undefined)
const stG2 = saved()
delete stG2.approvals['ap-coldpend1']
fs.writeFileSync(statePath, JSON.stringify(stG2, null, 2))
coldSessions.delete(sG)
turnEnd(sG, 'completed')
await sleep(40)

/* transient state() errors (ETIMEDOUT) are not session/not-found: never fail the branch; recover */
const h = await tool('dispatch_spawn').execute({ tasks: [{ title: 'H1', goal: '做 H1', write_scopes: ['h1.txt'] }] }, exec())
const idH = h.dispatch_id
const sH = h.branches[0].session_id
transientSessions.set(sH, 3)
await sleep(40)
await triggerPump()
await sleep(60)
await triggerPump()
ok('two transient state errors do not fail the branch as deleted', branchOf(idH, 'b1').state === 'running' && !branchOf(idH, 'b1').outcome && (branchOf(idH, 'b1').error === undefined || branchOf(idH, 'b1').error === ''))
await sleep(50)
await triggerPump()
ok('after state reads recover the branch is still running', branchOf(idH, 'b1').state === 'running')
turnEnd(sH, 'completed')
await sleep(40)
ok('H settles normally after transient errors', branchOf(idH, 'b1').outcome === 'done')

/* max-tokens is a failure, not done; and an active batch sorts first on the board */
const i = await tool('dispatch_spawn').execute({ tasks: [{ title: 'I1', goal: '做 I1', write_scopes: ['i1.txt'] }, { title: 'I2', goal: '做 I2', write_scopes: ['i2.txt'], depends_on: [0] }] }, exec())
const idI = i.dispatch_id
const sI1 = i.branches[0].session_id
const resActive = await routes.get('/api/dispatch-board.data').fetch({ url: '/api/dispatch-board.data' })
const boardActive = await resActive.json()
ok('board puts the active batch first', boardActive.dispatches[0].id === idI && boardActive.dispatches[0].status === 'running' && boardActive.dispatches[0].branches[0].state === 'running')
ok('board totals count only the live running/queued branches', boardActive.totals.running === 1 && boardActive.totals.queued === 1)
turnEnd(sI1, 'max-tokens')
await sleep(70)
ok('max-tokens settles failed, never done', branchOf(idI, 'b1').state === 'settled' && branchOf(idI, 'b1').outcome === 'failed' && branchOf(idI, 'b1').errorKind === '输出超限（max-tokens）' && branchOf(idI, 'b1').error.includes('max-tokens'))
ok('dependent of a max-tokens failure is cancelled', branchOf(idI, 'b2').outcome === 'cancelled' && branchOf(idI, 'b2').cancelReason === 'dependency_failed')
const statusI = await tool('dispatch_status').execute({ dispatch_id: idI }, exec())
ok('status exposes the max-tokens cause', statusI.branches[0].status === 'failed' && statusI.branches[0].error_kind === '输出超限（max-tokens）')
const collectI = await tool('dispatch_collect').execute({ dispatch_id: idI }, exec())
ok('collect gap carries the max-tokens cause', collectI.gaps.some(gap => gap.branch === 'b1' && gap.kind === 'failed' && gap.detail.includes('[输出超限（max-tokens）]')))

/* ---------- J. subagent accounting, configurable event window & boundary disclosure ---------- */
const j = await tool('dispatch_spawn').execute({ tasks: [{ title: 'J1', goal: '做 J1', write_scopes: ['j1.txt'] }] }, exec())
const idJ = j.dispatch_id
const sJ = j.branches[0].session_id
const emitAgent = (event, agent) => {
  for (const { listener } of listeners.get(event) || []) listener({ agent })
}
const subAgent = (id, parent, depth = 1) => ({ id, session: { id, header: { origin: 'subagent', parentSession: parent, delegationDepth: depth } } })
emitAgent('agent/created', subAgent('sub-1', sJ))
const statusJ1 = await tool('dispatch_status').execute({ dispatch_id: idJ }, exec())
ok('subagent created under a branch is counted as active', statusJ1.agents.active === 1 && statusJ1.agents.seen === 1 && statusJ1.branches[0].subagents_active === 1 && statusJ1.branches[0].subagents_seen === 1)
ok('subagent count is attributed to the owning branch and shown on the board', statusJ1.agents.by_branch[`${idJ}:b1`] && statusJ1.agents.by_branch[`${idJ}:b1`].active === 1 && statusJ1.board.includes('子代理（分支内自开，不占 maxWorkers 名额）：活跃 1，累计 1'))
ok('status reports the configured event window', statusJ1.window.messages === 120 && statusJ1.window.truncated === false)
emitAgent('agent/created', subAgent('sub-2', 'sub-1', 2))
const statusJ2 = await tool('dispatch_status').execute({ dispatch_id: idJ }, exec())
ok('nested subagents roll up to the same branch', statusJ2.agents.active === 2 && statusJ2.agents.seen === 2 && statusJ2.branches[0].subagents_active === 2)
const boardResJ = await routes.get('/api/dispatch-board.data').fetch({ url: '/api/dispatch-board.data' })
const boardJ = await boardResJ.json()
const boardJB1 = boardJ.dispatches.find(d => d.id === idJ).branches.find(b => b.branch === 'b1')
ok('board data exposes live subagent counts and window size', boardJ.agents.active === 2 && boardJ.agents.seen === 2 && boardJB1.subagentsActive === 2 && boardJB1.subagentsSeen === 2 && boardJ.windowMessages === 120)
emitAgent('agent/disposed', { id: 'sub-1' })
const statusJ3 = await tool('dispatch_status').execute({ dispatch_id: idJ }, exec())
ok('disposed subagent leaves active count but stays in the cumulative seen count', statusJ3.agents.active === 1 && statusJ3.agents.seen === 2 && statusJ3.branches[0].subagents_active === 1 && statusJ3.branches[0].subagents_seen === 2)
turnEnd(sJ, 'completed')
await sleep(60)
eventsHasMore.add(sJ)
const statusJ4 = await tool('dispatch_status').execute({ dispatch_id: idJ }, exec())
ok('truncated event window is flagged in status', statusJ4.window.truncated === true && statusJ4.branches[0].window_truncated === true)
const collectJ = await tool('dispatch_collect').execute({ dispatch_id: idJ }, exec())
const reportJ = fs.readFileSync(collectJ.report_path, 'utf8')
ok('collect carries agents/window and the summary warns about truncation', collectJ.agents.active === 1 && collectJ.agents.seen === 2 && collectJ.window.truncated === true && collectJ.summary.includes('事件窗口（最近 120 条消息）已截断'))
ok('REPORT.md discloses window truncation, subagents and the four boundaries', reportJ.includes('## 口径与边界') && reportJ.includes('最近 120 条消息窗口') && reportJ.includes('本次窗口已截断：b1') && reportJ.includes('活跃 1，累计 2（不占 maxWorkers 名额）') && reportJ.includes('没有 worktree 隔离') && reportJ.includes('本报告不自动合并') && reportJ.includes('关键词启发式') && reportJ.includes('不是安全边界'))
emitAgent('agent/disposed', { id: 'sub-2' })
const statusJ5 = await tool('dispatch_status').execute({ dispatch_id: idJ }, exec())
ok('after all subagents are disposed the branch still remembers how many ran', statusJ5.agents.active === 0 && statusJ5.agents.seen === 2 && statusJ5.branches[0].subagents_active === 0 && statusJ5.branches[0].subagents_seen === 2)

/* cancelling an already finished branch must not reopen its batch or reset its summary flag */
const cancelSettled = await tool('dispatch_cancel').execute({ dispatch_id: idA, branch: 'b1' }, exec())
ok('cancel on a settled branch is refused without reopening the batch', cancelSettled.accepted === false && dispatchOf(idA).status === 'collected' && dispatchOf(idA).summarySent === true)

console.log(`verify-resilience: ${checked} checks passed`)
clearInterval(keepAlive)
fs.rmSync(tmp, { recursive: true, force: true })
