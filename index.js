/**
 * dsh-dispatch — fan one task out to independent top-level conversations,
 * follow their progress, intervene, and collect a report that names its gaps.
 *
 * The mode switch is per Session and off by default: while it is off the
 * dispatch guidance is not injected and every dispatch tool refuses the call.
 *
 * v0 security posture: a dispatch belongs to the Session that created it,
 * branches may only live inside that Session's directory, branch paths are
 * recomputed rather than trusted from the state file, and a branch may not
 * dispatch further.
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { defineTool, ToolArgsError } from './lib/tool.js'
import { mutateState, readState, statePath } from './lib/store.js'
import {
  branchName,
  buildBoard,
  buildReport,
  buildTaskPayload,
  classifyResult,
  countRows,
  foldBranch,
  line,
  newDispatchId,
  openItemsOf,
  requestId,
  sumTokens,
} from './lib/model.js'
import { POLICY, POLICY_APPROVAL } from './lib/policy.js'
import { pickLocale, strings } from './lib/i18n.js'
import {
  artifactOf,
  bumpSkillUses,
  harvestSkills,
  loadSkillLedger,
  saveSkillLedger,
  scopeKeyFor,
  selectSkills,
} from './lib/skills.js'
import { leadGuardDenial } from './lib/lead-guard.js'
import {
  compactCooldownMs,
  compactRatio,
  proactiveCompactOn,
  shouldProactivelyCompact,
} from './lib/compact.js'

export const name = 'dsh-dispatch'
export const inject = ['tools', 'systemPrompt', 'commands', 'sessionController', 'workspaceRegistry', 'workingDirectory', 'agents', 'connection']

const DEFAULTS = {
  maxBranches: 16,
  maxWorkers: 4,
  eventWindowMessages: 60,
  reconcileAfterMs: 3000,
  stalledSeconds: 90,
  hungSeconds: 300,
  approvalBridge: true,
  approvalTimeoutSeconds: 900,
  approvalNotify: true,
  skillsEnabled: true,
  skillsMaxInject: 5,
  skillsMaxPerScope: 200,
  skillsTtlDays: 90,
  leadGuard: 'block',
  proactiveCompact: 'auto',
  compactRatio: 0.6,
  compactCooldownSeconds: 60,
  reservedPaths: ['package.json', 'cordis.patch.yml', 'pnpm-lock.yaml', 'package-lock.json', 'CHANGELOG.md', '.gitignore'],
}

const MAX_GOAL = 4000
const MAX_TITLE = 80
const SANDBOX_RANK = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 }
const APPROVAL_RANK = { never: 0, ask: 1 }

function assertBatchId(id) {
  const text = String(id)
  if (!/^d-[0-9a-z]{6,32}$/.test(text)) throw new ToolArgsError([`invalid dispatch id: ${text}`])
  return text
}

function realPathOf(target) {
  try {
    return fs.realpathSync.native(target)
  } catch {
    return path.resolve(target)
  }
}

/**
 * DSH 0.4+ groups sidebar conversations by Workspace accounting. A batch may
 * target a subdirectory of a workspace (the user's main directory is the
 * workspace root); such a directory does not match `resolveByPath` (exact
 * match only), so a cwd-only Session would be filed under "未分组".
 * Find the nearest workspace whose default environment contains `cwd`, preferring
 * the caller's own workspace when it is an ancestor. The branch keeps its own
 * subdirectory cwd; the caller attaches the new Session to this workspace after
 * creation. Older hosts without the 0.4 workspace shape return undefined.
 */
function findAncestorWorkspace(registry, cwd, callerId) {
  try {
    if (registry === undefined || registry === null) return undefined
    if (typeof registry.list !== 'function' || registry.environments === undefined) return undefined
    if (typeof registry.environments.mainDirectory !== 'function') return undefined
    const canonical = realPathOf(cwd)
    const candidates = []
    for (const workspace of registry.list() || []) {
      if (workspace === undefined || workspace === null) continue
      let directory
      try {
        directory = registry.environments.mainDirectory(workspace.defaultEnvironmentId)
      } catch {
        continue
      }
      if (typeof directory !== 'string' || directory.length === 0) continue
      const real = realPathOf(directory)
      const relative = path.relative(real, canonical)
      if (relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) {
        candidates.push({ workspace, depth: real.length })
      }
    }
    if (candidates.length === 0) return undefined
    if (typeof registry.resolveBySession === 'function') {
      let callerWorkspace
      try {
        callerWorkspace = registry.resolveBySession(callerId)
      } catch {
        callerWorkspace = undefined
      }
      const callerWorkspaceId = callerWorkspace === undefined || callerWorkspace === null
        ? undefined
        : (callerWorkspace.id ?? callerWorkspace.workspaceId)
      if (typeof callerWorkspaceId === 'string') {
        const own = candidates.find(item => item.workspace.id === callerWorkspaceId)
        if (own !== undefined) return own.workspace
      }
    }
    candidates.sort((left, right) => right.depth - left.depth)
    return candidates[0].workspace
  } catch {
    return undefined
  }
}

/** Create a directory and prove its real path stays inside the batch root. */
function ensureInside(base, target) {
  fs.mkdirSync(target, { recursive: true })
  if (!inside(realPathOf(base), realPathOf(target))) {
    throw new ToolArgsError([`refusing to write outside the batch directory: ${target}`])
  }
}

const RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    branch: { type: 'string' },
    status: { type: 'string' },
    target: { type: 'string' },
    summary: { type: 'string' },
    files: { type: 'array', items: { type: 'string' } },
    open: { type: 'array', items: { type: 'string' } },
  },
}

const SPAWN_BRANCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    branch: { type: 'string' },
    session_id: { type: 'string' },
    title: { type: 'string' },
    result_path: { type: 'string' },
    team: { type: 'string' },
    permission: { type: 'string' },
    state: { type: 'string' },
    depends_on: { type: 'array', items: { type: 'string' } },
  },
}

const STATUS_BRANCH_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    branch: { type: 'string' },
    status: { type: 'string' },
    turn: { type: 'number' },
    step: { type: 'number' },
    last: { type: 'string' },
    files: { type: 'number' },
    session_id: { type: 'string' },
    error: { type: 'string' },
    error_kind: { type: 'string' },
    tokens: { type: 'object', additionalProperties: true, properties: {} },
  },
}

function jsonOutput(schema) {
  return {
    schema,
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
  }
}

function requireAgent(exec) {
  if (exec.agent === undefined) throw new ToolArgsError(['this tool needs a calling agent'])
  return exec.agent
}

function dispatchRoot(dispatch) {
  const id = assertBatchId(dispatch.id)
  if (!path.isAbsolute(String(dispatch.cwd))) {
    throw new ToolArgsError([`dispatch ${id} has no absolute working directory`])
  }
  return path.join(dispatch.cwd, '.dsh-dispatch', id)
}

function branchDir(dispatch, branch) {
  if (!/^b[1-9]\d*$/.test(String(branch))) throw new ToolArgsError([`invalid branch name: ${branch}`])
  return path.join(dispatchRoot(dispatch), String(branch))
}

function readResult(dispatch, branch) {
  const file = path.join(branchDir(dispatch, branch), 'result.json')
  let stat
  try {
    stat = fs.statSync(file)
  } catch (error) {
    if (error && error.code === 'ENOENT') return { value: undefined, missing: true }
    return { value: undefined, parseError: error && error.message ? error.message : 'unreadable' }
  }
  try {
    return { value: JSON.parse(fs.readFileSync(file, 'utf8')), mtimeMs: stat.mtimeMs }
  } catch (error) {
    return { value: undefined, parseError: error && error.message ? error.message : 'unreadable', mtimeMs: stat.mtimeMs }
  }
}

