/**
 * Host-shape smoke test: copies the plugin into a temp dir (it imports nothing
 * from @deepseek-ai) and drives apply() with a fake Cordis context.
 * Run: node scripts/verify-host.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const plugin = path.dirname(here)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-verify-'))

fs.mkdirSync(path.join(tmp, 'lib'), { recursive: true })
fs.cpSync(path.join(plugin, 'lib'), path.join(tmp, 'lib'), { recursive: true })
fs.copyFileSync(path.join(plugin, 'index.js'), path.join(tmp, 'index.js'))

const home = path.join(tmp, 'home')
const work = path.join(tmp, 'work')
fs.mkdirSync(home, { recursive: true })
fs.mkdirSync(work, { recursive: true })
process.env.DSH_HOME = home

const mod = await import(pathToFileURL(path.join(tmp, 'index.js')).href)
assert.equal(typeof mod.apply, 'function', 'apply is exported')

/* ------------------------------------------------------------ fake host */

const tools = new Map()
const toolGuards = []
let section
const commands = new Map()
const calls = { created: [], prompts: [], renames: [], cancels: [], archived: [] }
const teamCalls = []
let teamEnabledOnCaller = false
const permissionCalls = []
const presetOf = new Map()
const PRESETS = {
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
  'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
}
const agentsById = new Map()
const branchState = new Map()
const branchEvents = new Map()
const stateThrows = new Set()
const archiveThrows = new Set()
let promptThrowsAt = -1
let cancelThrows = false

const agentA = { id: 'sess-A', session: { id: 'sess-A' } }
const agentB = { id: 'sess-B', session: { id: 'sess-B' } }

const fakeTeams = {
  isEnabled(agent) { return teamEnabledOnCaller && agent.id === 'sess-A' },
  async setEnabled(agent, enabled) { teamCalls.push({ id: agent.id, enabled }); return undefined },
}

const fakePermissions = {
  current(session) { return presetOf.get(session) ?? 'workspace-write' },
  resolve(name) {
    const preset = PRESETS[name]
    if (preset === undefined) throw new Error(`unknown preset ${name}`)
    return preset
  },
  set(session, name) {
    if (PRESETS[name] === undefined) throw new Error(`unknown preset ${name}`)
    permissionCalls.push(name)
    presetOf.set(session, name)
  },
}
presetOf.set(agentA.session, 'danger-full-access')
presetOf.set(agentB.session, 'workspace-write')

const nestedWork = path.join(work, 'nested')
fs.mkdirSync(nestedWork, { recursive: true })
const workspaceAttachments = []
let attachThrowsFor = null
const fakeWorkspace = {
  id: 'ws-1',
  defaultEnvironmentId: 'env-1',
  async attachSession(sessionId) {
    if (sessionId === attachThrowsFor) throw new Error('workspace attach failed (fake)')
    workspaceAttachments.push(sessionId)
  },
}

const observedSummaries = new Map()
const fakeWorkspaceChanges = {
  summary(sessionId, seq) {
    return observedSummaries.get(`${sessionId}:${seq}`)
  },
}

