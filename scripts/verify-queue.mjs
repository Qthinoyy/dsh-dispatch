/**
 * Queue / depends_on / batch-summary / board-route checks for the host half.
 * Run: node scripts/verify-queue.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const plugin = path.dirname(here)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-queue-'))
fs.mkdirSync(path.join(tmp, 'lib'), { recursive: true })
fs.cpSync(path.join(plugin, 'lib'), path.join(tmp, 'lib'), { recursive: true })
fs.copyFileSync(path.join(plugin, 'index.js'), path.join(tmp, 'index.js'))
const home = path.join(tmp, 'home')
const work = path.join(tmp, 'work')
fs.mkdirSync(home, { recursive: true })
fs.mkdirSync(work, { recursive: true })
process.env.DSH_HOME = home
const mod = await import(pathToFileURL(path.join(tmp, 'index.js')).href)

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const tools = new Map()
const commands = new Map()
const listeners = new Map()
const routes = new Map()
const calls = { created: [], prompts: [], archived: [] }
let section

const agentA = { id: 'sess-A', session: { id: 'sess-A' } }
const presetOf = new Map([[agentA.session, 'danger-full-access']])
const fakePermissions = {
  current(session) { return presetOf.get(session) ?? 'workspace-write' },
  resolve(name) {
    const table = {
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
    }
    if (table[name] === undefined) throw new Error('unknown preset')
    return table[name]
  },
  set(session, name) { presetOf.set(session, name) },
}

const ctx = {
  tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
  systemPrompt: { section(def) { section = def; return () => {} } },
  commands: { register(def) { commands.set(def.name, def); return () => commands.delete(def.name) } },
  sessionController: {
    async create() { const sessionId = `s-${calls.created.length + 1}`; calls.created.push({ sessionId }); return { sessionId } },
    async prompt(request) { calls.prompts.push(request); return { accepted: true } },
    async rename(request) { return { title: request.title, seq: 1 } },
    async state() { return { running: true, active: true, queue: null, pendingInput: [] } },
    async events() { return { records: [], hasMore: false, cursor: 0 } },
    async resolveAgent(sessionId) { return { agent: { id: sessionId, session: { id: sessionId } } } },
    async cancel() { return { accepted: true } },
  },
  workspaceRegistry: {
    async archiveSession(id) { calls.archived.push(id) },
    async resolveByPath() { return { id: 'ws-1', path: work } },
  },
  workingDirectory: { get() { return work } },
  agents: { list() { return [agentA] }, get(id) { return id === agentA.id ? agentA : undefined } },
  get(name) {
    if (name === 'permissionPresets') return fakePermissions
    if (name === 'sandboxPolicy') return { defaultMode: 'danger-full-access', resolve() { return { mode: 'danger-full-access' } } }
    return undefined
  },
  connection: { fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } } },
  on(event, listener) {
    const list = listeners.get(event) ?? []
    list.push(listener)
    listeners.set(event, list)
    return () => {}
  },
  effect(fn) { fn(); return () => {} },
}

mod.apply(ctx, { maxBranches: 4, maxWorkers: 1 })
const tool = name => tools.get(name)
const exec = () => ({ agent: agentA, signal: new AbortController().signal })
const statePath = path.join(home, 'storages', 'dsh-dispatch', 'state.json')
const saved = () => JSON.parse(fs.readFileSync(statePath, 'utf8'))
const emit = (sessionId, event) => {
  for (const listener of listeners.get('session/event') ?? []) listener({ id: sessionId }, event)
}
const turnEnd = (sessionId, kind = 'completed') => emit(sessionId, { type: 'turn/end', data: { reason: { kind } } })

let checked = 0
const ok = (label, condition) => { assert.ok(condition, label); checked += 1 }
const dispatchOf = id => saved().dispatches[id]
const branchOf = (id, name) => dispatchOf(id).branches.find(b => b.branch === name)

ok('board route registered', routes.has('/api/dispatch-board.data'))
commands.get('dispatch').handler({ rawInput: 'on', agent: agentA })

/* invalid depends_on is refused before anything is created */
let badDep = false
try {
  await tool('dispatch_spawn').execute({ tasks: [{ goal: 'A', depends_on: [0] }] }, exec())
} catch (error) { badDep = String(error.message).includes('earlier task') }
ok('self/forward dependency refused', badDep)
let badDep2 = false
try {
  await tool('dispatch_spawn').execute({ tasks: [{ goal: 'A' }, { goal: 'B', depends_on: [5] }] }, exec())
} catch (error) { badDep2 = String(error.message).includes('earlier task') }
ok('out-of-range dependency refused', badDep2)