function inside(parent, child) {
  const rel = path.relative(parent, child)
  if (rel.length === 0) return true
  if (path.isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../')
}

function scopeKey(value) {
  return String(value).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase()
}

function scopesOverlap(left, right) {
  for (const a of left) {
    for (const b of right) {
      if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return `${a} 与 ${b}`
    }
  }
  return undefined
}

export function apply(ctx, config = {}) {
  const cfg = Object.assign({}, DEFAULTS, config || {})
  cfg.eventWindowMessages = Math.min(300, Math.max(20, Math.floor(Number(cfg.eventWindowMessages) || 60)))
  const copy = strings(pickLocale(cfg))

  // Self-growth ledger: durable capabilities reported by done branches and
  // injected (relevance-filtered, bounded) into later task briefs.
  const skillsEnabled = () => cfg.skillsEnabled !== false
  const skillsFile = () => path.join(path.dirname(statePath()), 'skills.json')
  const skillsLimit = () => Math.min(12, Math.max(0, Math.floor(Number(cfg.skillsMaxInject ?? 5))))
  const skillsTtl = () => Math.min(3650, Math.max(1, Number(cfg.skillsTtlDays) || 90))
  const skillsCap = () => Math.min(2000, Math.max(1, Math.floor(Number(cfg.skillsMaxPerScope) || 200)))
  const skillScopeOf = (dispatch) => scopeKeyFor({
    workspaceId: dispatch.workspaceId,
    groupWorkspaceId: dispatch.groupWorkspaceId,
    cwd: dispatch.cwd,
  })
  const capabilitiesForBranch = (dispatch, entry) => {
    if (!skillsEnabled() || skillsLimit() === 0) return []
    try {
      const ledger = loadSkillLedger(skillsFile())
      const scope = skillScopeOf(dispatch)
      const query = [entry.title, entry.goal, entry.acceptance].filter(value => typeof value === 'string').join(' ')
      const picked = selectSkills(ledger, { scope, cwd: dispatch.cwd, query, limit: skillsLimit(), now: Date.now(), ttlDays: skillsTtl() })
      if (picked.length === 0) return []
      const { ledger: bumped } = bumpSkillUses(ledger, scope, picked.map(item => item.name), Date.now())
      saveSkillLedger(skillsFile(), bumped)
      return picked.map(item => ({
        kind: item.kind,
        name: item.name,
        summary: item.summary,
        when: item.when,
        artifact: item.artifact,
      }))
    } catch {
      return []
    }
  }

  const isOn = agent => agent !== undefined && readState().modes[agent.id] === true
  // Look services up at the point of use: a plugin composed earlier may already
  // be active while these optional services are still registering.
  const service = name => (typeof ctx.get === 'function' ? ctx.get(name) : undefined)
  // Proactive compaction: fold idle history before the host's own pressure
  // threshold. The dispatcher is compacted after a turn ends; reopened branches
  // are compacted while idle before their queued continuation starts. Host
  // services are optional (older DSH or minimal hosts simply skip) and every
  // failure is swallowed so dispatch never depends on compaction.
  const compactPercent = () => Math.round(compactRatio(cfg) * 100)
  const compactAttempts = new Map() // sessionId -> { lastAt, inFlight }
  const tryProactiveCompact = async (sessionId) => {
    if (!proactiveCompactOn(cfg)) return 'disabled'
    const compaction = service('compaction')
    const tokenMeter = service('tokenMeter')
    if (compaction === undefined || compaction === null || typeof compaction.compactNow !== 'function') return 'unavailable'
    if (tokenMeter === undefined || tokenMeter === null || typeof tokenMeter.contextPressure !== 'function') return 'unavailable'
    let agent
    try {
      agent = ctx.agents && typeof ctx.agents.get === 'function' ? ctx.agents.get(sessionId) : undefined
    } catch {
      agent = undefined
    }
    if (agent === undefined || agent === null || agent.session === undefined || agent.session === null) return 'unavailable'
    if (typeof agent.runMaintenance !== 'function') return 'unavailable'
    let pressure
    try {
      pressure = tokenMeter.contextPressure(agent.session)
    } catch {
      return 'unavailable'
    }
    if (!shouldProactivelyCompact(pressure, compactRatio(cfg))) return 'below-threshold'
    const now = Date.now()
    const prior = compactAttempts.get(sessionId)
    if (prior !== undefined && prior.inFlight) return 'busy'
    if (prior !== undefined && now - prior.lastAt < compactCooldownMs(cfg)) return 'cooldown'
    const record = { lastAt: now, inFlight: true }
    compactAttempts.set(sessionId, record)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 120000)
    if (typeof timer.unref === 'function') timer.unref()
    try {
      const result = await compaction.compactNow(agent, controller.signal)
      return result === undefined || result === null ? 'no-range' : 'compacted'
    } catch (error) {
      if (error && error.code === 'busy') {
        // Not idle yet or active maintenance: do not burn the cooldown so a
        // delayed retry from the dispatcher schedule can still succeed.
        record.lastAt = prior === undefined ? 0 : prior.lastAt
        return 'busy'
      }
      return 'failed'
    } finally {
      clearTimeout(timer)
      record.inFlight = false
    }
  }
  const compactTimers = new Map()
  const scheduleDispatcherCompaction = (sessionId, attempt = 0) => {
    if (!proactiveCompactOn(cfg)) return
    if (readState().modes[sessionId] !== true) return
    if (compactTimers.has(sessionId)) return
    const delay = attempt === 0 ? 400 : (attempt === 1 ? 1500 : 3000)
    const timer = setTimeout(() => {
      compactTimers.delete(sessionId)
      if (readState().modes[sessionId] !== true) return
      tryProactiveCompact(sessionId).then((status) => {
        if (status === 'busy' && attempt < 2) scheduleDispatcherCompaction(sessionId, attempt + 1)
      }).catch(() => {})
    }, delay)
    if (typeof timer.unref === 'function') timer.unref()
    compactTimers.set(sessionId, timer)
  }
  // Tool outputs are validated as lossless JSON by the host: never emit
  // undefined, NaN or Infinity from a return object.
  const finiteNumber = (value) => {
    const number = Number(value)
    return Number.isFinite(number) ? number : 0
  }
  const outputTokens = (tokens) => tokens === undefined || tokens === null ? undefined : {
    input: finiteNumber(tokens.input),
    cacheRead: finiteNumber(tokens.cacheRead),
    cacheWrite: finiteNumber(tokens.cacheWrite),
    output: finiteNumber(tokens.output),
    total: finiteNumber(tokens.total),
    steps: finiteNumber(tokens.steps),
  }

  /* ------------------------------------------------- subagent accounting */
  // maxWorkers caps dispatched branches only. A branch may still spawn its own
  // subagents (especially with team enabled); we cannot block that from here,
  // but we can make it visible: subscribe to host agent lifecycles and attribute
  // each subagent to a branch by walking session.header.parentSession up to the
  // branch's sessionId. Counts are in-memory since plugin start (best effort).
  const subagentRecords = new Map()
  const agentParts = (payload) => {
    const agent = payload && payload.agent !== undefined ? payload.agent : payload
    if (agent === null || typeof agent !== 'object') return undefined
    const id = agent.id !== undefined ? agent.id : (agent.session && agent.session.id)
    if (typeof id !== 'string' || id === '') return undefined
    const header = agent.session && agent.session.header && typeof agent.session.header === 'object' ? agent.session.header : {}
    return { id, header }
  }
  const trackAgentCreated = (payload) => {
    try {
      const parts = agentParts(payload)
      if (parts === undefined) return
      const origin = parts.header.origin
      const depth = Number(parts.header.delegationDepth) || 0
      if (origin !== 'subagent' && depth <= 0) return
      subagentRecords.set(parts.id, {
        id: parts.id,
        parentSession: typeof parts.header.parentSession === 'string' ? parts.header.parentSession : null,
        depth,
        active: true,
        seenAt: Date.now(),
      })
      if (subagentRecords.size > 600) {
        for (const [key, rec] of subagentRecords) {
          if (!rec.active) subagentRecords.delete(key)
          if (subagentRecords.size <= 450) break
        }
      }
    } catch { /* accounting must never break agent creation */ }
  }
  const trackAgentDisposed = (payload) => {
    try {
      const parts = agentParts(payload)
      if (parts === undefined) return
      const rec = subagentRecords.get(parts.id)
      if (rec !== undefined) rec.active = false
    } catch { /* ignore */ }
  }
  /** Attribute tracked subagents to branch keys `${dispatchId}:${branch}`. */
  const subagentSummary = () => {
    const branchBySession = new Map()
    for (const dispatch of Object.values(readState().dispatches)) {
      if (!Array.isArray(dispatch.branches)) continue
      for (const entry of dispatch.branches) {
        if (typeof entry.sessionId === 'string' && entry.sessionId !== '') branchBySession.set(entry.sessionId, `${dispatch.id}:${entry.branch}`)
      }
    }
    const ownerBranch = (rec) => {
      const visited = new Set()
      let parent = rec.parentSession
      while (typeof parent === 'string' && parent !== '' && !visited.has(parent)) {
        visited.add(parent)
        if (branchBySession.has(parent)) return branchBySession.get(parent)
        const up = subagentRecords.get(parent)
        if (up === undefined) return null
        parent = up.parentSession
      }
      return null
    }
    const byBranch = {}
    let active = 0
    let seen = 0
    for (const rec of subagentRecords.values()) {
      const key = ownerBranch(rec)
      if (key === null) continue
      const slot = byBranch[key] || (byBranch[key] = { active: 0, seen: 0 })
      slot.seen += 1
      seen += 1
      if (rec.active) { slot.active += 1; active += 1 }
    }
    return { active, seen, by_branch: byBranch }
  }
  const branchSubagents = (dispatchId, branch, summary) => {
    const slot = summary.by_branch[`${dispatchId}:${branch}`]
    return { active: slot ? slot.active : 0, seen: slot ? slot.seen : 0 }
  }

  /** Bucket one runtime failure message into a cause the user can act on. */
  const classifyError = (message) => {
    const text = String(message || '')
    if (/max[_\-\s]?tokens?|output token limit/i.test(text)) return '输出超限（max-tokens）'
    if (/Connect Timeout|UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|timed out|TIMEOUT|context deadline exceeded|deadline exceeded/i.test(text)) return '连接/请求超时'
    if (/\b429\b|rate.?limit|too many requests/i.test(text)) return '限流（429）'
    if (/context|maximum.*tokens|too many tokens|context length|token limit/i.test(text)) return '上下文超限'
    if (/\b401\b|\b403\b|unauthori[sz]ed|api.?key|authentication/i.test(text)) return '鉴权失败'
    if (/\b5\d\d\b|service unavailable|overloaded|bad gateway/i.test(text)) return '上游服务错误'
    return '模型/运行错误'
  }

  /** Only the host's explicit "session not found" means the conversation is gone. */
  const isSessionMissing = (error) => {
    if (error === null || error === undefined) return false
    const code = error.code || (error.data && error.data.code) || ''
    if (code === 'session/not-found' || code === 'subagent/not-found') return true
    const message = error instanceof Error ? error.message : (error.message || String(error))
    return /session\/not-found|session[^\n]{0,120}not found|no such session|会话不存在/i.test(String(message))
  }

  const requireOn = (exec) => {
    const caller = requireAgent(exec)
    if (!isOn(caller)) {
      throw new ToolArgsError(['dispatch mode is off for this session; the user enables it with /dispatch on'])
    }
    return caller
  }

  const cwdOf = (agent) => {
    try {
      const session = agent && agent.session
      if (session !== undefined) {
        const directory = ctx.workingDirectory.get(session)
        if (typeof directory === 'string' && directory.length > 0) return directory
      }
    } catch {
      // fall through to the refusal below
    }
    // Falling back to process.cwd() would widen the containment base to wherever
    // the Host started, so refuse instead of guessing.
    throw new ToolArgsError(['cannot resolve this conversation\'s directory; open a conversation bound to a workspace before dispatching'])
  }

  const isBranch = (sessionId) => {
    for (const dispatch of Object.values(readState().dispatches)) {
      if (Array.isArray(dispatch.branches) && dispatch.branches.some(entry => entry.sessionId === sessionId)) return true
    }
    return false
  }

  /** Only the Session that created a dispatch may see or act on it. */
  const loadDispatch = (id, caller) => {
    const dispatches = readState().dispatches
    if (id !== undefined && id !== null && String(id).length > 0) {
      const key = String(id)
      if (!Object.hasOwn(dispatches, key)) throw new ToolArgsError([`unknown dispatch id: ${key}`])
      const found = dispatches[key]
      if (!Array.isArray(found.branches)) throw new ToolArgsError([`dispatch ${key} has no branch list`])
      if (found.ownerSessionId !== caller.id) {
        throw new ToolArgsError([`dispatch ${key} belongs to another session; each session may only collect and steer its own dispatches`])
      }
      return found
    }
    const mine = Object.values(dispatches)
      .filter(item => item && item.ownerSessionId === caller.id && Array.isArray(item.branches))
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
    if (mine.length === 0) throw new ToolArgsError(['no dispatch from this session yet; call dispatch_spawn first'])
    return mine[mine.length - 1]
  }

  const resolveBranch = (dispatch, wanted) => {
    const key = String(wanted === undefined || wanted === null ? '' : wanted).trim().toLowerCase()
    const found = dispatch.branches.find(branch => branch.branch === key || branch.sessionId === key)
    if (found === undefined) {
      throw new ToolArgsError([`unknown branch "${key}"; known: ${dispatch.branches.map(branch => branch.branch).join(', ')}`])
    }
    return found
  }

  /** Per-file change counts from the Host, keyed by each `workspace/changes` seq. */
  const collectObserved = (sessionId, events) => {
    const workspaceChanges = service('workspaceChanges')
    if (workspaceChanges === undefined || typeof workspaceChanges.summary !== 'function') return undefined
    const merged = new Map()
    for (const record of events) {
      const event = record && record.event ? record.event : record
      if (!event || event.type !== 'workspace/changes') continue
      let summary
      try {
        summary = workspaceChanges.summary(sessionId, event.seq)
      } catch {
        continue
      }
      if (summary === undefined || !Array.isArray(summary.files)) continue
      for (const file of summary.files) {
        if (!file || !file.path) continue
        const key = String(file.path)
        const entry = merged.get(key) ?? { path: key, added: 0, deleted: 0 }
        // Each summary is one turn's delta, so the same file accumulates across turns.
        entry.added += Number(file.added) || 0
        entry.deleted += Number(file.deleted) || 0
        merged.set(key, entry)
      }
    }
    return merged.size === 0 ? undefined : [...merged.values()]
  }

  const readRow = async (dispatch, entry, signal) => {
    if (!entry.sessionId || entry.state === 'queued') {
      const status = entry.state === 'queued' ? 'queued' : (entry.outcome === 'cancelled' ? 'cancelled' : (entry.outcome === 'failed' ? 'failed' : 'queued'))
      return {
        branch: entry.branch || '',
        title: entry.title,
        sessionId: entry.sessionId,
        goal: entry.goal,
        reportPath: entry.reportPath,
        result: undefined,
        readError: false,
        intervened: false,
        stale: false,
        status,
        turn: 0,
        step: 0,
        lastTool: '',
        lastAssistant: '',
        files: 0,
        observedFiles: undefined,
        queued: 0,
        idleFor: undefined,
        error: entry.error || '',
        errorKind: entry.errorKind || '',
        tokens: undefined,
        dependsOn: Array.isArray(entry.dependsOn) ? entry.dependsOn : [],
        outcome: entry.outcome || '',
        cancelReason: entry.cancelReason || '',
      }
    }
    let state = {}
    let readError = false
    try {
      state = await ctx.sessionController.state({ sessionId: entry.sessionId }, signal)
    } catch {
      readError = true
    }
    let events = []
    let eventsTruncated = false
    try {
      const page = await ctx.sessionController.events({
        address: { kind: 'session', sessionId: entry.sessionId },
        maxMessages: cfg.eventWindowMessages,
        turnWindow: { minMessages: cfg.eventWindowMessages, minTurns: 2 },
      }, signal)
      events = page && Array.isArray(page.records) ? page.records : []
      eventsTruncated = page !== undefined && page !== null && page.hasMore === true
    } catch {
      readError = true
    }
    const folded = foldBranch({
      events,
      state,
      stalledSeconds: cfg.stalledSeconds,
      hungSeconds: cfg.hungSeconds,
      readError,
      // Messages this plugin delivered carry this prefix in source.rpcId; anything
      // else in the branch is a human (or another source) stepping in.
      expectedPrefix: `${dispatch.id}:${entry.branch}:`,
      // `workspace/changes` only announces a turn; the per-file counts live on the
      // Host and are served by `workspaceChanges.summary` for the event's seq.
      observedFiles: collectObserved(entry.sessionId, events),
    })
    const { value: result, parseError, mtimeMs } = readResult(dispatch, entry.branch)
    const lastInput = Math.max(folded.lastForeignTime || 0, folded.lastTurnStartTime || 0)
    const stale = result !== undefined && mtimeMs !== undefined && lastInput > mtimeMs
    const branchMismatch = result && typeof result === 'object' && !Array.isArray(result)
      && result.branch !== undefined && String(result.branch).trim().toLowerCase() !== entry.branch
    // The durable outcome recorded from the turn/end event wins over a missing
    // event window (deleted session, trimmed history): a branch recorded failed
    // must still be reported as failed with its cause, not downgraded to idle/unknown.
    let effectiveStatus = folded.status
    if (entry.state === 'settled') {
      if (entry.outcome === 'failed') effectiveStatus = 'failed'
      else if (entry.outcome === 'cancelled') effectiveStatus = 'cancelled'
      else if (entry.outcome === 'blocked') effectiveStatus = 'blocked'
      else if (entry.outcome === 'aborted') effectiveStatus = 'aborted'
      else if (entry.outcome === 'interrupted') effectiveStatus = 'aborted'
      // Durable outcome wins: once the branch settled done, late session activity
      // (a queued message, a subagent notification, someone typing in the branch)
      // must not flip status/collect back to running/still-running.
      else if (entry.outcome === 'done') effectiveStatus = 'idle'
    }
    const sub = branchSubagents(dispatch.id, entry.branch, subagentSummary())
    return Object.assign({
      branch: entry.branch || '',
      title: entry.title,
      sessionId: entry.sessionId,
      goal: entry.goal,
      reportPath: path.join(branchDir(dispatch, entry.branch), 'result.json'),
      result,
      resultError: parseError,
      branchMismatch,
      readError,
      intervened: folded.foreignMessages > 0,
      stale,
      dependsOn: Array.isArray(entry.dependsOn) ? entry.dependsOn : [],
      outcome: entry.outcome || '',
      cancelReason: entry.cancelReason || '',
    }, folded, {
      status: effectiveStatus,
      error: entry.error || folded.error || '',
      errorKind: (entry.error || folded.error) ? (entry.errorKind || classifyError(entry.error || folded.error)) : '',
      tokens: folded.tokens,
      windowMessages: cfg.eventWindowMessages,
      windowTruncated: eventsTruncated,
      subagentsActive: sub.active,
      subagentsSeen: sub.seen,
    })
  }

  /* ------------------------------------------------ queue & supervisor */

  const internalSignal = () => new AbortController().signal
  const sleepAbortable = (ms, signal) => new Promise((resolve) => {
    if (signal !== undefined && signal.aborted) { resolve(); return }
    const onAbort = () => { clearTimeout(timer); resolve() }
    const timer = setTimeout(() => {
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
  })

  const cancelDependents = (state, dispatchId, reason) => {
    const dispatch = state.dispatches[dispatchId]
    if (!dispatch || !Array.isArray(dispatch.branches)) return
    let changed = true
    while (changed) {
      changed = false
      for (const entry of dispatch.branches) {
        if (entry.state === 'settled') continue
        if (!Array.isArray(entry.dependsOn) || entry.dependsOn.length === 0) continue
        const blocked = entry.dependsOn.some((name) => {
          const dep = dispatch.branches.find(other => other.branch === name)
          return dep === undefined || (dep.state === 'settled' && dep.outcome !== 'done')
        })
        if (blocked) {
          entry.state = 'settled'
          entry.outcome = 'cancelled'
          entry.cancelReason = reason
          delete entry.pendingSends
          entry.settledAt = Date.now()
          changed = true
        }
      }
    }
  }

  const settleBranch = (dispatchId, branchName, outcome, message, errorKind) => {
    mutateState((state) => {
      const dispatch = state.dispatches[dispatchId]
      if (!dispatch || !Array.isArray(dispatch.branches)) return
      const entry = dispatch.branches.find(b => b.branch === branchName)
      if (!entry || entry.state === 'settled') return
      entry.state = 'settled'
      entry.outcome = outcome
      entry.settledAt = Date.now()
      delete entry.pendingSends
      if (outcome === 'done') {
        delete entry.error
        delete entry.errorKind
      } else if (message !== undefined && String(message).trim() !== '') {
        entry.error = String(message).slice(0, 300)
        entry.errorKind = errorKind || classifyError(message)
      }
      if (outcome !== 'done') {
        cancelDependents(state, dispatchId, outcome === 'cancelled' ? 'dependency_cancelled' : 'dependency_failed')
      }
    })
  }

  // Per-session prompt ordering: a reopened branch's queued continuation
  // messages and any direct dispatch_send while that drain is in flight share
  // one chain. Enqueueing all queued items before the first await means a new
  // send always lands after the already-queued ones (FIFO), never between them.
  const sendChains = new Map()
  const enqueueSessionPrompt = (sessionId, fn) => {
    const previous = sendChains.get(sessionId) || Promise.resolve()
    const run = previous.catch(() => {}).then(fn)
    const tail = run.catch(() => {})
    sendChains.set(sessionId, tail)
    tail.then(() => { if (sendChains.get(sessionId) === tail) sendChains.delete(sessionId) })
    return run
  }

  /**
   * Attach a cwd-only branch Session to the workspace containing the batch's
   * cwd, so it appears in that workspace group in the DSH sidebar instead of
   * "未分组". Best effort: grouping must never fail or interrupt a branch.
   */
  const attachBranchToWorkspace = async (dispatch, sessionId) => {
    if (dispatch.workspaceId !== undefined) return
    try {
      const registry = ctx.workspaceRegistry
      if (registry === undefined || registry === null || typeof registry.get !== 'function') return
      let workspace
      if (typeof dispatch.groupWorkspaceId === 'string') workspace = registry.get(dispatch.groupWorkspaceId)
      if (workspace === undefined) workspace = findAncestorWorkspace(registry, dispatch.cwd, dispatch.ownerSessionId)
      if (workspace === undefined || workspace === null || typeof workspace.attachSession !== 'function') return
      await workspace.attachSession(sessionId)
    } catch {
      // The workspace may have been deleted or moved since spawn; leave the
      // Session as cwd-only rather than turning a grouping nicety into a failure.
    }
  }

  const startBranchTask = async (dispatchId, branchName) => {
    const snapshot = readState()
    const dispatch = snapshot.dispatches[dispatchId]
    if (dispatch === undefined || !Array.isArray(dispatch.branches)) return false
    const entry = dispatch.branches.find(b => b.branch === branchName)
    if (entry === undefined || entry.state !== 'queued') return false

    // Claim the slot before any await so concurrent pumps never start it twice.
    let claimed = false
    let pendingSends = []
    mutateState((state) => {
      const live = state.dispatches[dispatchId]
      const target = live && Array.isArray(live.branches) ? live.branches.find(b => b.branch === branchName) : undefined
      if (target !== undefined && target.state === 'queued') {
        if (Array.isArray(target.pendingSends)) pendingSends = target.pendingSends.slice()
        delete target.pendingSends
        target.state = 'running'
        target.startedAt = Date.now()
        claimed = true
      }
    })
    if (!claimed) return false

    // A finished branch reopened by dispatch_send waits in the same queue with
    // its pending messages; resuming reuses the existing Session (no new one).
    if (entry.sessionId !== undefined) {
      try {
        if (pendingSends.length === 0) {
          settleBranch(dispatchId, branchName, 'failed', 'queued continuation carried no message')
          return false
        }
        // The reopened branch is idle now: fold its older history while the
        // queued continuation waits behind maintenance (prompt admission stays
        // FIFO; unavailable or failed compaction simply lets it proceed).
        void tryProactiveCompact(entry.sessionId).catch(() => {})
        // Enqueue every queued message now, in order, before awaiting any of
        // them: a new dispatch_send that arrives while the first prompt is in
        // flight then queues behind all of them instead of jumping the line.
        const queued = pendingSends.map(item => enqueueSessionPrompt(entry.sessionId, () => ctx.sessionController.prompt({
          requestId: requestId(`${dispatchId}:${branchName}:send`),
          sessionId: entry.sessionId,
          mode: item.mode === 'steer' ? 'steer' : 'queue',
          content: [{ type: 'text', text: String(item.message) }],
        }, internalSignal())))
        await Promise.all(queued)
        return true
      } catch (error) {
        settleBranch(dispatchId, branchName, 'failed', error instanceof Error ? error.message : String(error))
        return false
      }
    }

    let sessionId
    try {
      const session = await ctx.sessionController.create({
        ...(dispatch.workspaceId === undefined ? { cwd: dispatch.cwd } : { workspaceId: dispatch.workspaceId }),
        ...(dispatch.agentPreset === undefined ? {} : { agentPreset: dispatch.agentPreset }),
      })
      sessionId = session.sessionId
      await attachBranchToWorkspace(dispatch, sessionId)
      const permissionPresets = service('permissionPresets')
      const agentTeams = service('agentTeams')
      let found
      if (dispatch.teamOn === true || dispatch.targetPreset !== undefined) {
        found = await ctx.sessionController.resolveAgent(sessionId).catch(() => undefined)
      }
      let team = 'off'
      if (dispatch.teamOn === true) {
        try {
          if (found !== undefined && found.agent !== undefined && agentTeams !== undefined) {
            await agentTeams.setEnabled(found.agent, true)
            team = 'on'
          } else {
            team = 'unavailable'
          }
        } catch {
          team = 'failed'
        }
      }
      let permission = 'off'
      if (dispatch.targetPreset !== undefined) {
        try {
          const target = found !== undefined && found.agent !== undefined ? found.agent.session : undefined
          if (target === undefined || permissionPresets === undefined) {
            permission = 'unavailable'
          } else {
            permissionPresets.set(target, dispatch.targetPreset)
            permission = permissionPresets.current(target) === dispatch.targetPreset ? 'applied' : 'mismatch'
          }
        } catch {
          permission = 'failed'
        }
        if (permission !== 'applied') {
          throw new ToolArgsError([`branch ${branchName} could not be given permission "${dispatch.targetPreset}" (${permission}); it was archived instead of running with the deployment default`])
        }
      }
      const root = dispatchRoot(dispatch)
      ensureInside(root, path.join(root, branchName))
      const capabilities = capabilitiesForBranch(dispatch, entry)
      const payload = buildTaskPayload({
        dispatchId,
        branch: branchName,
        total: dispatch.branches.length,
        goal: entry.goal,
        acceptance: entry.acceptance,
        writeScopes: Array.isArray(entry.scopes) ? entry.scopes : [],
        outOfScope: Array.isArray(entry.outOfScope) ? entry.outOfScope : [],
        reportPath: entry.reportPath,
        ownerLabel: dispatch.ownerSessionId,
        createdAt: new Date(dispatch.createdAt).toISOString(),
        team,
        capabilities,
        learnSkills: skillsEnabled(),
      })
      fs.writeFileSync(path.join(root, branchName, 'task.md'), payload, 'utf8')
      await ctx.sessionController.prompt({
        requestId: requestId(`${dispatchId}:${branchName}`),
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: payload }],
      }, internalSignal())
      await ctx.sessionController.rename({
        sessionId,
        title: `[${dispatchId}/${branchName}] ${entry.title}`,
      }).catch(() => {})
      mutateState((state) => {
        const live = state.dispatches[dispatchId]
        const target = live && Array.isArray(live.branches) ? live.branches.find(b => b.branch === branchName) : undefined
        if (target !== undefined) {
          target.sessionId = sessionId
          target.team = team
          target.permission = permission
        }
      })
      return true
    } catch (error) {
      if (sessionId !== undefined) await ctx.workspaceRegistry.archiveSession(sessionId).catch(() => {})
      settleBranch(dispatchId, branchName, 'failed', error instanceof Error ? error.message : String(error))
      return false
    }
  }

  let pumpChain = Promise.resolve()
  const pump = () => {
    const run = pumpChain.then(() => doPump(), () => doPump())
    pumpChain = run.then(() => undefined, () => undefined)
    return run
  }

  const notifySettled = async () => {
    const state = readState()
    for (const dispatch of Object.values(state.dispatches)) {
      if (!Array.isArray(dispatch.branches) || dispatch.branches.length === 0) continue
      if (dispatch.status !== 'running' || dispatch.summarySent) continue
      if ((waitWatchers.get(dispatch.id) || 0) > 0) continue
      if (!dispatch.branches.every(entry => entry.state === 'settled')) continue
      if (typeof dispatch.ownerSessionId !== 'string') continue
      // Quote the same tallies as dispatch_collect: read each row with the same
      // status/verdict rules (outcome, result errors, staleness) and count via
      // countRows so the relayed summary can never contradict the later report.
      const rows = []
      for (const entry of dispatch.branches) rows.push(await readRow(dispatch, entry, internalSignal()))
      const tally = countRows(rows)
      const text = [
        `[贪心的包工头] 批次 ${dispatch.id} 已全部结算（${dispatch.branches.length} 支）：完成 ${tally.done}，部分 ${tally.partial}，阻塞 ${tally.blocked}，改向 ${tally.changed}，中止 ${tally.aborted}，无结果 ${tally.missing}，不合格 ${tally.invalid}，取消 ${tally.cancelled}，失败 ${tally.failed}。`,
        `调用 dispatch_collect({ dispatch_id: "${dispatch.id}" }) 获取缺口与写冲突的完整报告。`,
      ].join('\n')
      try {
        await ctx.sessionController.prompt({
          requestId: requestId(`${dispatch.id}:summary`),
          sessionId: dispatch.ownerSessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        }, internalSignal())
        mutateState((live) => {
          const record = live.dispatches[dispatch.id]
          if (record !== undefined) record.summarySent = true
        })
      } catch {
        const attempts = (dispatch.summaryAttempts || 0) + 1
        mutateState((live) => {
          const record = live.dispatches[dispatch.id]
          if (record !== undefined) {
            record.summaryAttempts = attempts
            if (attempts >= 3) record.summarySent = true
          }
        })
      }
    }
  }

  // Running branches whose Session cannot be read twice in a row are treated
  // as lost (conversation deleted/archived or Host lost it): settle them as
  // failed with a cause so the batch can finish, notify, and cancel dependents
  // instead of keeping a ghost "running" slot forever.
  const reconcileState = new Map()
  const RECONCILE_AGE_MS = Math.max(0, Number.isFinite(Number(cfg.reconcileAfterMs)) ? Number(cfg.reconcileAfterMs) : 3000)
  const RECONCILE_GRACE_MS = Math.max(50, RECONCILE_AGE_MS)

  async function doPump() {
    await sweepStaleApprovals()
    const reconcile = []
    const now = Date.now()
    for (const dispatch of Object.values(readState().dispatches)) {
      if (!Array.isArray(dispatch.branches)) continue
      for (const entry of dispatch.branches) {
        if (entry.state === 'running' && typeof entry.sessionId === 'string'
          && typeof entry.startedAt === 'number' && now - entry.startedAt > RECONCILE_AGE_MS) {
          reconcile.push({ dispatchId: dispatch.id, branch: entry.branch, sessionId: entry.sessionId, startedAt: entry.startedAt })
        }
      }
    }
    // Re-read before acting: the branch may have settled and been reopened (new round)
    // while an await was in flight; a stale sample must never settle/delete the new round.
    const roundStillRunning = (item) => {
      const live = readState().dispatches[item.dispatchId]
      const entry = live && Array.isArray(live.branches) ? live.branches.find(b => b.branch === item.branch) : undefined
      return entry !== undefined && entry.state === 'running' && entry.startedAt === item.startedAt && entry.sessionId === item.sessionId
    }
    // Only a pending approval that this process is actually waiting on (and that has
    // not exceeded approvalTimeoutSeconds) may block reconcile. Records left over
    // from a previous plugin load have no live waiter and are swept at pump start.
    const approvalPending = (item) => {
      const now = Date.now()
      return Object.values(readState().approvals || {}).some(a => a && typeof a === 'object' && !Array.isArray(a) && a.decision === undefined && a.sessionId === item.sessionId
        && pendingApprovals.has(a.id) && !approvalExpired(a, now))
    }
    const trackFailure = (key, item, error, kind) => {
      const seen = reconcileState.get(key)
      const next = seen !== undefined && seen.startedAt === item.startedAt && seen.kind === kind
        ? { fails: seen.fails + 1, since: seen.since, startedAt: item.startedAt, kind }
        : { fails: 1, since: Date.now(), startedAt: item.startedAt, kind }
      reconcileState.set(key, next)
      if (kind === 'missing') {
        // Only the host's explicit session/not-found means the conversation is gone:
        // two reads separated by at least the grace window, and only for the same round.
        if (next.fails >= 2 && Date.now() - next.since >= RECONCILE_GRACE_MS && roundStillRunning(item)) {
          reconcileState.delete(key)
          settleBranch(item.dispatchId, item.branch, 'failed', 'session unavailable: conversation deleted, archived or unloaded', '会话不存在/已删除')
        }
        return
      }
      // Transient read errors never mean "deleted"; after repeated failures fail closed honestly.
      if (next.fails >= 6 && Date.now() - next.since >= Math.max(RECONCILE_GRACE_MS * 4, 20000) && roundStillRunning(item)) {
        reconcileState.delete(key)
        const message = error instanceof Error ? error.message : String(error)
        settleBranch(item.dispatchId, item.branch, 'failed', `session state unreadable repeatedly: ${message}`, '状态读取失败')
      }
    }
    for (const item of reconcile) {
      const key = `${item.dispatchId}:${item.branch}`
      // A pending approval (button card not clicked yet) is a legitimate wait, even if a cold
      // state sample looks inactive; never settle it underneath the bridge.
      if (approvalPending(item)) { reconcileState.delete(key); continue }
      let st
      try {
        st = await ctx.sessionController.state({ sessionId: item.sessionId }, internalSignal())
      } catch (error) {
        trackFailure(key, item, error, isSessionMissing(error) ? 'missing' : 'read')
        continue
      }
      if (!roundStillRunning(item)) continue
      const pending = Array.isArray(st.pendingInput) && st.pendingInput.length > 0
      const queued = Array.isArray(st.queue) && st.queue.length > 0
      if (st.running === true || pending || queued) { reconcileState.delete(key); continue }
      // Not running. Resolve only from a turn/end recorded AFTER this round began: a cold
      // session without one was interrupted (host restart/unload) and must fail, never be
      // reported done; a live idle agent without a fresh turn/end simply gets another tick.
      let lastEnd
      try {
        const page = await ctx.sessionController.events({
          address: { kind: 'session', sessionId: item.sessionId },
          maxMessages: 30,
          turnWindow: { minMessages: 20, minTurns: 1 },
        }, internalSignal())
        const records = page && Array.isArray(page.records) ? page.records : []
        for (const record of records) {
          const event = record && record.event ? record.event : record
          if (event && event.type === 'turn/end' && typeof event.time === 'number' && event.time >= item.startedAt) {
            lastEnd = { reason: event.data && event.data.reason, time: event.time }
          }
        }
      } catch (error) {
        trackFailure(key, item, error, isSessionMissing(error) ? 'missing' : 'read')
        continue
      }
      reconcileState.delete(key)
      if (!roundStillRunning(item) || approvalPending(item)) continue
      if (lastEnd === undefined) {
        if (st.active === false && st.running === false) {
          settleBranch(item.dispatchId, item.branch, 'failed', 'branch turn did not finish (conversation unloaded or host restarted before turn/end)', '会话中断/已卸载')
        }
        continue
      }
      const outcome = outcomeFor(lastEnd.reason)
      let message = reasonMessage(lastEnd.reason)
      if (outcome !== 'done' && message === '') message = `turn ended: ${(lastEnd.reason && lastEnd.reason.kind) || 'unknown'}`
      settleBranch(item.dispatchId, item.branch, outcome, message || undefined)
    }
    for (let guard = 0; guard < 500; guard += 1) {
      mutateState((state) => {
        for (const dispatch of Object.values(state.dispatches)) {
          if (!Array.isArray(dispatch.branches)) continue
          for (const entry of dispatch.branches) {
            if (entry.state !== 'queued') continue
            if (!Array.isArray(entry.dependsOn) || entry.dependsOn.length === 0) continue
            const failed = entry.dependsOn.some((name) => {
              const dep = dispatch.branches.find(other => other.branch === name)
              return dep === undefined || (dep.state === 'settled' && dep.outcome !== 'done')
            })
            if (failed) {
              entry.state = 'settled'
              entry.outcome = 'cancelled'
              entry.cancelReason = 'dependency_failed'
              delete entry.pendingSends
              entry.settledAt = Date.now()
            }
          }
        }
      })
      const state = readState()
      let running = 0
      for (const dispatch of Object.values(state.dispatches)) {
        if (!Array.isArray(dispatch.branches)) continue
        for (const entry of dispatch.branches) if (entry.state === 'running') running += 1
      }
      const limit = Math.max(1, Number(cfg.maxWorkers) || 4)
      if (running >= limit) break
      let pick
      const dispatches = Object.values(state.dispatches)
        .filter(item => Array.isArray(item.branches))
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
      for (const dispatch of dispatches) {
        for (const entry of dispatch.branches) {
          if (entry.state !== 'queued') continue
          const deps = Array.isArray(entry.dependsOn) ? entry.dependsOn : []
          const ready = deps.every((name) => {
            const dep = dispatch.branches.find(other => other.branch === name)
            return dep !== undefined && dep.state === 'settled' && dep.outcome === 'done'
          })
          if (ready) { pick = { dispatchId: dispatch.id, branch: entry.branch }; break }
        }
        if (pick !== undefined) break
      }
      if (pick === undefined) break
      await startBranchTask(pick.dispatchId, pick.branch)
    }
    await notifySettled()
  }

  const outcomeFor = (reason) => {
    const kind = reason && reason.kind ? reason.kind : 'completed'
    if (kind === 'completed') return 'done'
    if (kind === 'error') return 'failed'
    if (kind === 'aborted') return 'aborted'
    if (kind === 'blocked') return 'blocked'
    if (kind === 'interrupted') return 'interrupted'
    // max-tokens / forked / unknown kinds never mean the work completed.
    return 'failed'
  }

  /** Extract a concise, user-actionable error from a turn/end reason. */
  const reasonMessage = (reason) => {
    if (!reason || typeof reason !== 'object') return ''
    if (reason.kind === 'error') {
      const error = reason.error || {}
      const parts = []
      if (error.code) parts.push(String(error.code))
      if (error.message) parts.push(String(error.message))
      return parts.join(': ') || 'turn ended with error'
    }
    if (reason.kind === 'aborted') {
      const inner = reason.reason || {}
      return `aborted${inner.kind ? `: ${inner.kind}` : ''}${inner.reason ? ` (${inner.reason})` : ''}`
    }
    if (reason.kind === 'blocked') return 'blocked'
    if (reason.kind === 'max-tokens') return 'max-tokens: output token limit reached'
    if (reason.kind === 'interrupted') return 'interrupted'
    return ''
  }

  ctx.on('agent/created', trackAgentCreated)
  ctx.on('agent/disposed', trackAgentDisposed)

  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'turn/end') return
    const sid = session && (session.id !== undefined ? session.id : (session.header && session.header.id))
    if (typeof sid !== 'string') return
    // Dispatcher sessions: once this turn has settled, fold older history when
    // its context pressure is already above the proactive ratio.
    if (readState().modes[sid] === true) scheduleDispatcherCompaction(sid)
    for (const dispatch of Object.values(readState().dispatches)) {
      if (!Array.isArray(dispatch.branches)) continue
      for (const entry of dispatch.branches) {
        if (entry.sessionId === sid && entry.state === 'running') {
          const reason = event.data && event.data.reason
          const outcome = outcomeFor(reason)
          let message = reasonMessage(reason)
          if (outcome !== 'done' && message === '') message = `turn ended: ${(reason && reason.kind) || 'unknown'}`
          settleBranch(dispatch.id, entry.branch, outcome, message || undefined)
          pump().catch(() => {})
          return
        }
      }
    }
  }, { global: true })

  ctx.effect(() => {
    const timer = setInterval(() => { pump().catch(() => {}) }, 5000)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  })

  /* ---------------------------------------------------- approval bridge */

  const pendingApprovals = new Map()
  const approvalTimeoutSeconds = () => {
    const n = Number(cfg.approvalTimeoutSeconds)
    if (!Number.isFinite(n) || n <= 0) return 900
    return Math.min(604800, Math.max(0.05, n))
  }
  const approvalTimeoutMs = () => Math.round(approvalTimeoutSeconds() * 1000)
  const formatApprovalTimeout = () => {
    const seconds = approvalTimeoutSeconds()
    if (seconds < 1) return `${Math.max(1, Math.round(seconds * 1000))} 毫秒`
    return `${Number.isInteger(seconds) ? seconds : Number(seconds.toFixed(2))} 秒`
  }
  const approvalExpired = (record, now = Date.now()) => now - (Number(record && record.createdAt) || 0) > approvalTimeoutMs()
  const runningBranchOfApproval = (record) => {
    if (!record || typeof record.sessionId !== 'string' || record.sessionId.length === 0) return undefined
    const live = readState().dispatches[record.dispatchId]
    const entry = live && Array.isArray(live.branches) ? live.branches.find(b => b.branch === record.branch) : undefined
    return entry !== undefined && entry.state === 'running' && entry.sessionId === record.sessionId ? entry : undefined
  }
  /**
   * Retire a pending approval whose waiter is gone or whose branch is no longer
   * running: record the decision so it never blocks reconcile again, resolve any
   * stale waiter, and release the branch slot. Settle BEFORE cancelling: the
   * host's cancel emits turn/end (aborted), which would otherwise race this
   * decision and settle the branch as aborted/failed. The cancel itself is
   * fire-and-forget so a slow or hung cancel can never block pump/spawn.
   */
  const abandonApproval = async (approvalId, record, decision) => {
    markApproval(approvalId, decision)
    const waiter = pendingApprovals.get(approvalId)
    if (waiter !== undefined) {
      pendingApprovals.delete(approvalId)
      waiter.done('cancelled')
    }
    const entry = runningBranchOfApproval(record)
    if (entry === undefined) return
    settleBranch(record.dispatchId, record.branch, 'cancelled', '审批请求已失效（超时/插件重载）', '审批已失效')
    try {
      if (typeof ctx.sessionController.cancel === 'function') {
        void Promise.resolve(ctx.sessionController.cancel({ sessionId: record.sessionId })).catch(() => {})
      }
    } catch {
      // Best-effort only: the slot is already free after settleBranch above.
    }
  }
  /**
   * Reconcile persisted approvals with in-memory waiters at the start of every pump:
   * - a live waiter past approvalTimeoutSeconds is finished as a normal timeout;
   * - a record with no live waiter (left over from a plugin reload) or whose branch is
   *   no longer running is abandoned, settling the branch so its maxWorkers slot frees.
   */
  const sweepStaleApprovals = async () => {
    const approvals = readState().approvals
    if (approvals === undefined) return
    if (approvals === null || typeof approvals !== 'object' || Array.isArray(approvals)) {
      // A malformed top-level approvals container is not something any waiter
      // can own: reset it so stale entries stop showing up as ghost pending cards.
      mutateState((state) => {
        if (state.approvals === null || typeof state.approvals !== 'object' || Array.isArray(state.approvals)) state.approvals = {}
      })
      return
    }
    const now = Date.now()
    for (const [approvalId, record] of Object.entries(approvals)) {
      if (record === null || record === undefined || typeof record !== 'object' || Array.isArray(record)) continue
      if (record.decision !== undefined) continue
      const expired = approvalExpired(record, now)
      const hasWaiter = pendingApprovals.has(approvalId)
      if (hasWaiter && expired) {
        finishApproval(approvalId, 'timeout', 'cancelled')
        continue
      }
      const branchLive = runningBranchOfApproval(record) !== undefined
      if (hasWaiter && branchLive) continue
      await abandonApproval(approvalId, record, expired ? 'timeout' : 'expired')
    }
  }
  /**
   * Best-effort Windows Toast when a branch asks for approval, through the same
   * `notify` tool the foreman plugin uses (desktop-kit). Never blocks or fails
   * the bridge; silently skipped when desktop-kit/notify is unavailable.
   */
  const approvalToast = (dispatch, entry, approvalId, toolName, reason) => {
    if (cfg.approvalNotify === false) return
    try {
      const tools = ctx.tools
      const notify = tools && typeof tools.get === 'function' ? tools.get('notify') : undefined
      if (notify === undefined || notify === null || typeof notify.execute !== 'function') return
      const title = `贪心包工头 · 待审批（分支 ${entry.branch}）`
      const body = `分支 ${entry.branch} 请求执行「${toolName}」${reason ? `：${String(reason).slice(0, 180)}` : '，需要比继承权限更宽的权限'}。回到发起对话，在卡片上点「允许一次」或「拒绝」（审批 ${approvalId}，批次 ${dispatch.id}）。`
      const stub = {
        callId: `dispatch-approval-notify-${approvalId}`,
        name: 'notify',
        arguments: { title, body },
        signal: new AbortController().signal,
        deferContext() {},
        concludeTurn() {},
      }
      void Promise.resolve().then(() => notify.execute({ title, body }, stub)).catch(() => {})
    } catch {
      // Notifications are best-effort: never break the approval bridge for a toast.
    }
  }
  // Dispatches currently awaited by dispatch_wait: the waiter returns the
  // state inline, so a summary prompt would be a duplicate follow-up turn.
  const waitWatchers = new Map()

  const ensureApprovals = (state) => {
    if (state.approvals === undefined || state.approvals === null || typeof state.approvals !== 'object' || Array.isArray(state.approvals)) {
      state.approvals = {}
    }
    return state.approvals
  }

  const markApproval = (approvalId, decision) => {
    mutateState((state) => {
      const approvals = ensureApprovals(state)
      const record = approvals[approvalId]
      if (record !== undefined && record.decision === undefined) {
        record.decision = decision
        record.resolvedAt = Date.now()
      }
    })
  }

  const finishApproval = (approvalId, decision, outcome) => {
    const pending = pendingApprovals.get(approvalId)
    if (pending !== undefined) {
      pendingApprovals.delete(approvalId)
      pending.done(outcome)
    }
    markApproval(approvalId, decision)
  }

  const findBranchBySession = (sessionId) => {
    for (const dispatch of Object.values(readState().dispatches)) {
      if (!Array.isArray(dispatch.branches)) continue
      for (const entry of dispatch.branches) {
        if (entry.sessionId === sessionId) return { dispatch, entry }
      }
    }
    return undefined
  }

  // Action-card kind for approval buttons: the owner session's assistant writes the
  // action-card fence; only a click on the card (Remote actionCards.act) reaches
  // this handler, so the model cannot approve on the user's behalf.
  const APPROVAL_ACTION = 'dispatch-approval'
  const approvalDetailsSchema = {
    safeParse(input) {
      if (input === null || typeof input !== 'object' || Array.isArray(input)) return { success: false }
      const id = typeof input.approvalId === 'string' ? input.approvalId.trim() : ''
      if (!/^ap-[0-9a-z]{6,32}$/.test(id)) return { success: false }
      return { success: true, data: { approvalId: id } }
    },
  }

  // Registration is deferred: actionCards is an optional service and may still be
  // registering when this plugin applies. When the host exposes `inject`, wait for
  // the service, register inside the scoped effect, and record through that same
  // instance; otherwise fall back to the synchronous service lookup.
  const registerApprovalAction = (cards, scope) => {
    if (cards === undefined || cards === null || typeof cards.register !== 'function') return
    const register = () => {
      try {
        return cards.register({
          action: APPROVAL_ACTION,
          details: approvalDetailsSchema,
          verbs: { allow: {}, reject: {} },
          openPhases: [],
          async act(agent, proposal, verb) {
        const approvalId = proposal && proposal.details ? proposal.details.approvalId : undefined
        if (typeof approvalId !== 'string') return { status: 'refused', reason: 'unavailable' }
        if (verb !== 'allow' && verb !== 'reject') return { status: 'refused', reason: 'unavailable' }
        const record = (readState().approvals || {})[approvalId]
        if (record === undefined || record === null || typeof record !== 'object' || Array.isArray(record)) {
          return { status: 'refused', reason: 'unavailable' }
        }
        if (record.ownerSessionId !== agent.id) return { status: 'refused', reason: 'not-owner' }
        let phase
        if (record.decision !== undefined) phase = record.decision
        else if (!pendingApprovals.has(approvalId)) {
          const expired = approvalExpired(record)
          const decision = expired ? 'timeout' : 'expired'
          await abandonApproval(approvalId, record, decision)
          const retired = (readState().approvals || {})[approvalId]
          phase = retired !== undefined && retired.decision !== undefined ? retired.decision : decision
        } else if (approvalExpired(record) || runningBranchOfApproval(record) === undefined) {
          // A card click after the branch ended / was deleted, or a live waiter
          // whose timeout timer has not fired yet, must never grant allowed-once.
          const decision = approvalExpired(record) ? 'timeout' : 'expired'
          await abandonApproval(approvalId, record, decision)
          const retired = (readState().approvals || {})[approvalId]
          phase = retired !== undefined && retired !== null && retired.decision !== undefined ? retired.decision : decision
        } else {
          phase = verb === 'allow' ? 'allowed-once' : 'rejected'
          finishApproval(approvalId, phase, phase)
        }
        const decision = { cardId: proposal.cardId, action: APPROVAL_ACTION, phase, data: { approvalId } }
        try {
          // ActionCards.record is synchronous in the host, but tolerate a
          // Promise-returning implementation too: a rejection must not become
          // an unhandled rejection or break the click result.
          void Promise.resolve(cards.record(agent, decision)).catch(() => {})
        } catch {
          // The card state is still reported in the result; recording only updates the chat card.
        }
        return { status: 'settled', decision }
          },
        })
      } catch {
        // Registration is best-effort: a broken actionCards service must never
        // abort plugin apply (and with it the approval bridge / tools).
        return undefined
      }
    }
    try {
      if (scope !== undefined && scope !== null && typeof scope.effect === 'function') scope.effect(register)
      else register()
    } catch {
      // Same as above for the surrounding scope effect.
    }
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['actionCards'], (scoped) => {
      const cards = scoped !== undefined && scoped !== null && scoped.actionCards !== undefined
        ? scoped.actionCards
        : (scoped !== undefined && scoped !== null && typeof scoped.get === 'function' ? scoped.get('actionCards') : undefined)
      registerApprovalAction(cards, scoped)
    })
  } else {
    registerApprovalAction(service('actionCards'), ctx)
  }

  if (cfg.approvalBridge !== false) {
    // `prepend` puts the bridge ahead of the native web answerer, which would
    // otherwise claim the request and show it only inside the branch; `global`
    // bypasses the agent-scope filter so every branch's request reaches us.
    ctx.on('approval/request', async (req, next) => {
      try {
        const sessionId = req && req.agent && typeof req.agent.id === 'string' ? req.agent.id : undefined
        if (sessionId === undefined) return next()
        const hit = findBranchBySession(sessionId)
        if (hit === undefined) return next()
        const { dispatch, entry } = hit
        if (typeof dispatch.ownerSessionId !== 'string' || dispatch.ownerSessionId === sessionId) return next()

        const approvalId = `ap-${randomUUID().replace(/-/g, '').slice(0, 10)}`
        const timeoutMs = approvalTimeoutMs()
        const reason = typeof req.reason === 'string' ? req.reason.slice(0, 500) : ''
        const toolName = String(req.toolName || 'unknown')
        const record = {
          id: approvalId,
          dispatchId: dispatch.id,
          branch: entry.branch,
          sessionId,
          ownerSessionId: dispatch.ownerSessionId,
          toolName,
          callId: req.callId === undefined ? undefined : String(req.callId),
          reason,
          createdAt: Date.now(),
        }
        mutateState((state) => {
          const approvals = ensureApprovals(state)
          approvals[approvalId] = record
          const ids = Object.keys(approvals)
          if (ids.length > 100) {
            const resolved = ids.filter(id => approvals[id].decision !== undefined)
              .sort((a, b) => (approvals[a].createdAt || 0) - (approvals[b].createdAt || 0))
            for (const id of resolved.slice(0, ids.length - 100)) delete approvals[id]
          }
        })

        const outcome = new Promise((resolve) => {
          let timer
          let onAbort
          const done = (value) => {
            if (timer !== undefined) clearTimeout(timer)
            if (onAbort !== undefined && req.signal !== undefined) req.signal.removeEventListener('abort', onAbort)
            resolve(value)
          }
          pendingApprovals.set(approvalId, { done })
          if (req.signal !== undefined) {
            onAbort = () => finishApproval(approvalId, 'cancelled', 'cancelled')
            if (req.signal.aborted) { finishApproval(approvalId, 'cancelled', 'cancelled'); return }
            req.signal.addEventListener('abort', onAbort, { once: true })
          }
          timer = setTimeout(() => finishApproval(approvalId, 'timeout', 'cancelled'), timeoutMs)
          if (typeof timer.unref === 'function') timer.unref()
        })
        approvalToast(dispatch, entry, approvalId, toolName, reason)

        const text = [
          `[贪心的包工头 · 审批请求] 分支 ${entry.branch}（批次 ${dispatch.id}）请求执行「${toolName}」${reason ? `：${reason}` : ''}。`,
          '它继承的权限不够，需要你批准这一次调用（仅这一次）。请在回复末尾原样附上下面这个 action-card 代码块，让用户亲自点击「允许一次」或「拒绝」按钮；不要替用户做决定，也不要绕过卡片做别的操作（只有用户点击按钮才会生效）：',
          '```action-card',
          '{',
          `  "action": "${APPROVAL_ACTION}",`,
          `  "title": ${JSON.stringify(`分支 ${entry.branch} 请求审批：${toolName}`.slice(0, 80))},`,
          `  "brief": ${JSON.stringify(`批次 ${dispatch.id}${reason ? `：${reason}` : ''}`.slice(0, 200))},`,
          `  "details": { "approvalId": "${approvalId}" }`,
          '}',
          '```',
          `不处理将在 ${formatApprovalTimeout()}后按取消处理（fail closed）。`,
        ].join('\n')
        try {
          await ctx.sessionController.prompt({
            requestId: requestId(`${dispatch.id}:approval:${approvalId}`),
            sessionId: dispatch.ownerSessionId,
            mode: 'queue',
            content: [{ type: 'text', text }],
          }, internalSignal())
        } catch {
          const pending = pendingApprovals.get(approvalId)
          if (pending !== undefined) { pendingApprovals.delete(approvalId); pending.done('cancelled') }
          mutateState((state) => {
            const approvals = ensureApprovals(state)
            delete approvals[approvalId]
          })
          return next()
        }
        return outcome
      } catch {
        return next()
      }
    }, { global: true, prepend: true })
  }

  /* --------------------------------------------- sandbox denial nudge */

  // DSH never asks for approval just because a command hit the sandbox: the
  // tool has to be retried with explicit escalation arguments. When a branch's
  // escalation-capable tool is denied, hand the branch the exact next step
  // (including the denial text) so the button card appears without the user
  // having to dictate parameters. Only running dispatched branches are nudged;
  // an attempt that already carries sandbox_permissions is never nudged again,
  // and non-branch calls pass straight through.
  const ESCALATABLE_TOOLS = new Set(['ops_bash', 'bash', 'pwsh', 'write', 'edit', 'apply_patch'])
  const SANDBOX_DENIAL = /is denied\.?|access is denied|permission denied|\bEACCES\b|\bEPERM\b|read-?only file system|operation not permitted|\[sandbox:/i
  const resultText = (result) => {
    if (result === null || result === undefined) return ''
    const blocks = Array.isArray(result.content) ? result.content : []
    let text = blocks
      .filter(block => block && block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
    if (text === '' && result.error !== undefined) {
      if (typeof result.error === 'string') text = result.error
      else if (result.error && typeof result.error.message === 'string') text = result.error.message
    }
    return text
  }

  if (cfg.approvalBridge !== false) {
    ctx.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      try {
        if (decision !== undefined && decision.kind === 'block') return decision
        if (!exec || !exec.agent || typeof exec.agent.id !== 'string') return decision
        if (!ESCALATABLE_TOOLS.has(exec.name)) return decision
        const args = exec.arguments
        if (args && typeof args === 'object' && args.sandbox_permissions !== undefined) return decision
        const hit = findBranchBySession(exec.agent.id)
        if (hit === undefined || hit.entry.state !== 'running') return decision
        const original = resultText(result)
        if (original === '' || !SANDBOX_DENIAL.test(original)) return decision
        const trimmed = original.length > 2500 ? `${original.slice(0, 2500)}\n…（输出已截断）` : original
        const hint = [
          '若它确实是你完成当前目标所必需的：请用同一个工具重试一次申请提权——在原参数基础上加 `sandbox_permissions: "danger-full-access"`（当前是只读时用 "workspace-write"）和 `justification: "<一句话原因>"`。这次重试会向用户发起审批：用户会在发起对话的按钮卡片上点「允许一次」或「拒绝」；等待期间不要重试或改跑别的命令。',
          '用户拒绝、超时或没有审批通道时，结果会明确告诉你未获授权：不得用别的 shell、别的路径或其它方式绕过拒绝，按 result.json 契约以 status=blocked 收尾。',
          '如果这个操作并非完成目标所必需（例如只是探测），不要申请提权，直接继续不越权的做法或按 blocked 收尾。',
        ].join('\n')
        return {
          kind: 'block',
          feedback: [{ type: 'text', text: `【贪心的包工头 · 权限不足】这个操作被沙箱拒绝了（原始结果见下）。\n\n${trimmed}\n\n【权限不足时的下一步】\n${hint}` }],
        }
      } catch {
        return decision
      }
    }, { global: true, prepend: true })
  }

  // Lightweight-coordinator guard: when a dispatcher owns running/queued
  // branches, deny heavy execution/read tools in the dispatcher session with
  // an actionable reason. Branches/subagents and dispatch_* are unaffected;
  // `/dispatch off` is the explicit escape hatch. Hosts without tools.guard
  // simply rely on the POLICY guidance.
  if (cfg.leadGuard === 'block' && ctx.tools !== undefined && ctx.tools !== null && typeof ctx.tools.guard === 'function') {
    ctx.effect(() => ctx.tools.guard((exec) => leadGuardDenial(exec, readState(), { leadGuard: cfg.leadGuard })))
  }

  ctx.systemPrompt.section({
    name: 'dispatch:policy',
    retirement: '多对话分发已关闭，先前的派发约定不再适用。',
    order: 190,
    text: (assembled) => {
      const agent = assembled && assembled.agent !== undefined
        ? assembled.agent
        : (assembled && assembled.session !== undefined ? ctx.agents.get(assembled.session.id) : undefined)
      return isOn(agent) ? POLICY + (cfg.approvalBridge !== false ? POLICY_APPROVAL : '') : ''
    },
  })

  /* ---------------------------------------------------------------- tools */

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'dispatch_mode',
    host: 'independent',
    description: 'Turn multi-conversation dispatch on or off for this conversation. Works while the mode is off, so it is the fallback when the /dispatch command is unavailable in the client. Turning it on injects the dispatch guidance; turning it off refuses later dispatch calls but does not stop branches already running.',
    parameters: {
      enabled: { type: 'boolean', required: true, description: 'true turns dispatch on for this conversation, false turns it off.' },
    },
    output: jsonOutput({
      type: 'object',
      additionalProperties: false,
      properties: { enabled: { type: 'boolean', required: true } },
    }),
    async execute(args, exec) {
      const caller = requireAgent(exec)
      const enabled = args.enabled === true
      mutateState((state) => {
        state.modes[caller.id] = enabled
      })
      return { enabled }
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'dispatch_spawn',
    host: 'independent',
    description: 'Queue independent top-level conversations (not subagents) that each execute one self-contained task. At most maxWorkers run at once (default 4); the rest wait in a FIFO queue and start automatically. Tasks may declare depends_on (0-based indices of earlier tasks) and wait for those to complete. When every branch has settled, ONE summary notification is sent back to this conversation. Use only when work splits into non-overlapping write scopes, never for a single-file edit.',
    parameters: {
      tasks: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            title: { type: 'string', description: 'Short sidebar title; defaults to the first line of the goal.' },
            goal: { type: 'string', required: true, description: 'One-sentence objective that stands alone: the branch sees no other context.' },
            acceptance: { type: 'string', description: 'How the branch should prove it is done.' },
            write_scopes: { type: 'array', items: { type: 'string' }, description: 'File or directory prefixes this branch may modify. Scopes of different branches must not overlap.' },
            out_of_scope: { type: 'array', items: { type: 'string' }, description: 'Paths or work other branches own; this branch must not touch them.' },
            depends_on: { type: 'array', items: { type: 'integer' }, description: 'Optional 0-based indices of earlier tasks in this batch that must complete before this one starts. Only earlier tasks may be referenced; if a dependency fails, is aborted or gets cancelled, this task is cancelled too.' },
          },
        },
      },
      agent_preset: { type: 'string', description: 'Agent preset for every created Session; omit to use the deployment default.' },
      cwd: { type: 'string', description: 'Directory for the branches; defaults to this session directory and must stay inside it.' },
      team: { type: 'string', enum: ['off', 'inherit', 'on'], description: 'Agent Teams inside each branch: off (default) keeps branches single-conversation, inherit copies this conversation\'s Team selection, on always enables it so a branch may spawn its own subagents.' },
      permission: { type: 'string', description: 'Permission preset for the branches: inherit (default) copies this conversation\'s preset, off leaves the deployment default, or name a preset such as danger-full-access or workspace-write. A wider preset than your own is refused.' },
    },
    output: jsonOutput({
      type: 'object',
      additionalProperties: false,
      properties: {
        dispatch_id: { type: 'string', required: true },
        root: { type: 'string', required: true },
        branches: { type: 'array', required: true, items: SPAWN_BRANCH_SCHEMA },
      },
    }),
    async execute(args, exec) {
      const caller = requireOn(exec)
      if (isBranch(caller.id)) {
        throw new ToolArgsError(['this session is itself a dispatched branch; branches may not dispatch further (depth is limited to 1)'])
      }
      const tasks = Array.isArray(args.tasks) ? args.tasks : []
      if (tasks.length === 0) throw new ToolArgsError(['tasks must contain at least one task'])
      if (tasks.length > cfg.maxBranches) {
        throw new ToolArgsError([`too many branches: ${tasks.length} > maxBranches ${cfg.maxBranches}; send several batches and collect each`])
      }

      // Validate the whole request before creating anything.
      const specs = tasks.map((task, index) => {
        const label = `tasks[${index}]`
        if (!task || typeof task !== 'object') throw new ToolArgsError([`${label} must be an object`])
        if (typeof task.goal !== 'string' || task.goal.trim().length === 0) {
          throw new ToolArgsError([`${label}.goal must be a non-empty string describing one self-contained objective`])
        }
        if (task.goal.length > MAX_GOAL) throw new ToolArgsError([`${label}.goal is longer than ${MAX_GOAL} characters`])
        const rawScopes = Array.isArray(task.write_scopes) ? task.write_scopes : []
        const scopes = rawScopes.map((raw) => {
          const text = String(raw).trim().replace(/\\/g, '/')
          if (text.split('/').includes('..')) {
            throw new ToolArgsError([`${label}.write_scopes may not contain "..": "${text}"`])
          }
          // Normalize first: `.//package.json` must not slip past the absolute check.
          const normalized = path.posix.normalize(text)
          if (/^([a-z]:|\/)/i.test(normalized)) {
            throw new ToolArgsError([`${label}.write_scopes must stay workspace-relative, not absolute: "${text}"`])
          }
          if (normalized.length === 0 || normalized === '.') {
            throw new ToolArgsError([`${label}.write_scopes must name explicit paths, not the whole workspace`])
          }
          return normalized.replace(/\/+$/, '').toLowerCase()
        })
        const outOfScope = Array.isArray(task.out_of_scope) ? task.out_of_scope : []
        const rawDepends = task.depends_on === undefined ? [] : task.depends_on
        if (!Array.isArray(rawDepends)) {
          throw new ToolArgsError([`${label}.depends_on must be an array of earlier task indices`])
        }
        const depIndexes = rawDepends.map((value, position) => {
          if (!Number.isInteger(value) || value < 0 || value >= index) {
            throw new ToolArgsError([`${label}.depends_on[${position}] must be an integer index of an earlier task (0..${index - 1})`])
          }
          return value
        })
        if (new Set(depIndexes).size !== depIndexes.length) {
          throw new ToolArgsError([`${label}.depends_on contains duplicate indices`])
        }
        if (task.write_scopes !== undefined && !Array.isArray(task.write_scopes)) {
          throw new ToolArgsError([`${label}.write_scopes must be an array of strings`])
        }
        // Shared single points belong to the dispatching conversation; a branch that
        // rewrites the manifest or the loader patch makes every other branch unmergeable.
        const reserved = cfg.reservedPaths.map(scopeKey)
        for (const scope of scopes) {
          if (scope.length === 0 || scope === '.' || scope === '/') {
            throw new ToolArgsError([`${label}.write_scopes must name explicit paths, not the whole workspace`])
          }
          const hit = reserved.find(path => scope === path || path.startsWith(`${scope}/`))
          if (hit !== undefined) {
            throw new ToolArgsError([`${label}.write_scopes overlaps reserved path "${hit}"; those stay with the dispatching conversation — give each branch its own module files instead`])
          }
        }
        return {
          index,
          title: typeof task.title === 'string' && task.title.trim().length > 0
            ? line(task.title, MAX_TITLE)
            : line(task.goal, 40),
          goal: task.goal,
          acceptance: task.acceptance,
          scopes,
          outOfScope,
          dependsOn: depIndexes.map(dep => branchName(dep + 1)),
        }
      })
      for (let left = 0; left < specs.length; left += 1) {
        for (let right = left + 1; right < specs.length; right += 1) {
          const clash = scopesOverlap(specs[left].scopes, specs[right].scopes)
          if (clash !== undefined) {
            throw new ToolArgsError([`tasks[${left}] and tasks[${right}] have overlapping write scopes (${clash}); split the work so each branch owns disjoint paths`])
          }
        }
      }

      const callerCwd = path.resolve(cwdOf(caller))
      const callerReal = realPathOf(callerCwd)
      let cwd = callerCwd
      if (args.cwd !== undefined && String(args.cwd).trim().length > 0) {
        const requested = String(args.cwd).trim()
        if (!path.isAbsolute(requested)) throw new ToolArgsError(['cwd must be an absolute directory'])
        const resolved = realPathOf(path.resolve(requested))
        if (!inside(callerReal, resolved)) {
          throw new ToolArgsError(['cwd must stay inside this session directory; dispatch from a session opened in that directory instead'])
        }
        cwd = resolved
      }
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
        throw new ToolArgsError([`cwd is not an existing directory: ${cwd}`])
      }

      // `session.create` accepts either workspaceId or cwd, never both. Prefer the
      // workspace so the new conversation lands in the sidebar; only a cwd exactly
      // at the workspace root qualifies for workspaceId creation. A cwd in a
      // subdirectory of a workspace is created by cwd (to keep that working
      // directory) and the Session is attached to the containing workspace after
      // creation; otherwise it lands in the sidebar's "未分组" section.
      let workspaceId
      try {
        const workspace = await ctx.workspaceRegistry.resolveByPath(cwd)
        // `resolveByPath` already compares realpaths, so a hit means this exact directory.
        if (workspace !== undefined) workspaceId = workspace.id
      } catch {
        // Without a resolvable workspace the Session is created by cwd alone.
      }
      let groupWorkspaceId
      if (workspaceId === undefined) {
        const ancestor = findAncestorWorkspace(ctx.workspaceRegistry, cwd, caller.id)
        if (ancestor !== undefined) groupWorkspaceId = ancestor.id
      }

      const dispatchId = newDispatchId()
      const createdAt = Date.now()
      const root = path.join(cwd, '.dsh-dispatch', dispatchId)

      // Permissions: the caller's own preset is the ceiling. Inheriting never widens
      // access, naming a wider preset is refused, and `off` is refused when the
      // deployment default is wider than the caller.
      const sandboxPolicy = typeof ctx.get === 'function' ? ctx.get('sandboxPolicy') : undefined
      const permissionPresets = service('permissionPresets')
      const agentTeams = service('agentTeams')
      const callerPreset = permissionPresets === undefined
        ? undefined
        : permissionPresets.current(caller.session)
      const inheritable = callerPreset !== undefined && callerPreset !== 'custom' && callerPreset !== 'auto'
        ? callerPreset
        : undefined
      const callerMode = (() => {
        try {
          return sandboxPolicy === undefined ? undefined : sandboxPolicy.resolve({ session: caller.session }).mode
        } catch {
          return undefined
        }
      })()
      const inheritRequested = args.permission === undefined || args.permission === 'inherit'
      let targetPreset
      try {
        if (inheritRequested) {
          if (inheritable === undefined) {
            throw new ToolArgsError(['this conversation has no named permission preset (custom or auto), so dispatch cannot reproduce it; switch to a named preset first, or pass permission: "off" to accept the deployment default'])
          }
          targetPreset = inheritable
        } else if (args.permission === 'off') {
          targetPreset = undefined
          const deploymentMode = sandboxPolicy === undefined ? undefined : sandboxPolicy.defaultMode
          if (callerMode !== undefined && deploymentMode !== undefined
            && (SANDBOX_RANK[deploymentMode] || 0) > (SANDBOX_RANK[callerMode] || 0)) {
            throw new ToolArgsError([`permission "off" would give branches the deployment default (${deploymentMode}), which is wider than this conversation (${callerMode}); name a preset you can narrow to instead`])
          }
        } else {
          targetPreset = args.permission
        }
        if (targetPreset !== undefined && permissionPresets !== undefined) {
          if (inheritable === undefined) {
            throw new ToolArgsError([`permission "${targetPreset}" cannot be verified against this conversation's preset; dispatch may only narrow, so omit permission or switch yourself to a named preset first`])
          }
          const wanted = permissionPresets.resolve(targetPreset)
          const own = permissionPresets.resolve(inheritable)
          if ((SANDBOX_RANK[wanted.sandbox] || 0) > (SANDBOX_RANK[own.sandbox] || 0)) {
            throw new ToolArgsError([`permission "${targetPreset}" is wider than this conversation's "${inheritable}"; dispatch may narrow permissions but never widen them`])
          }
          if ((APPROVAL_RANK[wanted.approval] || 0) > (APPROVAL_RANK[own.approval] || 0)) {
            throw new ToolArgsError([`permission "${targetPreset}" asks for "${wanted.approval}" approval while this conversation runs "${own.approval}"; dispatch may not loosen approval`])
          }
        }
      } catch (error) {
        if (error instanceof ToolArgsError) throw error
        throw new ToolArgsError([`unknown permission preset "${String(args.permission)}"`])
      }
      // Team decision is taken from this conversation at spawn time.
      const teamOn = args.team === 'on'
        ? true
        : args.team === 'off' || args.team === undefined
          ? false
          : (() => {
            const agentTeams = service('agentTeams')
            return agentTeams !== undefined && agentTeams.isEnabled(caller) === true
          })()

      // Record the whole batch as queued before starting anything: a crash mid-start
      // leaves a visible, resumable batch instead of invisible half-created branches.
      // Create the batch directory first: if mkdir fails, throw without writing a
      // running/queued batch that archive could never prune.
      fs.mkdirSync(root, { recursive: true })
      mutateState((state) => {
        state.dispatches[dispatchId] = {
          id: dispatchId,
          createdAt,
          ownerSessionId: caller.id,
          cwd,
          root,
          workspaceId,
          groupWorkspaceId,
          agentPreset: args.agent_preset,
          teamOn,
          targetPreset,
          status: 'running',
          summarySent: false,
          branches: specs.map((spec) => {
            const branch = branchName(spec.index + 1)
            return {
              branch,
              title: spec.title,
              goal: spec.goal,
              acceptance: spec.acceptance,
              scopes: spec.scopes,
              outOfScope: spec.outOfScope,
              dependsOn: spec.dependsOn,
              reportPath: path.join(root, branch, 'result.json'),
              state: 'queued',
              outcome: '',
              team: '',
              permission: '',
            }
          }),
        }
      })

      // Start runnable branches up to maxWorkers; the rest wait in the queue.
      await pump()

      const record = readState().dispatches[dispatchId]
      return {
        dispatch_id: dispatchId,
        root,
        branches: record.branches.map((entry) => ({
          branch: entry.branch || '',
          session_id: entry.sessionId || '',
          title: entry.title || '',
          result_path: entry.reportPath || '',
          team: entry.team || '',
          permission: entry.permission || '',
          state: entry.state === 'settled'
            ? (entry.outcome === 'failed' ? 'failed' : entry.outcome === 'cancelled' ? 'cancelled' : 'settled')
            : (entry.state || 'queued'),
          depends_on: Array.isArray(entry.dependsOn) ? entry.dependsOn.map(String) : [],
        })),
      }
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'dispatch_status',
    host: 'independent',
    description: 'Read the progress board of this session\'s dispatched branches: status, turn/step, last tool, changed-file count, idle time, whether a message from outside this plugin arrived (✋ intervened) and whether result.json predates the latest input (⚠ stale). It also reports the failure cause for failed branches and token usage summed from the recent event window. It reads passive state and recent events only; it never wakes or prompts a branch.',
    parameters: {
      dispatch_id: { type: 'string', description: 'Dispatch of this session to inspect; defaults to the most recent one.' },
      branch: { type: 'string', description: 'Limit the board to one branch, such as b2.' },
    },
    output: jsonOutput({
      type: 'object',
      additionalProperties: false,
      properties: {
        dispatch_id: { type: 'string', required: true },
        board: { type: 'string', required: true },
        branches: { type: 'array', required: true, items: STATUS_BRANCH_SCHEMA },
        tokens: { type: 'object', required: true, additionalProperties: true, properties: {} },
        agents: { type: 'object', required: true, additionalProperties: true, properties: {} },
        window: { type: 'object', required: true, additionalProperties: true, properties: {} },
      },
    }),
    async execute(args, exec) {
      const caller = requireAgent(exec)
      // Reading the board also nudges the supervisor to reconcile branches
      // whose sessions vanished, so a ghost "running" row gets cleaned up.
      pump().catch(() => {})
      const dispatch = loadDispatch(args.dispatch_id, caller)
      const entries = args.branch === undefined
        ? dispatch.branches
        : [resolveBranch(dispatch, args.branch)]
      const rows = []
      for (const entry of entries) rows.push(await readRow(dispatch, entry, exec.signal))
      const tokens = rows.reduce((sum, row) => {
        const t = outputTokens(row.tokens)
        if (!t) return sum
        return {
          input: sum.input + t.input,
          cacheRead: sum.cacheRead + t.cacheRead,
          cacheWrite: sum.cacheWrite + t.cacheWrite,
          output: sum.output + t.output,
          total: sum.total + t.total,
          steps: sum.steps + t.steps,
        }
      }, { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, steps: 0 })
      const agentsSummary = subagentSummary()
      return {
        dispatch_id: dispatch.id || '',
        board: buildBoard(rows, agentsSummary),
        tokens: outputTokens(tokens),
        agents: { active: agentsSummary.active, seen: agentsSummary.seen, by_branch: agentsSummary.by_branch },
        window: { messages: cfg.eventWindowMessages, truncated: rows.some(row => row.windowTruncated === true) },
        branches: rows.map(row => ({
          branch: row.branch || '',
          status: row.status || '',
          turn: finiteNumber(row.turn),
          step: finiteNumber(row.step),
          last: String(row.lastTool || row.lastAssistant || ''),
          files: finiteNumber(row.files),
          session_id: row.sessionId || '',
          intervened: row.intervened === true,
          stale: row.stale === true,
          depends_on: Array.isArray(row.dependsOn) ? row.dependsOn.map(String) : [],
          outcome: row.outcome || '',
          error: row.error || '',
          error_kind: row.errorKind || '',
          subagents_active: finiteNumber(row.subagentsActive),
          subagents_seen: finiteNumber(row.subagentsSeen),
          window_truncated: row.windowTruncated === true,
          ...(row.tokens ? { tokens: outputTokens(row.tokens) } : {}),
        })),
      }
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'dispatch_wait',
    host: 'independent',
    description: 'Block this turn until every branch of one of this session\'s dispatches has settled, or until timeout_seconds elapse (default 30, max 300). Use it instead of polling dispatch_status when you genuinely need the batch result before continuing; after it returns settled=true call dispatch_collect. It does not cancel or wake branches; a branch stuck in hung/lost state simply runs out the timeout and returns timed_out=true with the current board.',
    parameters: {
      dispatch_id: { type: 'string', description: 'Dispatch of this session; defaults to the most recent one.' },
      timeout_seconds: { type: 'number', description: 'Maximum seconds to wait (0.05–300); defaults to 30.' },
    },
    output: jsonOutput({
      type: 'object',
      additionalProperties: false,
      properties: {
        dispatch_id: { type: 'string', required: true },
        settled: { type: 'boolean', required: true },
        timed_out: { type: 'boolean', required: true },
        summary: { type: 'string', required: true },
        board: { type: 'string', required: true },
        branches: { type: 'array', required: true, items: STATUS_BRANCH_SCHEMA },
        agents: { type: 'object', required: true, additionalProperties: true, properties: {} },
        window: { type: 'object', required: true, additionalProperties: true, properties: {} },
      },
    }),
    async execute(args, exec) {
      const caller = requireOn(exec)
      const requested = Number(args.timeout_seconds)
      const timeoutSeconds = Number.isFinite(requested) ? Math.min(300, Math.max(0.05, requested)) : 30
      const deadline = Date.now() + timeoutSeconds * 1000
      const isSettled = (entries) => entries.length > 0
        && entries.every(entry => entry.state === 'settled' || entry.state === undefined)
      let dispatch = loadDispatch(args.dispatch_id, caller)
      const waitKey = dispatch.id
      waitWatchers.set(waitKey, (waitWatchers.get(waitKey) || 0) + 1)
      try {
        while (!isSettled(dispatch.branches)) {
          const remaining = deadline - Date.now()
          if (remaining <= 0) break
          await sleepAbortable(Math.min(400, remaining), exec.signal)
          if (exec.signal !== undefined && exec.signal.aborted) {
            throw new ToolArgsError(['dispatch_wait was aborted before the batch settled'])
          }
          dispatch = loadDispatch(waitKey, caller)
        }
        if (isSettled(dispatch.branches)) {
          // The waiter carries the result back inline; suppress the summary
          // prompt so it does not queue a duplicate follow-up turn.
          mutateState((state) => {
            const record = state.dispatches[waitKey]
            if (record !== undefined && Array.isArray(record.branches)
              && record.branches.every(entry => entry.state === 'settled' || entry.state === undefined)) {
              record.summarySent = true
            }
          })
        }
      } finally {
        const left = (waitWatchers.get(waitKey) || 1) - 1
        if (left <= 0) waitWatchers.delete(waitKey)
        else waitWatchers.set(waitKey, left)
      }
      const settled = isSettled(dispatch.branches)
      const rows = []
      for (const entry of dispatch.branches) rows.push(await readRow(dispatch, entry, exec.signal))
      const agentsSummary = subagentSummary()
      return {
        dispatch_id: dispatch.id || '',
        settled,
        timed_out: !settled,
        summary: `${rows.length} 支：${rows.map(row => `${row.branch} ${row.status}${row.outcome ? `/${row.outcome}` : ''}`).join('，')}`,
        board: buildBoard(rows, agentsSummary),
        agents: { active: agentsSummary.active, seen: agentsSummary.seen, by_branch: agentsSummary.by_branch },
        window: { messages: cfg.eventWindowMessages, truncated: rows.some(row => row.windowTruncated === true) },
        branches: rows.map(row => ({
          branch: row.branch || '',
          status: row.status || '',
          turn: finiteNumber(row.turn),
          step: finiteNumber(row.step),
          last: String(row.lastTool || row.lastAssistant || ''),
          files: finiteNumber(row.files),
          session_id: row.sessionId || '',
          error: row.error || '',
          error_kind: row.errorKind || '',
          outcome: row.outcome || '',
          subagents_active: finiteNumber(row.subagentsActive),
          subagents_seen: finiteNumber(row.subagentsSeen),
          window_truncated: row.windowTruncated === true,
          ...(row.tokens ? { tokens: outputTokens(row.tokens) } : {}),
        })),
      }
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'dispatch_send',
    host: 'independent',
    description: 'Deliver a message into one of this session\'s dispatched branches: queue waits for the current turn to end, steer interrupts it. Sending to a finished branch REOPENS the batch: that branch re-enters the queue and counts against maxWorkers (waits for a slot when full), the batch is marked running again and its summary is reset, so one fresh batch summary is sent after the new round settles. Messages sent while waiting for a slot are delivered in order.',
    parameters: {
      dispatch_id: { type: 'string', description: 'Dispatch of this session; defaults to the most recent one.' },
      branch: { type: 'string', required: true, description: 'Branch id such as b2, or the session id.' },
      message: { type: 'string', required: true, description: 'What to tell that branch.' },
      mode: { type: 'string', enum: ['queue', 'steer'], description: 'Delivery placement; defaults to queue.' },
    },
    output: jsonOutput({
      type: 'object',
      additionalProperties: false,
      properties: {
        accepted: { type: 'boolean', required: true },
        session_id: { type: 'string', required: true },
        mode: { type: 'string', required: true },
        queued: { type: 'boolean', required: true, description: 'true when the reopened branch is waiting for a maxWorkers slot; the message is delivered when it starts.' },
      },
    }),
    async execute(args, exec) {
      const caller = requireOn(exec)
      if (typeof args.message !== 'string' || args.message.trim().length === 0) {
        throw new ToolArgsError(['message must contain non-whitespace text'])
      }
      const dispatch = loadDispatch(args.dispatch_id, caller)
      const entry = resolveBranch(dispatch, args.branch)
      if (!entry.sessionId) {
        throw new ToolArgsError([`branch ${entry.branch} has not started yet (${entry.outcome === 'cancelled' ? 'cancelled' : 'queued'}); cannot deliver a message to it`])
      }
      const mode = args.mode === 'steer' ? 'steer' : 'queue'
      if (entry.state === 'running') {
        // Already active: deliver directly; the batch stays (or becomes) open and
        // its summary is refreshed after this branch settles again.
        const prior = (() => {
          const record = readState().dispatches[dispatch.id]
          const target = record && Array.isArray(record.branches) ? record.branches.find(b => b.branch === entry.branch) : undefined
          return {
            status: record === undefined ? undefined : record.status,
            summarySent: record === undefined ? undefined : record.summarySent,
            summaryAttempts: record === undefined ? undefined : record.summaryAttempts,
            startedAt: target === undefined ? undefined : target.startedAt,
          }
        })()
        mutateState((state) => {
          const record = state.dispatches[dispatch.id]
          if (record === undefined) return
          record.status = 'running'
          record.summarySent = false
          record.summaryAttempts = 0
          const target = Array.isArray(record.branches) ? record.branches.find(b => b.branch === entry.branch) : undefined
          if (target !== undefined) target.startedAt = Date.now()
        })
        try {
          await enqueueSessionPrompt(entry.sessionId, () => ctx.sessionController.prompt({
            requestId: requestId(`${dispatch.id}:${entry.branch}:send`),
            sessionId: entry.sessionId,
            mode,
            content: [{ type: 'text', text: args.message }],
          }, exec.signal))
        } catch (error) {
          // Delivery failed: put the batch/branch metadata back exactly as it was
          // instead of leaving a half-refreshed running round behind.
          mutateState((state) => {
            const record = state.dispatches[dispatch.id]
            if (record === undefined) return
            if (prior.status !== undefined) record.status = prior.status
            if (prior.summarySent !== undefined) record.summarySent = prior.summarySent
            if (prior.summaryAttempts === undefined) delete record.summaryAttempts
            else record.summaryAttempts = prior.summaryAttempts
            const target = Array.isArray(record.branches) ? record.branches.find(b => b.branch === entry.branch) : undefined
            if (target !== undefined && prior.startedAt !== undefined) target.startedAt = prior.startedAt
          })
          throw error
        }
        return { accepted: true, session_id: entry.sessionId, mode, queued: false }
      }

      // Finished branch (settled), or a reopened continuation already waiting
      // for a slot: reopen the batch and enqueue this message for pump.
      const now = Date.now()
      mutateState((state) => {
        const record = state.dispatches[dispatch.id]
        if (record === undefined) return
        record.status = 'running'
        record.summarySent = false
        record.summaryAttempts = 0
        const target = Array.isArray(record.branches) ? record.branches.find(b => b.branch === entry.branch) : undefined
        if (target === undefined) return
        const sends = Array.isArray(target.pendingSends) ? target.pendingSends : []
        sends.push({ message: args.message, mode })
        target.pendingSends = sends
        if (target.state === 'settled' || target.state === undefined) {
          target.state = 'queued'
          target.outcome = ''
          target.cancelReason = ''
          delete target.error
          delete target.errorKind
          target.requeuedAt = now
        }
      })
      await pump()
      const after = readState().dispatches[dispatch.id]
      const current = after && Array.isArray(after.branches) ? after.branches.find(b => b.branch === entry.branch) : undefined
      const waiting = current !== undefined && current.state === 'queued'
      return { accepted: true, session_id: entry.sessionId, mode, queued: waiting }
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'dispatch_cancel',
    host: 'independent',
    description: 'Stop the current turn of one dispatched branch. Queued messages stay in its inbox; accepted means the request was dispatched, not that a turn was running. A branch reopened by dispatch_send that is still waiting for a maxWorkers slot is removed from the queue and marked cancelled_by_user.',
    parameters: {
      dispatch_id: { type: 'string', description: 'Dispatch of this session; defaults to the most recent one.' },
      branch: { type: 'string', required: true, description: 'Branch id such as b2, or the session id.' },
    },
    output: jsonOutput({
      type: 'object',
      additionalProperties: false,
      properties: {
        accepted: { type: 'boolean', required: true },
        session_id: { type: 'string', required: true },
      },
    }),
    async execute(args, exec) {
      const caller = requireOn(exec)
      const dispatch = loadDispatch(args.dispatch_id, caller)
      const entry = resolveBranch(dispatch, args.branch)
      if (entry.state !== 'running' && entry.state !== 'queued') {
        // Finished / legacy branch: there is nothing to cancel and the batch must stay as recorded.
        return { accepted: false, session_id: entry.sessionId || '' }
      }
      if (!entry.sessionId || entry.state === 'queued') {
        // A queued branch is cancelled before it ever starts, or a reopened
        // continuation is dropped before it gets a slot and delivers its messages.
        mutateState((state) => {
          const live = state.dispatches[dispatch.id]
          const target = live && Array.isArray(live.branches) ? live.branches.find(b => b.branch === entry.branch) : undefined
          if (target !== undefined && target.state === 'queued') {
            delete target.pendingSends
            target.state = 'settled'
            target.outcome = 'cancelled'
            target.cancelReason = 'cancelled_by_user'
            target.settledAt = Date.now()
            cancelDependents(state, dispatch.id, 'dependency_cancelled')
          }
        })
        await pump()
        return { accepted: true, session_id: entry.sessionId || '' }
      }
      let accepted = false
      const prior = (() => {
        const record = readState().dispatches[dispatch.id]
        return record === undefined ? undefined : {
          status: record.status,
          summarySent: record.summarySent,
          summaryAttempts: record.summaryAttempts,
        }
      })()
      try {
        mutateState((state) => {
          const record = state.dispatches[dispatch.id]
          if (record === undefined) return
          record.status = 'running'
          record.summarySent = false
          record.summaryAttempts = 0
        })
        await ctx.sessionController.cancel({ sessionId: entry.sessionId })
        accepted = true
      } catch {
        accepted = false
        // Cancel failed: restore the batch metadata we optimistically reset.
        if (prior !== undefined) {
          mutateState((state) => {
            const record = state.dispatches[dispatch.id]
            if (record === undefined) return
            record.status = prior.status
            record.summarySent = prior.summarySent
            record.summaryAttempts = prior.summaryAttempts
          })
        }
      }
      return { accepted, session_id: entry.sessionId }
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'dispatch_collect',
    host: 'independent',
    description: 'Collect one of this session\'s dispatches: read each branch result file plus its runtime state, then report gaps (missing, unreadable or invalid result, changed target, aborted, blocked, partial, stalled, hung, failed, waiting for approval, still running with an existing result, human intervention in the branch, result older than the latest message or turn) and write conflicts. Never counts an unreported, stale or still-running branch as done. Also harvests reusable skills reported in done branches\' result.skills into a per-workspace capability ledger for later task briefs. Call it after every branch is terminal.',
    parameters: {
      dispatch_id: { type: 'string', description: 'Dispatch of this session; defaults to the most recent one.' },
      write_report: { type: 'boolean', description: 'Write REPORT.md next to the result files; defaults to true.' },
    },
    output: jsonOutput({
      type: 'object',
      additionalProperties: false,
      properties: {
        dispatch_id: { type: 'string', required: true },
        report_path: { type: 'string', required: true },
        written: { type: 'boolean', required: true },
        reason: { type: 'string' },
        board: { type: 'string', required: true },
        gaps: { type: 'array', required: true, items: { type: 'object', additionalProperties: true, properties: {} } },
        conflicts: { type: 'array', required: true, items: { type: 'object', additionalProperties: true, properties: {} } },
        summary: { type: 'string', required: true },
        tokens: { type: 'object', required: true, additionalProperties: true, properties: {} },
        agents: { type: 'object', required: true, additionalProperties: true, properties: {} },
        window: { type: 'object', required: true, additionalProperties: true, properties: {} },
        counts: { type: 'object', required: true, additionalProperties: true, properties: {} },
        skills: { type: 'object', required: true, additionalProperties: true, properties: {} },
      },
    }),
    async execute(args, exec) {
      const caller = requireOn(exec)
      const dispatch = loadDispatch(args.dispatch_id, caller)
      const rows = []
      for (const entry of dispatch.branches) rows.push(await readRow(dispatch, entry, exec.signal))
      const root = dispatch.cwd
      const measure = (relPaths) => {
        const candidates = Array.isArray(relPaths) ? relPaths : [relPaths]
        for (const candidate of candidates) {
          if (typeof candidate !== 'string') continue
          if (/result\.json$/i.test(candidate)) continue
          try {
            const file = path.resolve(root, candidate)
            if (!inside(root, file)) continue
            const text = fs.readFileSync(file, 'utf8')
            return {
              chars: text.replace(/\s/g, '').length,
              han: (text.match(/[\u4e00-\u9fa5]/g) || []).length,
            }
          } catch {
            continue
          }
        }
        return undefined
      }
      const batchRoot = dispatchRoot(dispatch)
      const reportPath = path.join(batchRoot, 'REPORT.md')
      const exists = fs.existsSync(batchRoot)
      const agentsSummary = subagentSummary()
      const reason = args.write_report === false
        ? 'write_report:false'
        : !exists
          ? 'batch-missing'
          : dispatch.status === 'failed'
            ? 'spawn-failed'
            : undefined
      const write = reason === undefined
      let skillsInfo
      if (write && skillsEnabled()) {
        try {
          const file = skillsFile()
          const ledger = loadSkillLedger(file)
          const scope = skillScopeOf(dispatch)
          const hadScope = ledger.scopes !== undefined && ledger.scopes[scope] !== undefined
          const outcome = harvestSkills(ledger, rows, {
            dispatch, scope, now: Date.now(), maxPerScope: skillsCap(), ttlDays: skillsTtl(),
          })
          const saved = (hadScope || outcome.added + outcome.updated > 0) ? saveSkillLedger(file, outcome.ledger) : false
          const learned = []
          for (const item of outcome.learned.slice(0, 12)) {
            const artifact = artifactOf(item)
            learned.push({ kind: item.kind, name: item.name, summary: item.summary, when: item.when || '', ...(artifact ? { artifact } : {}) })
          }
          skillsInfo = {
            enabled: true,
            harvested: outcome.added + outcome.updated,
            added: outcome.added,
            updated: outcome.updated,
            unchanged: outcome.unchanged,
            skipped: outcome.skipped,
            scope_total: outcome.scopeTotal,
            saved,
            learned,
          }
        } catch {
          skillsInfo = { enabled: true, harvested: 0, added: 0, updated: 0, unchanged: 0, skipped: 0, scope_total: 0, saved: false, error: 'harvest-failed', learned: [] }
        }
      } else if (!skillsEnabled()) {
        skillsInfo = { enabled: false, harvested: 0, added: 0, updated: 0, unchanged: 0, skipped: 0, scope_total: 0, saved: false, learned: [] }
      } else {
        skillsInfo = { enabled: true, harvested: 0, added: 0, updated: 0, unchanged: 0, skipped: 0, scope_total: 0, saved: false, learned: [] }
      }
      const report = buildReport({
        dispatch, rows, measure, rootMissing: !exists,
        windowMessages: cfg.eventWindowMessages, agents: agentsSummary,
        skills: skillsInfo,
      })
      if (write) {
        fs.mkdirSync(batchRoot, { recursive: true })
        fs.writeFileSync(reportPath, report.markdown, 'utf8')
      }
      // A batch whose report was not written keeps its previous status so the
      // failure stays visible instead of turning into "collected". Collecting a
      // reopened batch mid-round writes an interim REPORT.md but keeps it
      // running, so the fresh summary still goes out when the round settles.
      if (write) {
        mutateState((state) => {
          const record = state.dispatches[dispatch.id]
          if (record === undefined) return
          const allSettled = Array.isArray(record.branches) && record.branches.length > 0
            && record.branches.every(entry => entry.state === 'settled')
          record.status = allSettled ? 'collected' : 'running'
        })
      }
      const counts = report.counts
      const tk = report.tokens
      const tokenText = tk && tk.steps > 0 ? `；Token 输入 ${tk.input}（缓存 ${tk.cacheRead}${tk.cacheWrite ? `+写 ${tk.cacheWrite}` : ''}）/ 输出 ${tk.output} / 合计 ${tk.total}` : ''
      const truncatedBranches = rows.filter(row => row.windowTruncated === true).map(row => row.branch)
      const caveatText = truncatedBranches.length > 0
        ? `；注意：事件窗口（最近 ${cfg.eventWindowMessages} 条消息）已截断：${truncatedBranches.join('、')}，更早的 Token/人工介入可能漏计`
        : ''
      const skillText = skillsInfo.enabled && skillsInfo.harvested > 0
        ? `；可复用技能 +${skillsInfo.added}/更新 ${skillsInfo.updated}（库 ${skillsInfo.scope_total} 条）`
        : ''
      const summary = `${rows.length} 支：完成 ${counts.done}，部分 ${counts.partial}，阻塞 ${counts.blocked}，改向 ${counts.changed}，中止 ${counts.aborted}，无结果 ${counts.missing}，不合格 ${counts.invalid}，排队 ${counts.queued}，取消 ${counts.cancelled}，失败 ${counts.failed ?? 0}；缺口 ${report.gaps.length}，写冲突 ${report.conflicts.length}，遗留 ${report.followUps.items} 条（${report.followUps.branches} 支）${skillText}${tokenText}${caveatText}`
      return {
        dispatch_id: dispatch.id || '',
        report_path: write ? reportPath : '',
        written: write,
        ...(reason === undefined ? {} : { reason }),
        board: buildBoard(rows, agentsSummary),
        gaps: report.gaps,
        conflicts: report.conflicts,
        summary,
        tokens: outputTokens(report.tokens) || { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, steps: 0 },
        agents: { active: agentsSummary.active, seen: agentsSummary.seen, by_branch: agentsSummary.by_branch },
        window: { messages: cfg.eventWindowMessages, truncated: truncatedBranches.length > 0 },
        counts: Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, finiteNumber(value)])),
        skills: {
          enabled: skillsInfo.enabled,
          harvested: skillsInfo.harvested,
          added: skillsInfo.added,
          updated: skillsInfo.updated,
          unchanged: skillsInfo.unchanged,
          skipped: skillsInfo.skipped,
          scope_total: skillsInfo.scope_total,
          saved: skillsInfo.saved,
          ...(skillsInfo.error === undefined ? {} : { error: skillsInfo.error }),
          learned: skillsInfo.learned,
        },
      }
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'dispatch_archive',
    host: 'independent',
    description: 'Hide this session\'s dispatched branches from the sidebar. It does not stop them, v0 has no unarchive, and collect still works afterwards; collect first.',
    parameters: {
      dispatch_id: { type: 'string', description: 'Dispatch of this session; defaults to the most recent one.' },
    },
    output: jsonOutput({
      type: 'object',
      additionalProperties: false,
      properties: {
        dispatch_id: { type: 'string', required: true },
        archived: { type: 'array', required: true, items: { type: 'string' } },
        failed: { type: 'array', required: true, items: { type: 'object', additionalProperties: true, properties: {} } },
        pruned: { type: 'boolean', required: true },
      },
    }),
    async execute(args, exec) {
      const caller = requireOn(exec)
      const dispatch = loadDispatch(args.dispatch_id, caller)
      if (dispatch.branches.length === 0) {
        // Only a failed spawn leaves an empty batch. A pending one is still being
        // created and must never be pruned underneath its caller.
        if (dispatch.status !== 'failed' && dispatch.status !== undefined) {
          throw new ToolArgsError([`dispatch ${dispatch.id} is still ${dispatch.status}; nothing to archive yet`])
        }
        const root = dispatchRoot(dispatch)
        if (!inside(path.resolve(dispatch.cwd), path.resolve(root))) {
          throw new ToolArgsError([`refusing to remove a batch directory outside ${dispatch.cwd}`])
        }
        const fresh = readState().dispatches[dispatch.id]
        if (fresh !== undefined && Array.isArray(fresh.branches) && fresh.branches.length > 0) {
          throw new ToolArgsError([`dispatch ${dispatch.id} gained branches while archiving; retry`])
        }
        mutateState((state) => {
          delete state.dispatches[dispatch.id]
        })
        fs.rmSync(root, { recursive: true, force: true })
        return { dispatch_id: dispatch.id, archived: [], failed: [], pruned: true }
      }
      const archived = []
      const failed = []
      for (const entry of dispatch.branches) {
        if (!entry.sessionId) {
          archived.push(entry.branch)
          continue
        }
        try {
          await ctx.workspaceRegistry.archiveSession(entry.sessionId)
          archived.push(entry.branch)
        } catch (error) {
          failed.push({ branch: entry.branch, message: line(error && error.message ? error.message : error, 160) })
        }
      }
      return { dispatch_id: dispatch.id, archived, failed, pruned: false }
    },
  })))

  /* ------------------------------------------------------ board route */

  const boardTokenCache = new Map()
  const probeAliveCache = new Map()
  const probeSessionAlive = async (sessionId, fresh) => {
    const now = Date.now()
    const hit = probeAliveCache.get(sessionId)
    if (fresh !== true && hit !== undefined && now - hit.at < 15000) return hit.alive
    try {
      await ctx.sessionController.state({ sessionId }, internalSignal())
      probeAliveCache.set(sessionId, { at: now, alive: true })
      return true
    } catch (error) {
      if (isSessionMissing(error)) {
        probeAliveCache.set(sessionId, { at: now, alive: false })
        return false
      }
      // Transient read error: keep the last known answer (or assume alive) instead of flashing lost.
      return hit !== undefined ? hit.alive : true
    }
  }
  const branchTokens = async (entry, running) => {
    if (typeof entry.sessionId !== 'string' || entry.sessionId === '') return null
    const cached = boardTokenCache.get(entry.sessionId)
    const now = Date.now()
    if (!running && cached !== undefined && now - cached.at < 15000) return cached
    try {
      const page = await ctx.sessionController.events({
        address: { kind: 'session', sessionId: entry.sessionId },
        maxMessages: cfg.eventWindowMessages,
        turnWindow: { minMessages: cfg.eventWindowMessages, minTurns: 2 },
      }, internalSignal())
      const tokens = sumTokens(page && Array.isArray(page.records) ? page.records : [])
      const record = { at: now, tokens: tokens || null, truncated: page !== undefined && page !== null && page.hasMore === true }
      boardTokenCache.set(entry.sessionId, record)
      if (boardTokenCache.size > 200) {
        for (const key of [...boardTokenCache.keys()].slice(0, boardTokenCache.size - 200)) boardTokenCache.delete(key)
      }
      return record
    } catch {
      return cached || null
    }
  }

  const boardData = async () => {
    const state = readState()
    const agentsSummary = subagentSummary()
    const approvalsMap = state.approvals && typeof state.approvals === 'object' && !Array.isArray(state.approvals) ? state.approvals : {}
    const pendingList = Object.values(approvalsMap).filter(item => item && typeof item === 'object' && !Array.isArray(item) && item.decision === undefined)
    const raw = Object.values(state.dispatches)
      .filter(item => item && Array.isArray(item.branches))
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    const dispatches = []
    const totals = { running: 0, queued: 0, settled: 0, batches: raw.length, activeBatches: 0, orphanedBatches: 0 }
    for (const dispatch of raw) {
      const legacy = dispatch.branches.length > 0 && dispatch.branches.every(entry => entry.state === undefined)
      const branches = []
      for (const entry of dispatch.branches) {
        let resultInfo = null
        try {
          const { value } = readResult(dispatch, entry.branch)
          if (value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value)) {
            resultInfo = {
              verdict: classifyResult(value).kind,
              summary: typeof value.summary === 'string' ? value.summary.slice(0, 300) : '',
              status: value.status,
              target: value.target,
              open: openItemsOf(value).length,
            }
          }
        } catch {
          resultInfo = null
        }
        const hasSession = typeof entry.sessionId === 'string' && entry.sessionId !== ''
        const freshProbe = entry.state === 'running' || entry.state === 'queued'
        const sessionAlive = hasSession ? await probeSessionAlive(entry.sessionId, freshProbe) : null
        const sessionGone = sessionAlive === false
        let stateName = entry.state
        if (stateName === undefined) stateName = 'legacy'
        let outcome = entry.outcome || (legacy ? 'legacy' : '')
        if (sessionGone && (stateName === 'running' || stateName === 'queued')) stateName = 'lost'
        const running = stateName === 'running'
        const tokenInfo = (sessionAlive === true || !hasSession) ? await branchTokens(entry, running) : null
        const sub = branchSubagents(dispatch.id, entry.branch, agentsSummary)
        const approval = (() => {
          const hit = pendingList.find(item => item.dispatchId === dispatch.id && item.branch === entry.branch)
          return hit === undefined ? null : { id: hit.id, toolName: hit.toolName, reason: hit.reason || '', createdAt: hit.createdAt }
        })()
        branches.push({
          branch: entry.branch,
          title: entry.title,
          goal: typeof entry.goal === 'string' ? entry.goal.slice(0, 300) : '',
          state: stateName,
          outcome,
          legacy,
          sessionGone,
          sessionAlive,
          cancelReason: entry.cancelReason || '',
          dependsOn: Array.isArray(entry.dependsOn) ? entry.dependsOn : [],
          sessionId: entry.sessionId || '',
          team: entry.team || '',
          permission: entry.permission || '',
          result: resultInfo,
          error: entry.error || '',
          errorKind: entry.errorKind || '',
          tokens: tokenInfo && tokenInfo.tokens ? tokenInfo.tokens : null,
          windowTruncated: tokenInfo ? tokenInfo.truncated === true : false,
          subagentsActive: sub.active,
          subagentsSeen: sub.seen,
          approval,
        })
      }
      const active = branches.some(branch => !branch.sessionGone && (branch.state === 'running' || branch.state === 'queued'))
      const orphaned = branches.length > 0 && branches.every(branch => branch.sessionGone === true)
      let status
      if (legacy) status = orphaned ? 'legacy-orphaned' : 'legacy'
      else if (active) status = 'running'
      else if (orphaned) status = 'orphaned'
      else if (dispatch.status === 'failed') status = 'failed'
      else if (dispatch.status === 'collected') status = 'collected'
      else status = 'ended'
      const counts = { running: 0, queued: 0, settled: 0 }
      for (const branch of branches) {
        if (branch.state === 'running') counts.running += 1
        else if (branch.state === 'queued') counts.queued += 1
        else counts.settled += 1
      }
      if (active) totals.activeBatches += 1
      if (orphaned) totals.orphanedBatches += 1
      totals.running += counts.running
      totals.queued += counts.queued
      totals.settled += counts.settled
      dispatches.push({
        id: dispatch.id,
        createdAt: dispatch.createdAt,
        rawStatus: dispatch.status || 'running',
        status,
        legacy,
        orphaned,
        summarySent: dispatch.summarySent === true,
        ownerSessionId: dispatch.ownerSessionId,
        cwd: dispatch.cwd,
        counts,
        pendingApprovals: branches.filter(branch => branch.approval !== null).length,
        branches,
      })
    }
    dispatches.sort((a, b) => {
      const aa = a.status === 'running' ? 0 : 1
      const bb = b.status === 'running' ? 0 : 1
      if (aa !== bb) return aa - bb
      return (b.createdAt || 0) - (a.createdAt || 0)
    })
    return {
      ok: true,
      generatedAt: Date.now(),
      maxWorkers: Math.max(1, Number(cfg.maxWorkers) || 4),
      maxBranches: Math.max(1, Number(cfg.maxBranches) || 16),
      totals,
      approvals: pendingList.map(item => ({ id: item.id, dispatchId: item.dispatchId, branch: item.branch, toolName: item.toolName, reason: item.reason || '', createdAt: item.createdAt })),
      agents: { active: agentsSummary.active, seen: agentsSummary.seen, by_branch: agentsSummary.by_branch },
      windowMessages: cfg.eventWindowMessages,
      dispatches,
    }
  }

  if (ctx.connection !== undefined && ctx.connection.fetch !== undefined && typeof ctx.connection.fetch.register === 'function') {
    ctx.effect(() => ctx.connection.fetch.register({
      path: '/api/dispatch-board.data',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => new Response(JSON.stringify(await boardData()), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      }),
    }))
  }

  /* -------------------------------------------------------------- command */

  const statusText = (agent) => {
    const mine = Object.values(readState().dispatches)
      .filter(item => item && item.ownerSessionId === agent.id)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
    const lines = [
      copy.statusTitle(isOn(agent)),
      copy.statusBatches(mine.length),
    ]
    for (const item of mine.slice(-3)) {
      const branches = Array.isArray(item.branches) ? item.branches.length : 0
      lines.push(copy.statusLine(item.id, branches, item.status || 'running'))
    }
    if (mine.length > 3) lines.push(copy.statusMore(mine.length - 3))
    lines.push(copy.statusCompact(proactiveCompactOn(cfg), compactPercent()))
    lines.push(copy.statusFile(statePath()))
    lines.push(copy.statusHint)
    return lines.join('\n')
  }

  // A bare `/dispatch` needs an argument (on|off|status) because the client
  // treats a command with an input hint as "waiting for text". This second,
  // argument-free command makes a bare slash invokable on its own.
  ctx.effect(() => ctx.commands.register({
    name: 'dispatch-status',
    description: '查看多对话分发的开关与本会话批次',
    handler({ agent }) {
      if (agent === undefined) return { kind: 'error', text: copy.needsSession }
      return { kind: 'success', text: statusText(agent) }
    },
  }))

  ctx.effect(() => ctx.commands.register({
    name: 'dispatch',
    description: '开启/关闭多对话分发，查看当前开关与本会话的批次，或查看本工作区沉淀的可复用能力',
    input: { hint: 'on | off | status | skills [关键词]' },
    handler({ rawInput, agent }) {
      const verb = String(rawInput || '').trim().toLowerCase()
      if (agent === undefined) return { kind: 'error', text: copy.needsSession }
      const sessionId = agent.id

      if (verb === 'status' || verb === '') {
        return { kind: 'success', text: statusText(agent) }
      }
      if (verb === 'skills' || verb.startsWith('skills ')) {
        if (!skillsEnabled()) return { kind: 'success', text: copy.skillsDisabled }
        let agentCwd
        try {
          agentCwd = path.resolve(cwdOf(agent))
        } catch {
          return { kind: 'error', text: copy.needsSession }
        }
        let workspaceId
        try {
          if (ctx.workspaceRegistry !== undefined && ctx.workspaceRegistry !== null && typeof ctx.workspaceRegistry.resolveBySession === 'function') {
            const workspace = ctx.workspaceRegistry.resolveBySession(agent.id)
            if (workspace !== undefined && workspace !== null) workspaceId = workspace.id
          }
        } catch {
          workspaceId = undefined
        }
        const scope = scopeKeyFor({ workspaceId, cwd: agentCwd })
        const ledger = loadSkillLedger(skillsFile())
        const query = String(rawInput || '').trim().replace(/^skills\b/i, '').trim()
        const items = selectSkills(ledger, { scope, cwd: agentCwd, query, limit: 15, now: Date.now(), ttlDays: skillsTtl() })
        const total = ledger.scopes[scope] && Array.isArray(ledger.scopes[scope].skills) ? ledger.scopes[scope].skills.length : 0
        const lines = [copy.skillsTitle(total)]
        if (items.length === 0) lines.push(copy.skillsEmpty)
        else for (const item of items) lines.push(copy.skillsLine(item.kind, item.name, item.summary, item.when, item.uses, item.artifact))
        lines.push(copy.skillsHint)
        return { kind: 'success', text: lines.join('\n') }
      }
      if (verb !== 'on' && verb !== 'off') {
        return { kind: 'error', text: copy.usage }
      }
      const enabled = verb === 'on'
      mutateState((state) => {
        state.modes[sessionId] = enabled
      })
      return {
        kind: 'success',
        text: enabled ? copy.on : copy.off,
      }
    },
  }))
}