const ctx = {
  tools: {
    register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) },
    guard(fn) { toolGuards.push(fn); return () => { const index = toolGuards.indexOf(fn); if (index >= 0) toolGuards.splice(index, 1) } },
  },
  systemPrompt: { section(def) { section = def; return () => {} } },
  commands: { register(def) { commands.set(def.name, def); return () => commands.delete(def.name) } },
  sessionController: {
    async create(request) {
      if (request.workspaceId !== undefined && request.cwd !== undefined) {
        throw new Error('session.create accepts workspaceId or cwd, not both')
      }
      calls.created.push(request)
      return { sessionId: `s-${calls.created.length}` }
    },
    async prompt(request) {
      if (promptThrowsAt === calls.prompts.length) throw new Error('boom: delivery failed')
      calls.prompts.push(request)
      return { accepted: true }
    },
    async rename(request) { calls.renames.push(request); return { title: request.title, seq: 1 } },
    async resolveAgent(sessionId) {
      let agent = agentsById.get(sessionId)
      if (agent === undefined) {
        agent = { id: sessionId, session: { id: sessionId } }
        agentsById.set(sessionId, agent)
      }
      return { agent }
    },
    async state(request) {
      if (stateThrows.has(request.sessionId)) throw new Error('state read failed')
      return branchState.get(request.sessionId) || { cursor: 0, active: false, running: false, queue: null, pendingInput: [] }
    },
    async events(request) {
      const id = request.address.sessionId
      if (stateThrows.has(id)) throw new Error('events read failed')
      return { records: branchEvents.get(id) || [], hasMore: false, cursor: 0 }
    },
    async cancel(request) {
      if (cancelThrows) throw new Error('session/not-found')
      calls.cancels.push(request)
      return { accepted: true }
    },
  },
  workspaceRegistry: {
    async archiveSession(id) {
      if (archiveThrows.has(id)) throw new Error('workspace/active-session')
      calls.archived.push(id)
    },
    async resolveByPath(target) {
      const real = fs.realpathSync.native(target)
      return real === fs.realpathSync.native(work) ? fakeWorkspace : undefined
    },
    resolveBySession(id) { return id === 'sess-A' ? fakeWorkspace : undefined },
    get(id) { return id === 'ws-1' ? fakeWorkspace : undefined },
    list() { return [fakeWorkspace] },
    environments: {
      mainDirectory(id) {
        if (id !== 'env-1') throw new Error('unknown environment')
        return work
      },
    },
  },
  workingDirectory: { get() { return work } },
  get(name) {
    if (name === 'agentTeams') return fakeTeams
    if (name === 'permissionPresets') return fakePermissions
    if (name === 'workspaceChanges') return fakeWorkspaceChanges
    return undefined
  },
  agents: {
    list() { return [agentA, agentB] },
    get(id) { return id === agentA.id ? agentA : (id === agentB.id ? agentB : undefined) },
  },
  on() { return () => {} },
  effect(activate) { activate(); return () => {} },
}

mod.apply(ctx, { maxBranches: 4, maxWorkers: 99 })

/* ------------------------------------------------------------- assertions */

let checked = 0
const ok = (label, condition) => { assert.ok(condition, label); checked += 1 }
const tool = name => tools.get(name)
const cmd = name => commands.get(name)
const exec = (agent = agentA) => ({ agent, signal: new AbortController().signal })
const statePath = path.join(home, 'storages', 'dsh-dispatch', 'state.json')
const readSaved = () => JSON.parse(fs.readFileSync(statePath, 'utf8'))

ok('eight tools registered', ['dispatch_mode', 'dispatch_spawn', 'dispatch_status', 'dispatch_wait', 'dispatch_send', 'dispatch_cancel', 'dispatch_collect', 'dispatch_archive']
  .every(name => tool(name) !== undefined))
ok('policy section registered', section !== undefined && section.name === 'dispatch:policy')
ok('commands registered', commands.has('dispatch') && commands.has('dispatch-status'))
ok('parameters are JSON Schema', tool('dispatch_spawn').parameters.required.includes('tasks'))
ok('nested object schema converted', tool('dispatch_spawn').parameters.properties.tasks.items.properties.goal.type === 'string')
ok('nested object keeps additionalProperties false', tool('dispatch_spawn').parameters.properties.tasks.items.additionalProperties === false)

/* off by default */
ok('no policy while off', section.text({ agent: agentA }) === '')
let refusedOff = false
try {
  await tool('dispatch_spawn').execute({ tasks: [{ goal: 'y' }] }, exec())
} catch (error) {
  refusedOff = String(error.message).includes('dispatch mode is off')
}
ok('spawn refused while off', refusedOff)

/* the fallback switch works while off, and status is readable while off */
let statusWhileOff = false
try {
  await tool('dispatch_status').execute({}, exec())
} catch (error) {
  statusWhileOff = String(error.message).includes('no dispatch from this session')
}
ok('status is readable while off', statusWhileOff)
const switched = await tool('dispatch_mode').execute({ enabled: true }, exec())
ok('mode tool turns dispatch on', switched.enabled === true && section.text({ agent: agentA }).includes('多对话分发已开启'))
await tool('dispatch_mode').execute({ enabled: false }, exec())
ok('mode tool turns dispatch off', section.text({ agent: agentA }) === '')