/* queue: one worker, three tasks chained by depends_on */
const spawned = await tool('dispatch_spawn').execute({
  tasks: [
    { title: 'A', goal: '做 A', write_scopes: ['a.txt'] },
    { title: 'B', goal: '做 B', write_scopes: ['b.txt'], depends_on: [0] },
    { title: 'C', goal: '做 C', write_scopes: ['c.txt'], depends_on: [1] },
  ],
}, exec())
const id = spawned.dispatch_id
ok('only the first task starts under maxWorkers 1', spawned.branches[0].state === 'running'
  && spawned.branches[1].state === 'queued' && spawned.branches[2].state === 'queued')
ok('queued branches have no session yet', spawned.branches[0].session_id === 's-1' && spawned.branches[1].session_id === '')
ok('queued branches report depends_on', JSON.stringify(spawned.branches[1].depends_on) === JSON.stringify(['b1'])
  && JSON.stringify(spawned.branches[2].depends_on) === JSON.stringify(['b2']))
ok('only one session was created', calls.created.length === 1 && calls.prompts.length === 1)
ok('task spec is persisted for queued branches', branchOf(id, 'b2').scopes[0] === 'b.txt')
ok('send to a queued branch is refused', await (async () => {
  try { await tool('dispatch_send').execute({ dispatch_id: id, branch: 'b2', message: 'hi' }, exec()); return false }
  catch (error) { return String(error.message).includes('has not started yet') }
})())

/* write result files so the batch summary can tally them */
const d = spawnRoot()
function spawnRoot() { return path.join(work, '.dsh-dispatch', id) }
for (const name of ['b1', 'b2', 'b3']) {
  fs.mkdirSync(path.join(d, name), { recursive: true })
  fs.writeFileSync(path.join(d, name, 'result.json'), JSON.stringify({ branch: name, status: 'done', target: 'unchanged', summary: 'ok' }))
}

turnEnd('s-1', 'completed')
await sleep(40)
ok('b1 settled done after turn/end', branchOf(id, 'b1').state === 'settled' && branchOf(id, 'b1').outcome === 'done')
ok('b2 starts once b1 is done', branchOf(id, 'b2').state === 'running' && branchOf(id, 'b2').sessionId === 's-2')
ok('b3 still waits on b2', branchOf(id, 'b3').state === 'queued' && calls.created.length === 2)

turnEnd('s-2', 'completed')
await sleep(40)
ok('b3 starts once b2 is done', branchOf(id, 'b3').state === 'running' && branchOf(id, 'b3').sessionId === 's-3')
ok('three sessions created in order', calls.created.length === 3)

const promptsBeforeSummary = calls.prompts.length
turnEnd('s-3', 'completed')
await sleep(60)
ok('all branches settled', [1, 2, 3].every(n => branchOf(id, `b${n}`).state === 'settled' && branchOf(id, `b${n}`).outcome === 'done'))
const summaryPrompt = calls.prompts.find(request => request.sessionId === 'sess-A')
ok('one batch summary is sent back to the owner session', summaryPrompt !== undefined
  && String(summaryPrompt.requestId).includes(`${id}:summary`) && summaryPrompt.content[0].text.includes('已全部结算'))
ok('summary tallies completed branches', summaryPrompt.content[0].text.includes('完成 3'))
ok('summary prompt added exactly one extra prompt', calls.prompts.length === promptsBeforeSummary + 1)
ok('summarySent is recorded', dispatchOf(id).summarySent === true)

/* repeated turn/end and pump ticks do not send a second summary */
turnEnd('s-3', 'completed')
await sleep(40)
ok('no duplicate summary', calls.prompts.filter(request => request.sessionId === 'sess-A').length === 1)

/* board route serves JSON */
const response = await routes.get('/api/dispatch-board.data').fetch({ url: '/api/dispatch-board.data' })
const board = await response.json()
ok('board lists the finished batch', board.dispatches.length === 1 && board.dispatches[0].id === id)
ok('board exposes branch outcome and depends_on', board.dispatches[0].branches[2].outcome === 'done'
  && board.dispatches[0].branches[2].dependsOn[0] === 'b2' && board.dispatches[0].branches[2].result.verdict === 'done')
