/**
 * Proactive compaction checks: pure pressure policy + host wiring (dispatcher
 * compaction after turn/end, cooldown/busy retry, mode-off, branch compaction
 * before a reopened continuation, and the off switch).
 * Run: node scripts/verify-compact.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  compactCooldownMs,
  compactRatio,
  DEFAULT_COMPACT_RATIO,
  proactiveCompactOn,
  shouldProactivelyCompact,
} from '../lib/compact.js'

let checked = 0
const ok = (label, condition) => { assert.ok(condition, label); checked += 1 }
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

/* ---------------------------------------------------------- pure policy */

ok('ratio defaults to 60%', compactRatio({}) === 0.6 && DEFAULT_COMPACT_RATIO === 0.6)
ok('ratio clamps into 0.2–0.95 and ignores non-numbers', compactRatio({ compactRatio: 0.01 }) === 0.2
  && compactRatio({ compactRatio: 9 }) === 0.95 && compactRatio({ compactRatio: 'nope' }) === 0.6)
ok('cooldown defaults to 60s and clamps', compactCooldownMs({}) === 60000
  && compactCooldownMs({ compactCooldownSeconds: 0 }) === 0
  && compactCooldownMs({ compactCooldownSeconds: -5 }) === 60000
  && compactCooldownMs({ compactCooldownSeconds: 999999 }) === 86400000)
ok('proactive compaction is on by default and off only with the explicit flag', proactiveCompactOn({}) === true
  && proactiveCompactOn({ proactiveCompact: 'auto' }) === true
  && proactiveCompactOn({ proactiveCompact: 'off' }) === false)
ok('pressure at or above the ratio triggers; below/missing/invalid does not',
  shouldProactivelyCompact({ pressureTokens: 60000, contextWindow: 100000 }, 0.6) === true
  && shouldProactivelyCompact({ pressureTokens: 59999, contextWindow: 100000 }, 0.6) === false
  && shouldProactivelyCompact({ pressureTokens: 0, contextWindow: 100000 }, 0.6) === false
  && shouldProactivelyCompact({}, 0.6) === false
  && shouldProactivelyCompact({ pressureTokens: 1, contextWindow: 0 }, 0.6) === false
  && shouldProactivelyCompact(undefined, 0.6) === false
  && shouldProactivelyCompact({ pressureTokens: Infinity, contextWindow: 100000 }, 0.6) === false)

/* ------------------------------------------------------ host harness */

const pluginDir = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))