/* switch on for A */
ok('on reports success', cmd('dispatch').handler({ rawInput: 'on', agent: agentA }).kind === 'success')
const bareStatus = cmd('dispatch-status').handler({ agent: agentA })
ok('bare status command answers without arguments', bareStatus.kind === 'success' && bareStatus.text.includes('多对话分发'))
ok('policy injected while on', section.text({ agent: agentA }).includes('多对话分发已开启'))
ok('policy resolves from session too', section.text({ session: { id: 'sess-A' } }).includes('多对话分发已开启'))
ok('B stays off', section.text({ agent: agentB }) === '')

/* validation happens before anything is created */
const before = calls.created.length
let refusedTask = false
try {
  await tool('dispatch_spawn').execute({ tasks: [{ goal: 'ok' }, { goal: '   ' }] }, exec())
} catch (error) {
  refusedTask = String(error.message).includes('goal must be a non-empty string')
}
ok('invalid task refused', refusedTask)
ok('no session created for an invalid batch', calls.created.length === before)

/* overlapping scopes refused */
let refusedScopes = false
try {
  await tool('dispatch_spawn').execute({
    tasks: [{ goal: 'a', write_scopes: ['src/a'] }, { goal: 'b', write_scopes: ['src/a/deep'] }],
  }, exec())
} catch (error) {
  refusedScopes = String(error.message).includes('overlapping write scopes')
}
ok('overlapping scopes refused', refusedScopes && calls.created.length === before)

/* reserved shared files stay with the dispatching conversation */
let refusedReserved = false
try {
  await tool('dispatch_spawn').execute({
    tasks: [{ goal: '改清单', write_scopes: ['package.json'] }],
  }, exec())
} catch (error) {
  refusedReserved = String(error.message).includes('reserved path')
}
ok('a branch may not own the manifest', refusedReserved && calls.created.length === before)
let refusedWholeTree = false
try {
  await tool('dispatch_spawn').execute({ tasks: [{ goal: '全都改', write_scopes: ['.'] }] }, exec())
} catch (error) {
  refusedWholeTree = String(error.message).includes('explicit paths')
}
ok('a branch may not claim the whole workspace', refusedWholeTree)

/* path escapes are refused before anything is created */
let refusedDotDot = false
try {
  await tool('dispatch_spawn').execute({ tasks: [{ goal: 'x', write_scopes: ['lib/../package.json'] }] }, exec())
} catch (error) {
  refusedDotDot = String(error.message).includes('may not contain')
}
ok('a scope may not climb with ..', refusedDotDot)
let refusedAbsolute = false
try {
  await tool('dispatch_spawn').execute({ tasks: [{ goal: 'x', write_scopes: ['C:/Windows/System32'] }] }, exec())
} catch (error) {
  refusedAbsolute = String(error.message).includes('workspace-relative')
}
ok('a scope may not be absolute', refusedAbsolute)

/* containment */
let refusedOutside = false
try {
  await tool('dispatch_spawn').execute({ tasks: [{ goal: 'x' }], cwd: os.tmpdir() }, exec())
} catch (error) {
  refusedOutside = String(error.message).includes('inside this session directory')
}
ok('cwd outside the session is refused', refusedOutside)

/* spawn */
const spawned = await tool('dispatch_spawn').execute({
  tasks: [
    { title: '改造 auth', goal: '把 auth 换成 JWT', acceptance: '单测通过', write_scopes: ['src/auth'], out_of_scope: ['src/ui'] },
    { title: '改 UI', goal: '登录页接入新接口', write_scopes: ['src/ui'] },
  ],
}, exec())

ok('dispatch id returned', /^d-[0-9a-f]{12}$/.test(spawned.dispatch_id))
ok('two branches', spawned.branches.length === 2)
ok('two sessions created', calls.created.length === before + 2)
ok('create receives workspaceId only', calls.created[0].workspaceId === 'ws-1' && calls.created[0].cwd === undefined)
ok('prompts delivered', calls.prompts.length === 2)
ok('prompt is queue', calls.prompts[0].mode === 'queue')
ok('prompt carries the contract', calls.prompts[0].content[0].text.includes('结果契约'))
ok('request id is unique per delivery', calls.prompts[0].requestId !== calls.prompts[1].requestId)
ok('task.md written', fs.existsSync(path.join(spawned.root, 'b1', 'task.md')))
ok('rename uses branch prefix', calls.renames[0].title.includes(`[${spawned.dispatch_id}/b1]`))
ok('branches keep Team off by default', spawned.branches.every(branch => branch.team === 'off') && teamCalls.length === 0)
ok('branches inherit the caller permission', permissionCalls.length === 2
  && permissionCalls.every(name => name === 'danger-full-access')
  && spawned.branches.every(branch => branch.permission === 'applied'))