ok('board exposes maxWorkers', board.maxWorkers === 1)

/* failed dependency cancels its dependents */
const second = await tool('dispatch_spawn').execute({
  tasks: [
    { title: 'X', goal: '做 X', write_scopes: ['x.txt'] },
    { title: 'Y', goal: '做 Y', write_scopes: ['y.txt'], depends_on: [0] },
  ],
}, exec())
const id2 = second.dispatch_id
ok('second batch: b1 running, b2 queued', second.branches[0].state === 'running' && second.branches[1].state === 'queued')
turnEnd(second.branches[0].session_id, 'error')
await sleep(60)
ok('failed dependency cancels the dependent', branchOf(id2, 'b1').outcome === 'failed'
  && branchOf(id2, 'b2').outcome === 'cancelled' && branchOf(id2, 'b2').cancelReason === 'dependency_failed')
ok('second batch summary records the cancellation', calls.prompts.some(request =>
  request.sessionId === 'sess-A' && request.content[0].text.includes(id2) && request.content[0].text.includes('取消 1')))

/* cancelling a queued branch before it starts */
const third = await tool('dispatch_spawn').execute({
  tasks: [
    { title: 'P', goal: '做 P', write_scopes: ['p.txt'] },
    { title: 'Q', goal: '做 Q', write_scopes: ['q.txt'] },
  ],
}, exec())
const id3 = third.dispatch_id
const cancelled = await tool('dispatch_cancel').execute({ dispatch_id: id3, branch: 'b2' }, exec())
ok('queued branch can be cancelled', cancelled.accepted === true && branchOf(id3, 'b2').outcome === 'cancelled'
  && branchOf(id3, 'b2').cancelReason === 'cancelled_by_user')
turnEnd(third.branches[0].session_id, 'completed')
await sleep(60)
ok('remaining branch still finishes the batch', branchOf(id3, 'b1').outcome === 'done'
  && calls.prompts.some(request => request.sessionId === 'sess-A' && request.content[0].text.includes(id3)))

/* reopening finished branches: dispatch_send re-enters the queue and re-summarises */
const createdBeforeReopen = calls.created.length
const promptsBeforeReopen = calls.prompts.length
const reopen = await tool('dispatch_send').execute({ dispatch_id: id, branch: 'b2', message: '更新 b2 的结果并重写 result.json' }, exec())
ok('send to a settled branch is accepted immediately when a slot is free', reopen.accepted === true && reopen.queued === false && reopen.mode === 'queue')
ok('settled branch is running again on the same session', branchOf(id, 'b2').state === 'running' && branchOf(id, 'b2').sessionId === 's-2' && branchOf(id, 'b2').outcome === '')
ok('reopening resets the batch to running and its summary flag', dispatchOf(id).status === 'running' && dispatchOf(id).summarySent === false)
const reopenPrompt = calls.prompts[promptsBeforeReopen]
ok('continuation prompt targets the existing branch session', calls.prompts.length === promptsBeforeReopen + 1 && reopenPrompt.sessionId === 's-2' && String(reopenPrompt.requestId).includes(`${id}:b2:send`))
ok('reopening creates no new session', calls.created.length === createdBeforeReopen)
fs.writeFileSync(path.join(d, 'b2', 'result.json'), JSON.stringify({ branch: 'b2', status: 'done', target: 'unchanged', summary: '第二轮结果' }))
turnEnd('s-2', 'completed')
await sleep(80)
const idSummaries = () => calls.prompts.filter(request => request.sessionId === 'sess-A' && String(request.requestId).includes(`${id}:summary`))
ok('reopened branch settles again', branchOf(id, 'b2').state === 'settled' && branchOf(id, 'b2').outcome === 'done')
ok('a fresh summary is sent after the reopened round', idSummaries().length === 2 && dispatchOf(id).summarySent === true)
ok('fresh summary is based on the latest settled round', idSummaries().at(-1).content[0].text.includes('完成 3'))