async function createHost(config, options = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-compact-'))
  fs.mkdirSync(path.join(tmp, 'lib'), { recursive: true })
  fs.cpSync(path.join(pluginDir, 'lib'), path.join(tmp, 'lib'), { recursive: true })
  fs.copyFileSync(path.join(pluginDir, 'index.js'), path.join(tmp, 'index.js'))
  const home = path.join(tmp, 'home')
  const work = path.join(tmp, 'work')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(work, { recursive: true })
  process.env.DSH_HOME = home
  const mod = await import(pathToFileURL(path.join(tmp, 'index.js')).href)

  const tools = new Map()
  const commands = new Map()
  const listeners = new Map()
  const routes = new Map()
  const calls = { created: [], prompts: [], archived: [] }
  const compactionCalls = []
  const order = []
  const agentsById = new Map()
  const pressureBySession = new Map()
  const behaviorBySession = new Map()
  let createdCount = 0
  const makeAgent = (id) => ({
    id,
    session: { id },
    runMaintenance(job) { return job(new AbortController().signal) },
  })
  const agentA = makeAgent('sess-A')
  const agentB = makeAgent('sess-B')
  agentsById.set('sess-A', agentA)
  agentsById.set('sess-B', agentB)
  let section

  const presetOf = new Map([[agentA.session, 'danger-full-access']])
  const fakePermissions = {
    current(session) { return presetOf.get(session) ?? 'workspace-write' },
    resolve(name) {
      if (name === 'danger-full-access') return { sandbox: 'danger-full-access', approval: 'never' }
      if (name === 'workspace-write') return { sandbox: 'workspace-write', approval: 'ask' }
      throw new Error('unknown preset')
    },
    set(session, name) { presetOf.set(session, name) },
  }
  const compaction = {
    async compactNow(agent) {
      compactionCalls.push(agent.id)
      order.push(`compact:${agent.id}`)
      const behavior = behaviorBySession.get(agent.id)
      if (behavior !== undefined) return behavior(agent)
      return { shadowedSeqs: [1], shadowedTokenCount: 10 }
    },
  }
  const tokenMeter = {
    contextPressure(session) {
      return { pressureTokens: pressureBySession.get(session.id) || 0, contextWindow: 100000 }
    },
  }

  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    systemPrompt: { section(def) { section = def; return () => {} } },
    commands: { register(def) { commands.set(def.name, def); return () => commands.delete(def.name) } },
    sessionController: {
      async create() {
        createdCount += 1
        const sessionId = `s-${createdCount}`
        calls.created.push({ sessionId })
        agentsById.set(sessionId, makeAgent(sessionId))
        return { sessionId }
      },
      async prompt(request) {
        calls.prompts.push(request)
        order.push(`prompt:${request.sessionId}`)
        return { accepted: true }
      },
      async rename(request) { return { title: request.title, seq: 1 } },
      async state() { return { cursor: 0, active: false, running: false, queue: null, pendingInput: [] } },
      async events() { return { records: [], hasMore: false, cursor: 0 } },
      async resolveAgent(sessionId) {
        let agent = agentsById.get(sessionId)
        if (agent === undefined) { agent = makeAgent(sessionId); agentsById.set(sessionId, agent) }
        return { agent }
      },
      async cancel() { return { accepted: true } },
    },
    workspaceRegistry: {
      async archiveSession(id) { calls.archived.push(id) },
      async resolveByPath() { return undefined },
    },
    workingDirectory: { get() { return work } },
    agents: {
      list() { return [...agentsById.values()] },
      get(id) { return agentsById.get(id) },
    },
    get(name) {
      if (name === 'permissionPresets') return fakePermissions
      if (name === 'sandboxPolicy') return { defaultMode: 'danger-full-access', resolve() { return { mode: 'danger-full-access' } } }
      if (name === 'compaction' && options.noCompaction !== true) return compaction
      if (name === 'tokenMeter') return tokenMeter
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

  mod.apply(ctx, config)
  const emit = (sessionId, event) => {
    for (const listener of listeners.get('session/event') ?? []) listener({ id: sessionId }, event)
  }
  const turnEnd = (sessionId, kind = 'completed') => emit(sessionId, { type: 'turn/end', data: { reason: { kind } } })
  const statePath = path.join(home, 'storages', 'dsh-dispatch', 'state.json')
  return {
    ctx, home, work, agentA, agentB, tools, commands, calls, compactionCalls, order, pressureBySession,
    behaviorBySession, turnEnd, statePath,
    tool: name => tools.get(name),
    exec: (agent = agentA) => ({ agent, signal: new AbortController().signal }),
    readState: () => JSON.parse(fs.readFileSync(statePath, 'utf8')),
    section: () => section,
  }
}

/* ------------------------------------------------- dispatcher trigger */

const host = await createHost({ maxBranches: 4, maxWorkers: 4 })
const dispatchCmd = host.commands.get('dispatch')
dispatchCmd.handler({ rawInput: 'on', agent: host.agentA })
const statusText = dispatchCmd.handler({ rawInput: 'status', agent: host.agentA }).text
ok('status reports proactive compaction on with its threshold', statusText.includes('主动压缩：开') && statusText.includes('60%'))

host.pressureBySession.set('sess-A', 70000)
host.turnEnd('sess-A')
await sleep(700)
ok('dispatcher over ratio is compacted after its turn ends',
  host.compactionCalls.filter(id => id === 'sess-A').length === 1)
host.turnEnd('sess-A')
await sleep(700)
ok('cooldown prevents immediate re-compaction', host.compactionCalls.filter(id => id === 'sess-A').length === 1)

host.commands.get('dispatch').handler({ rawInput: 'on', agent: host.agentB })
host.pressureBySession.set('sess-B', 30000)
host.turnEnd('sess-B')
await sleep(700)
ok('below-threshold dispatcher is left alone', host.compactionCalls.filter(id => id === 'sess-B').length === 0)

let busyAttempts = 0
host.behaviorBySession.set('sess-B', async () => {
  busyAttempts += 1
  if (busyAttempts === 1) {
    const error = new Error('busy')
    error.code = 'busy'
    throw error
  }
  return { shadowedSeqs: [1], shadowedTokenCount: 5 }
})
host.pressureBySession.set('sess-B', 80000)
host.turnEnd('sess-B')
await sleep(700)
ok('a busy agent is retried instead of treated as compacted',
  host.compactionCalls.filter(id => id === 'sess-B').length === 1 && busyAttempts === 1)
await sleep(1700)
ok('the retry runs after the busy error clears', busyAttempts === 2)

host.commands.get('dispatch').handler({ rawInput: 'off', agent: host.agentB })
host.pressureBySession.set('sess-B', 95000)
host.turnEnd('sess-B')
await sleep(700)
ok('dispatchers with the mode off are not compacted',
  host.compactionCalls.filter(id => id === 'sess-B').length === 2 && busyAttempts === 2)

/* -------------------------------------------- branch reopen trigger */

dispatchCmd.handler({ rawInput: 'on', agent: host.agentA })
const spawned = await host.tool('dispatch_spawn').execute({
  tasks: [{ title: '续派自检', goal: '验证续派前压缩', write_scopes: ['.dsh-dispatch'] }],
}, host.exec())
const dispatchId = spawned.dispatch_id
const branchSession = spawned.branches[0].session_id
ok('branch session created', typeof branchSession === 'string' && branchSession.length > 0)

host.turnEnd(branchSession)
await sleep(60)
ok('branch settled done after turn end',
  host.readState().dispatches[dispatchId].branches[0].state === 'settled'
  && host.readState().dispatches[dispatchId].branches[0].outcome === 'done')

// Below ratio on reopen: no compaction, continuation goes through.
host.pressureBySession.set(branchSession, 20000)
const beforeLow = host.compactionCalls.length
await host.tool('dispatch_send').execute({ dispatch_id: dispatchId, branch: 'b1', message: '继续' }, host.exec())
await sleep(250)
ok('reopened branch below ratio is not compacted',
  host.compactionCalls.slice(beforeLow).filter(id => id === branchSession).length === 0)

host.turnEnd(branchSession)
await sleep(60)
ok('reopened branch settled again', host.readState().dispatches[dispatchId].branches[0].state === 'settled')

// Above ratio on reopen: compaction starts before the continuation is enqueued.
host.pressureBySession.set(branchSession, 75000)
const beforeHigh = host.compactionCalls.length
await host.tool('dispatch_send').execute({ dispatch_id: dispatchId, branch: 'b1', message: '继续第二轮' }, host.exec())
await sleep(250)
ok('reopened branch above ratio is compacted once',
  host.compactionCalls.slice(beforeHigh).filter(id => id === branchSession).length === 1)
const compactIndex = host.order.lastIndexOf(`compact:${branchSession}`)
const promptIndex = host.order.lastIndexOf(`prompt:${branchSession}`)
ok('compaction starts before the continuation prompt is enqueued', compactIndex >= 0 && promptIndex > compactIndex)

/* ---------------------------------------------- brief + policy text */

const taskBrief = fs.readFileSync(path.join(host.work, '.dsh-dispatch', dispatchId, 'b1', 'task.md'), 'utf8')
ok('task brief carries the context-discipline section',
  taskBrief.includes('## 上下文纪律') && taskBrief.includes('摘要检查点') && taskBrief.includes('result.json 和磁盘文件为准'))
ok('policy mentions proactive compaction and branch prompting',
  host.section().text({ agent: host.agentA }).includes('主动压缩')
  && host.section().text({ agent: host.agentA }).includes('dispatch_send 提醒它收敛'))

/* --------------------------------------------------- off switch */

const offHost = await createHost({ maxBranches: 4, maxWorkers: 4, proactiveCompact: 'off' })
offHost.commands.get('dispatch').handler({ rawInput: 'on', agent: offHost.agentA })
const offStatus = offHost.commands.get('dispatch').handler({ rawInput: 'status', agent: offHost.agentA }).text
ok('status shows proactive compaction off', offStatus.includes('主动压缩：关'))
offHost.pressureBySession.set('sess-A', 90000)
offHost.turnEnd('sess-A')
await sleep(700)
ok('proactiveCompact off disables dispatcher compaction', offHost.compactionCalls.length === 0)

/* --------------------------------------- no compaction service */

const plainHost = await createHost({ maxBranches: 4, maxWorkers: 4 }, { noCompaction: true })
plainHost.commands.get('dispatch').handler({ rawInput: 'on', agent: plainHost.agentA })
plainHost.pressureBySession.set('sess-A', 90000)
plainHost.turnEnd('sess-A')
await sleep(700)
ok('host without a compaction service is left untouched', plainHost.compactionCalls.length === 0)

console.log(`verify-compact: ${checked} checks passed`)