ok('recorded with owner', readSaved().dispatches[spawned.dispatch_id].ownerSessionId === 'sess-A')
ok('recorded status running', readSaved().dispatches[spawned.dispatch_id].status === 'running')
const leadGuardReason = toolGuards[0] && toolGuards[0]({ name: 'ops_bash', agent: agentA })
ok('lead guard is registered by default and denies heavy tools while branches are active', typeof leadGuardReason === 'string'
  && leadGuardReason.includes('轻量协调') && leadGuardReason.includes('/dispatch off'))
ok('lead guard leaves dispatch tools, subagents, integration edits and other sessions alone',
  toolGuards[0]({ name: 'dispatch_status', agent: agentA }) === undefined
  && toolGuards[0]({ name: 'subagent', agent: agentA }) === undefined
  && toolGuards[0]({ name: 'apply_patch', agent: agentA }) === undefined
  && toolGuards[0]({ name: 'ops_bash', agent: { id: spawned.branches[0].session_id } }) === undefined)

/* permissions may narrow but never widen */
cmd('dispatch').handler({ rawInput: 'on', agent: agentB })
let refusedWiden = false
try {
  await tool('dispatch_spawn').execute({ tasks: [{ goal: 'x' }], permission: 'danger-full-access' }, exec(agentB))
} catch (error) {
  refusedWiden = String(error.message).includes('never widen')
}
ok('a wider preset is refused for a narrower caller', refusedWiden)
const beforeOff = permissionCalls.length
const noPermission = await tool('dispatch_spawn').execute({ tasks: [{ goal: 'x' }], permission: 'off' }, exec())
ok('permission off leaves the default alone', permissionCalls.length === beforeOff && noPermission.branches[0].permission === 'off')

/* Agent Teams inside a branch */
const withTeam = await tool('dispatch_spawn').execute({ tasks: [{ goal: '写一段' }], team: 'on' }, exec())
ok('team on reaches the host service', teamCalls.length === 1 && teamCalls[0].enabled === true)
ok('branch reports its Team state', withTeam.branches[0].team === 'on')
teamEnabledOnCaller = true
const inherited = await tool('dispatch_spawn').execute({ tasks: [{ goal: '写一段' }], team: 'inherit' }, exec())
ok('team inherit copies the caller selection', inherited.branches[0].team === 'on' && teamCalls.length === 2)
teamEnabledOnCaller = false
const teamOff = await tool('dispatch_spawn').execute({ tasks: [{ goal: '写一段' }], team: 'off' }, exec())
ok('team off overrides the caller selection', teamOff.branches[0].team === 'off' && teamCalls.length === 2)

/* ownership */
cmd('dispatch').handler({ rawInput: 'on', agent: agentB })
let refusedForeign = false
try {
  await tool('dispatch_status').execute({ dispatch_id: spawned.dispatch_id }, exec(agentB))
} catch (error) {
  refusedForeign = String(error.message).includes('another session')
}
ok('another session cannot read the dispatch', refusedForeign)
let refusedDefault = false
try {
  await tool('dispatch_status').execute({}, exec(agentB))
} catch (error) {
  refusedDefault = String(error.message).includes('no dispatch from this session')
}
ok('foreign session gets no default dispatch', refusedDefault)
let refusedForeignSend = false
try {
  await tool('dispatch_send').execute({ dispatch_id: spawned.dispatch_id, branch: 'b1', message: 'x' }, exec(agentB))
} catch (error) {
  refusedForeignSend = String(error.message).includes('another session')
}
ok('another session cannot steer the dispatch', refusedForeignSend)