/* reopening while every slot is busy queues the continuation behind maxWorkers */
const fourth = await tool('dispatch_spawn').execute({
  tasks: [
    { title: 'R1', goal: '做 R1', write_scopes: ['r1.txt'] },
    { title: 'R2', goal: '做 R2', write_scopes: ['r2.txt'] },
  ],
}, exec())
const id4 = fourth.dispatch_id
ok('fourth batch occupies the only slot', branchOf(id4, 'b1').state === 'running' && branchOf(id4, 'b2').state === 'queued')
const promptsS5 = () => calls.prompts.filter(request => request.sessionId === 's-5' && String(request.requestId).includes(':send'))
const q1 = await tool('dispatch_send').execute({ dispatch_id: id3, branch: 'b1', message: '续派 1：更新 b1' }, exec())
ok('reopening waits in the queue when maxWorkers is full', q1.accepted === true && q1.queued === true && branchOf(id3, 'b1').state === 'queued' && branchOf(id3, 'b1').sessionId === 's-5')
ok('waiting continuation is not delivered yet', promptsS5().length === 0)
ok('waiting batch is running with its summary pending', dispatchOf(id3).status === 'running' && dispatchOf(id3).summarySent === false)
const interim = await tool('dispatch_collect').execute({ dispatch_id: id3 }, exec())
ok('collect during a reopened round reports the queued continuation and keeps the batch running', interim.summary.includes('排队 1') && dispatchOf(id3).status === 'running')
const q2 = await tool('dispatch_send').execute({ dispatch_id: id3, branch: 'b1', message: '续派 2：补充说明' }, exec())
ok('a second send while waiting is appended in order', q2.queued === true && (branchOf(id3, 'b1').pendingSends || []).length === 2)
turnEnd(branchOf(id4, 'b1').sessionId, 'completed')
await sleep(80)
ok('waiting continuation takes the freed slot and drains its messages in order', branchOf(id3, 'b1').state === 'running' && promptsS5().length === 2
  && calls.prompts.filter(request => request.sessionId === 's-5').at(-2).content[0].text === '续派 1：更新 b1'
  && calls.prompts.filter(request => request.sessionId === 's-5').at(-1).content[0].text === '续派 2：补充说明')
ok('newer queued task waits while the reopened branch holds the slot', branchOf(id4, 'b2').state === 'queued')
turnEnd('s-5', 'completed')
await sleep(100)
ok('reopened branch settles and its batch summary goes out again', branchOf(id3, 'b1').outcome === 'done'
  && dispatchOf(id3).summarySent === true
  && calls.prompts.filter(request => request.sessionId === 'sess-A' && String(request.requestId).includes(`${id3}:summary`)).length === 2)
ok('slot passes to the next queued branch of the newer batch', branchOf(id4, 'b2').state === 'running' && branchOf(id4, 'b2').sessionId === 's-7')
turnEnd(branchOf(id4, 'b2').sessionId, 'completed')
await sleep(80)
ok('fourth batch settles and sends its summary', branchOf(id4, 'b1').outcome === 'done' && branchOf(id4, 'b2').outcome === 'done'
  && calls.prompts.some(request => request.sessionId === 'sess-A' && request.content[0].text.includes(id4) && request.content[0].text.includes('已全部结算')))

/* cancelling a reopened continuation before it gets a slot */
const fifth = await tool('dispatch_spawn').execute({
  tasks: [
    { title: 'T1', goal: '做 T1', write_scopes: ['t1.txt'] },
    { title: 'T2', goal: '做 T2', write_scopes: ['t2.txt'] },
  ],
}, exec())
const id5 = fifth.dispatch_id
const reFailed = await tool('dispatch_send').execute({ dispatch_id: id2, branch: 'b1', message: '续派到排队中的失败分支' }, exec())
ok('a failed settled branch can be reopened into the queue', reFailed.queued === true && branchOf(id2, 'b1').state === 'queued' && branchOf(id2, 'b1').outcome === '')
const cancelledContinuation = await tool('dispatch_cancel').execute({ dispatch_id: id2, branch: 'b1' }, exec())
await sleep(60)
ok('cancel drops a queued continuation before delivery', cancelledContinuation.accepted === true && branchOf(id2, 'b1').state === 'settled' && branchOf(id2, 'b1').outcome === 'cancelled' && branchOf(id2, 'b1').cancelReason === 'cancelled_by_user' && (branchOf(id2, 'b1').pendingSends || []).length === 0)
ok('the cancelled continuation never reaches the old session', calls.prompts.filter(request => request.sessionId === 's-4' && String(request.requestId).includes(':send')).length === 0)
ok('id5 is still occupying the slot', branchOf(id5, 'b1').state === 'running' && branchOf(id5, 'b2').state === 'queued')

console.log(`verify-queue: ${checked} checks passed`)
fs.rmSync(tmp, { recursive: true, force: true })