/* a branch cannot dispatch further */
const saved = readSaved()
saved.dispatches['d-branchish'] = { id: 'd-branchish', createdAt: 1, ownerSessionId: 'sess-A', cwd: work, status: 'running', branches: [{ branch: 'b1', sessionId: 'sess-B', title: 'x', goal: 'g', reportPath: 'r' }] }
fs.writeFileSync(statePath, JSON.stringify(saved), 'utf8')
let refusedDepth = false
try {
  await tool('dispatch_spawn').execute({ tasks: [{ goal: 'x' }] }, exec(agentB))
} catch (error) {
  refusedDepth = String(error.message).includes('depth is limited to 1')
}
ok('a branch session may not dispatch', refusedDepth)
delete saved.dispatches['d-branchish']
fs.writeFileSync(statePath, JSON.stringify(saved), 'utf8')

/* status: running, approval, unknown */
branchState.set('s-1', { cursor: 9, active: true, running: true, queue: null, pendingInput: [] })
branchEvents.set('s-1', [
  { event: { type: 'turn/start', time: Date.now() - 1000, data: { turn: 1 } } },
  { event: { type: 'tool/call', time: Date.now() - 900, data: { name: 'write' } } },
  { event: { type: 'workspace/changes', seq: 20, time: Date.now() - 800, data: { turn: 1 } } },
])
observedSummaries.set('s-1:20', {
  turn: 1,
  total: 2,
  files: [
    { path: 'src/auth.ts', display: 'src/auth.ts', added: 3, deleted: 1 },
    { path: 'essays/a.md', display: 'essays/a.md', added: 12, deleted: 0 },
  ],
})
branchState.set('s-2', { cursor: 4, active: false, running: false, queue: null, pendingInput: ['approval'] })
branchEvents.set('s-2', [
  { event: { type: 'workspace/changes', seq: 21, time: Date.now() - 500, data: { turn: 1 } } },
])
observedSummaries.set('s-2:21', {
  turn: 1,
  total: 1,
  files: [{ path: 'src/auth.ts', display: 'src/auth.ts', added: 1, deleted: 0 }],
})
const board = await tool('dispatch_status').execute({ dispatch_id: spawned.dispatch_id }, exec())
ok('board renders both branches', board.board.includes('b1') && board.board.includes('b2'))
ok('running branch is running', board.branches[0].status === 'running')
ok('approval branch surfaced', board.branches[1].status === 'needs-approval')
ok('board shows the tool', board.board.includes('write'))

stateThrows.add('s-2')
const degraded = await tool('dispatch_status').execute({ dispatch_id: spawned.dispatch_id }, exec())
ok('unreadable branch is unknown, not idle', degraded.branches[1].status === 'unknown')
stateThrows.delete('s-2')

/* intervention */
const sent = await tool('dispatch_send').execute({ branch: 'b2', message: '先只出方案', mode: 'steer', dispatch_id: spawned.dispatch_id }, exec())
ok('steer accepted', sent.accepted === true)
ok('steer targeted b2', calls.prompts[calls.prompts.length - 1].sessionId === 's-2')
ok('steer used steer mode', calls.prompts[calls.prompts.length - 1].mode === 'steer')

const cancelled = await tool('dispatch_cancel').execute({ branch: 'b2', dispatch_id: spawned.dispatch_id }, exec())
ok('cancel reports accepted', cancelled.accepted === true)
cancelThrows = true
const cancelFailed = await tool('dispatch_cancel').execute({ branch: 'b2', dispatch_id: spawned.dispatch_id }, exec())
cancelThrows = false
ok('failed cancel reports accepted:false', cancelFailed.accepted === false)

/* collect: invalid result + missing + write conflict */
fs.mkdirSync(path.join(spawned.root, 'b1'), { recursive: true })
fs.writeFileSync(path.join(spawned.root, 'b1', 'result.json'), JSON.stringify({}))
fs.mkdirSync(path.join(spawned.root, 'b2'), { recursive: true })
fs.writeFileSync(path.join(spawned.root, 'b2', 'result.json'), JSON.stringify({
  branch: 'b2', status: 'done', target: 'unchanged', summary: 'ok', files: ['src/auth.ts'],
}))
fs.writeFileSync(path.join(spawned.root, 'b1', 'result.json'), JSON.stringify({
  branch: 'b1', status: 'done', target: 'unchanged', summary: 'ok', files: ['src/auth.ts'],
}))
const report = await tool('dispatch_collect').execute({ dispatch_id: spawned.dispatch_id }, exec())
ok('report written', report.written === true && fs.existsSync(report.report_path))
ok('conflict detected on shared file', report.conflicts.length === 1)
ok('report carries host-observed diffs', fs.readFileSync(report.report_path, 'utf8').includes('src/auth.ts +3/-1'))
ok('collect keeps an unsettled batch running so its summary still goes out', readSaved().dispatches[spawned.dispatch_id].status === 'running')

fs.writeFileSync(path.join(spawned.root, 'b1', 'result.json'), JSON.stringify({}))
const invalidReport = await tool('dispatch_collect').execute({ dispatch_id: spawned.dispatch_id }, exec())
ok('empty result is an invalid gap', invalidReport.gaps.some(gap => gap.kind === 'invalid-result'))
ok('invalid result is not counted as done', invalidReport.summary.includes('完成 1') && invalidReport.summary.includes('不合格 1'))

const noWrite = await tool('dispatch_collect').execute({ dispatch_id: spawned.dispatch_id, write_report: false }, exec())
ok('write_report false reports written:false', noWrite.written === false && noWrite.report_path === '')

/* a human typing into a branch: foreign message + result file older than that input */
branchState.set('s-2', { cursor: 6, active: false, running: false, queue: null, pendingInput: [] })
const s2Events = [
  { event: { type: 'user/message', time: Date.now() - 400, data: { source: { kind: 'user', rpcId: `${spawned.dispatch_id}:b2:feedbeef` } } } },
  { event: { type: 'user/message', time: Date.now() + 5000, data: { source: { kind: 'user', rpcId: 'typed-by-a-human' } } } },
]
branchEvents.set('s-2', s2Events)
const intervenedReport = await tool('dispatch_collect').execute({ dispatch_id: spawned.dispatch_id }, exec())
ok('foreign message is flagged as intervention', intervenedReport.gaps.some(gap => gap.branch === 'b2' && gap.kind === 'human-intervention'))
ok('result older than the intervention is stale', intervenedReport.gaps.some(gap => gap.branch === 'b2' && gap.kind === 'result-stale'))
ok('the dispatcher own message is not counted as intervention', !intervenedReport.gaps.some(gap => gap.branch === 'b2' && gap.detail.includes('2 条')))
ok('stale branch is not counted as done', intervenedReport.summary.includes('部分 1') && intervenedReport.summary.includes('完成 0'))

/* a branch that is still running while an earlier result.json exists */
branchState.set('s-2', { cursor: 8, active: true, running: true, queue: null, pendingInput: [] })
branchEvents.set('s-2', [
  ...s2Events,
  { event: { type: 'turn/start', time: Date.now(), data: { turn: 2 } } },
  { event: { type: 'tool/call', time: Date.now(), data: { name: 'write' } } },
])
const boardWithFlag = await tool('dispatch_status').execute({ dispatch_id: spawned.dispatch_id }, exec())
ok('status exposes intervention and staleness', boardWithFlag.branches[1].intervened === true && boardWithFlag.branches[1].stale === true)
ok('board marks the stale branch', boardWithFlag.board.includes('⚠'))
const runningReport = await tool('dispatch_collect').execute({ dispatch_id: spawned.dispatch_id }, exec())
ok('running branch with an existing result is a gap', runningReport.gaps.some(gap => gap.branch === 'b2' && gap.kind === 'still-running'))

/* archive reports partial failures */
archiveThrows.add('s-1')
const archived = await tool('dispatch_archive').execute({ dispatch_id: spawned.dispatch_id }, exec())
archiveThrows.delete('s-1')
ok('archive lists the success', archived.archived.includes('b2'))
ok('archive lists the failure', archived.failed.some(item => item.branch === 'b1'))
ok('archive is not a prune for a real batch', archived.pruned === false)

/* a failed batch with no branch is pruned instead of lingering in the status list */
const emptyRecord = readSaved()
emptyRecord.dispatches['d-emptybatch'] = { id: 'd-emptybatch', createdAt: 2, ownerSessionId: 'sess-A', cwd: work, status: 'failed', branches: [] }
fs.writeFileSync(statePath, JSON.stringify(emptyRecord), 'utf8')
const pruned = await tool('dispatch_archive').execute({ dispatch_id: 'd-emptybatch' }, exec())
ok('empty failed batch is pruned', pruned.pruned === true && readSaved().dispatches['d-emptybatch'] === undefined)

/* spawn rollback when a delivery fails */
const beforeFailure = calls.created.length
const beforeArchived = calls.archived.length
promptThrowsAt = calls.prompts.length + 1
const failedRun = await tool('dispatch_spawn').execute({ tasks: [{ goal: 'a' }, { goal: 'b' }] }, exec())
promptThrowsAt = -1
ok('a failed delivery does not throw the batch', failedRun.branches.length === 2 && failedRun.branches.every(b => typeof b.state === 'string'))
ok('failing spawn still creates sessions', calls.created.length === beforeFailure + 2)
ok('failing spawn archives the failed session', calls.archived.length === beforeArchived + 1)
const lastRecord = Object.values(readSaved().dispatches).pop()
const failedBranch = lastRecord.branches.find(b => b.branch === 'b2')
ok('failing spawn records the branch failed', failedBranch.state === 'settled' && failedBranch.outcome === 'failed')

/* nested cwd: branch Session keeps its subdirectory cwd but is attached to the containing workspace */
const beforeNested = calls.created.length
const attachmentsBefore = workspaceAttachments.length
const nestedSpawn = await tool('dispatch_spawn').execute({
  cwd: nestedWork,
  tasks: [{ title: '子目录任务', goal: '在嵌套目录里干活', write_scopes: ['src'] }],
}, exec())
const nestedRecord = readSaved().dispatches[nestedSpawn.dispatch_id]
const nestedSessionId = nestedSpawn.branches[0].session_id
const nestedCreate = calls.created[beforeNested]
ok('nested cwd creates the Session by cwd only (not workspaceId)', nestedCreate.workspaceId === undefined && nestedCreate.cwd === fs.realpathSync.native(nestedWork))
ok('nested cwd Session is attached to the containing workspace', nestedRecord.workspaceId === undefined && nestedRecord.groupWorkspaceId === 'ws-1'
  && workspaceAttachments.length === attachmentsBefore + 1 && workspaceAttachments.includes(nestedSessionId))
ok('exact workspace root creation still passes workspaceId and is not attached twice', calls.created[0].workspaceId === 'ws-1' && !workspaceAttachments.includes(calls.created[0].sessionId || 's-1'))

/* grouping is best-effort: a failed attach must not fail the branch */
const beforeAttachFailure = calls.created.length
attachThrowsFor = `s-${beforeAttachFailure + 1}`
const attachFailedSpawn = await tool('dispatch_spawn').execute({
  cwd: nestedWork,
  tasks: [{ title: '归属失败任务', goal: '即使挂载失败也继续干活', write_scopes: ['src'] }],
}, exec())
attachThrowsFor = null
ok('attach failure does not fail or block the branch', attachFailedSpawn.branches[0].state === 'running'
  && attachFailedSpawn.branches[0].session_id === `s-${beforeAttachFailure + 1}`
  && !workspaceAttachments.includes(attachFailedSpawn.branches[0].session_id))

/* self-growth: branches report reusable skills; collect harvests them and later briefs reuse them */
fs.mkdirSync(path.join(work, 'tools'), { recursive: true })
const skillArtifact = path.join(work, 'tools', 'ufw_check.py')
fs.writeFileSync(skillArtifact, '# ufw crc32 check\n', 'utf8')
const skillSpawn = await tool('dispatch_spawn').execute({
  tasks: [{ title: 'UFW 固件 CRC32 校验', goal: '检查 UFW 固件 CRC32 与 MCU 版本字段', write_scopes: ['tools'] }],
}, exec())
const skillResultPath = path.join(skillSpawn.root, 'b1', 'result.json')
fs.mkdirSync(path.dirname(skillResultPath), { recursive: true })
fs.writeFileSync(skillResultPath, JSON.stringify({
  branch: 'b1', status: 'done', target: 'unchanged', summary: '完成校验', files: ['tools/ufw_check.py'], open: [],
  skills: [
    { name: 'ufw-crc32-check', kind: 'script', summary: 'UFW 固件 CRC32 校验脚本', when: '修改 UFW 镜像后', path: 'tools/ufw_check.py', tags: ['ufw', 'crc32', '固件'] },
    '先核对 MCU 版本字段再合并固件',
    { name: 'bad-empty', summary: '' },
    { name: 'escape-path', kind: 'method', summary: '越界路径测试', when: '测试', path: '../outside.txt' },
  ],
}), 'utf8')
const skillCollect = await tool('dispatch_collect').execute({ dispatch_id: skillSpawn.dispatch_id }, exec())
ok('collect harvests reported skills into the workspace ledger', skillCollect.skills.enabled === true && skillCollect.skills.added === 3
  && skillCollect.skills.skipped === 1 && skillCollect.skills.scope_total === 3 && skillCollect.skills.saved === true)
ok('collect summary reports harvested skills', skillCollect.summary.includes('可复用技能 +3'))
const skillLedgerPath = path.join(home, 'storages', 'dsh-dispatch', 'skills.json')
const ledgerAfterSkill = JSON.parse(fs.readFileSync(skillLedgerPath, 'utf8'))
const skillScope = ledgerAfterSkill.scopes['ws:ws-1']
ok('ledger stores normalized skills in the workspace scope', Array.isArray(skillScope?.skills) && skillScope.skills.length === 3
  && skillScope.skills.some(item => item.name === 'ufw-crc32-check' && item.kind === 'script' && item.path === 'tools/ufw_check.py')
  && skillScope.skills.some(item => item.summary === '先核对 MCU 版本字段再合并固件'))
ok('escape path is dropped while the method remains', skillScope.skills.some(item => item.name === 'escape-path' && item.path === undefined))
ok('collect report has a reusable skills section', fs.readFileSync(skillCollect.report_path, 'utf8').includes('## 可复用能力')
  && fs.readFileSync(skillCollect.report_path, 'utf8').includes('[script] ufw-crc32-check'))
const skillCollectAgain = await tool('dispatch_collect').execute({ dispatch_id: skillSpawn.dispatch_id }, exec())
ok('repeated collect is idempotent (no duplicate skills)', skillCollectAgain.skills.added === 0 && skillCollectAgain.skills.updated === 0
  && skillCollectAgain.skills.unchanged === 3 && skillCollectAgain.skills.scope_total === 3)

const skillNext = await tool('dispatch_spawn').execute({
  tasks: [{ title: 'UFW CRC32 校验回归', goal: '再次检查 UFW 固件 CRC32 与 MCU 版本字段', write_scopes: ['tools'] }],
}, exec())
const skillNextBrief = fs.readFileSync(path.join(skillNext.root, 'b1', 'task.md'), 'utf8')
ok('later branch brief injects the relevant learned capability with its artifact path',
  skillNextBrief.includes('## 可复用能力') && skillNextBrief.includes('[script] ufw-crc32-check')
  && skillNextBrief.includes('UFW 固件 CRC32 校验脚本') && skillNextBrief.includes(fs.realpathSync.native(skillArtifact)))
ok('irrelevant capability is not injected into the new brief', !skillNextBrief.includes('escape-path'))
const ledgerAfterUse = JSON.parse(fs.readFileSync(skillLedgerPath, 'utf8'))
ok('injected capability reference count increases', ledgerAfterUse.scopes['ws:ws-1'].skills.find(item => item.name === 'ufw-crc32-check').uses === 1)
const skillsCommand = cmd('dispatch').handler({ rawInput: 'skills UFW', agent: agentA })
ok('slash command lists matching reusable capabilities', skillsCommand.kind === 'success' && skillsCommand.text.includes('可复用能力库')
  && skillsCommand.text.includes('ufw-crc32-check') && skillsCommand.text.includes('已参考 1 次'))

/* corrupt state file degrades instead of throwing */
fs.writeFileSync(statePath, 'null', 'utf8')
ok('corrupt state does not throw', cmd('dispatch').handler({ rawInput: 'status', agent: agentA }).kind === 'success')
ok('corrupt state is quarantined', fs.readdirSync(path.dirname(statePath)).some(name => name.includes('.corrupt-')))
ok('corrupt state turns the switch off', section.text({ agent: agentA }) === '')

/* switch off */
cmd('dispatch').handler({ rawInput: 'on', agent: agentA })
const off = cmd('dispatch').handler({ rawInput: 'off', agent: agentA })
ok('off reports success', off.kind === 'success')
ok('policy gone after off', section.text({ agent: agentA }) === '')

console.log(`verify-host: ${checked} checks passed`)
fs.rmSync(tmp, { recursive: true, force: true })
