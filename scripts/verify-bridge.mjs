/** Approval bridge (button action-card) checks. Run: node scripts/verify-bridge.mjs */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const plugin = path.dirname(here)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-bridge-'))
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
const listenerOptions = new Map()
const calls = { prompts: [], created: [] }
const kinds = new Map()
const recorded = []
const injectCalls = []
const disposers = []
const fakeActionCards = {
  register(kind) { kinds.set(kind.action, kind); return () => kinds.delete(kind.action) },
  record(agent, decision) { recorded.push({ agentId: agent.id, decision }); return undefined },
}
let section

const owner = { id: 'sess-owner', session: { id: 'sess-owner' } }
const stranger = { id: 'sess-stranger', session: { id: 'sess-stranger' } }
const presetOf = new Map([[owner.session, 'workspace-write']])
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

const notifyCalls = []
let notifyAvailable = true
let notifyThrows = false
const notifyDef = {
  name: 'notify',
  async execute(args) {
    notifyCalls.push(args)
    if (notifyThrows) throw new Error('toast failed')
    return { text: 'sent' }
  },
}

const ctx = {
  tools: {
    register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) },
    get(name) { return name === 'notify' && notifyAvailable ? notifyDef : undefined },
  },
  systemPrompt: { section(def) { section = def; return () => {} } },
  commands: { register(def) { commands.set(def.name, def); return () => commands.delete(def.name) } },
  sessionController: {
    async create() { const sessionId = `s-${calls.created.length + 1}`; calls.created.push(sessionId); return { sessionId } },
    async prompt(request) { calls.prompts.push(request); return { accepted: true } },
    async rename(request) { return { title: request.title, seq: 1 } },
    async state() { return { running: true, active: true, queue: null, pendingInput: [] } },
    async events() { return { records: [], hasMore: false, cursor: 0 } },
    async resolveAgent(sessionId) { return { agent: { id: sessionId, session: { id: sessionId } } } },
    async cancel() { return { accepted: true } },
  },
  workspaceRegistry: {
    async archiveSession() {},
    async resolveByPath() { return { id: 'ws-1', path: work } },
  },
  workingDirectory: { get() { return work } },
  agents: { list() { return [owner] }, get(id) { return id === owner.id ? owner : undefined } },
  get(name) {
    if (name === 'permissionPresets') return fakePermissions
    if (name === 'sandboxPolicy') return { defaultMode: 'workspace-write', resolve() { return { mode: 'workspace-write' } } }
    return undefined
  },
  inject(services, callback) {
    injectCalls.push({ services: services.slice(), callback })
    return () => {}
  },
  on(event, listener, options) {
    const list = listeners.get(event) ?? []
    list.push(listener)
    listeners.set(event, list)
    listenerOptions.set(listener, options)
    return () => {}
  },
  effect(fn) { fn(); return () => {} },
}

mod.apply(ctx, { maxBranches: 4, maxWorkers: 4, approvalBridge: true, approvalTimeoutSeconds: 0.2 })
const tool = name => tools.get(name)
const exec = (agent) => ({ agent, signal: new AbortController().signal })
const statePath = path.join(home, 'storages', 'dsh-dispatch', 'state.json')
const saved = () => JSON.parse(fs.readFileSync(statePath, 'utf8'))
let checked = 0
const ok = (label, condition) => { assert.ok(condition, label); checked += 1 }

/* actionCards may still be registering when the plugin applies: registration is deferred through ctx.inject. */
ok('apply does not register dispatch-approval before ctx.inject resolves', injectCalls.length === 1
  && Array.isArray(injectCalls[0].services) && injectCalls[0].services.length === 1 && injectCalls[0].services[0] === 'actionCards'
  && kinds.size === 0 && recorded.length === 0)
const scoped = {
  actionCards: fakeActionCards,
  effect(fn) { const dispose = fn(); disposers.push(dispose); return dispose },
  get(name) { return name === 'actionCards' ? fakeActionCards : undefined },
}
injectCalls[0].callback(scoped)
ok('inject callback registers dispatch-approval inside the scoped effect', kinds.has('dispatch-approval')
  && disposers.length === 1 && typeof disposers[0] === 'function' && recorded.length === 0)

ok('model-facing dispatch_approve tool is gone', tool('dispatch_approve') === undefined)
ok('dispatch-approval action-card kind is registered', kinds.has('dispatch-approval'))
const kind = kinds.get('dispatch-approval')
ok('kind exposes allow/reject verbs only', Object.keys(kind.verbs).sort().join(',') === 'allow,reject')
ok('details schema rejects non-ap values', kind.details.safeParse({ approvalId: 'oops' }).success === false)
ok('details schema accepts ap ids', kind.details.safeParse({ approvalId: 'ap-7f3c9a2b1e' }).success === true && kind.details.safeParse({}).success === false)
ok('approval/request listener is registered', (listeners.get('approval/request') || []).length === 1)
const approvalListener = listeners.get('approval/request')[0]
ok('approval listener is prepended ahead of the native answerer and global', (() => {
  const options = listenerOptions.get(approvalListener)
  return options !== undefined && options.prepend === true && options.global === true
})())

commands.get('dispatch').handler({ rawInput: 'on', agent: owner })
const spawned = await tool('dispatch_spawn').execute({ tasks: [{ title: 'B', goal: 'G', write_scopes: ['x.txt'] }] }, exec(owner))
const sessionId = spawned.branches[0].session_id
ok('branch created with inherited workspace-write preset', sessionId === 's-1' && spawned.branches[0].permission === 'applied')

/* non-branch requests delegate */
let nextCalled = false
const otherOutcome = await approvalListener({ agent: { id: 'other-session' }, toolName: 'bash' }, async () => { nextCalled = true; return 'unavailable' })
ok('requests from outside dispatched branches delegate to next()', nextCalled && otherOutcome === 'unavailable')

/* branch asks for more permission -> owner gets instructed to show an action card */
const controller = new AbortController()
const pending = approvalListener({ agent: { id: sessionId }, toolName: 'bash', reason: '需要写工作区外的文件', signal: controller.signal }, async () => 'unavailable')
await sleep(20)
const approvals1 = saved().approvals || {}
const ids1 = Object.keys(approvals1)
ok('pending approval is recorded', ids1.length === 1 && approvals1[ids1[0]].branch === 'b1' && approvals1[ids1[0]].decision === undefined)
const approvalId = ids1[0]
ok('approval id has ap- prefix', approvalId.startsWith('ap-'))
ok('approval sends a Windows toast through the same notify tool the foreman uses', notifyCalls.length === 1
  && notifyCalls[0].title.includes('待审批') && notifyCalls[0].title.includes('b1')
  && notifyCalls[0].body.includes('bash') && notifyCalls[0].body.includes('写工作区外')
  && notifyCalls[0].body.includes(approvalId) && notifyCalls[0].body.includes('允许一次'))
const notify = calls.prompts.find(request => request.sessionId === 'sess-owner' && String(request.content[0].text).includes(approvalId))
ok('bridge message carries an action-card block', notify !== undefined
  && notify.content[0].text.includes('```action-card')
  && notify.content[0].text.includes('"action": "dispatch-approval"')
  && notify.content[0].text.includes(`"approvalId": "${approvalId}"`))
ok('bridge message does not tell the model to call a tool', notify !== undefined && !notify.content[0].text.includes('dispatch_approve('))
const proposal = { cardId: 'msg-card-1', action: 'dispatch-approval', title: 't', brief: 'b', turn: 1, details: { approvalId } }

/* stranger clicks */
const refused = await kind.act(stranger, proposal, 'allow')
ok('stranger click is refused as not-owner', refused.status === 'refused' && refused.reason === 'not-owner')
let settledEarly = false
void pending.then(() => { settledEarly = true })
await sleep(10)
ok('stranger click does not resolve the waiting request', settledEarly === false)

/* owner clicks Allow once */
const allowed = await kind.act(owner, proposal, 'allow')
ok('owner click is settled', allowed.status === 'settled' && allowed.decision.phase === 'allowed-once')
ok('waiting tool call gets allowed-once', await pending === 'allowed-once')
ok('approval recorded as allowed-once', saved().approvals[approvalId].decision === 'allowed-once')
ok('card decision is recorded for the chat UI', recorded.some(entry => entry.agentId === 'sess-owner' && entry.decision.cardId === 'msg-card-1' && entry.decision.phase === 'allowed-once'))
const again = await kind.act(owner, proposal, 'reject')
ok('a second click cannot flip the decision', again.status === 'settled' && again.decision.phase === 'allowed-once')

/* reject path */
notifyThrows = true
const pending2 = approvalListener({ agent: { id: sessionId }, toolName: 'edit', reason: '越界写' }, async () => 'unavailable')
await sleep(20)
const approvalId2 = Object.keys(saved().approvals).find(id => saved().approvals[id].decision === undefined)
const proposal2 = { ...proposal, cardId: 'msg-card-2', details: { approvalId: approvalId2 } }
const rejected = await kind.act(owner, proposal2, 'reject')
ok('reject click resolves rejected', rejected.status === 'settled' && rejected.decision.phase === 'rejected')
ok('waiting tool call gets rejected', await pending2 === 'rejected')
ok('approval recorded as rejected', saved().approvals[approvalId2].decision === 'rejected')
ok('a throwing notify never breaks the approval flow', notifyCalls.length === 2 && notifyThrows === true)
notifyThrows = false

/* abort path */
notifyAvailable = false
const notifyBeforeMissing = notifyCalls.length
const controller3 = new AbortController()
const pending3 = approvalListener({ agent: { id: sessionId }, toolName: 'bash', signal: controller3.signal }, async () => 'unavailable')
await sleep(20)
controller3.abort()
ok('aborted request yields cancelled', await pending3 === 'cancelled')
ok('aborted approval recorded cancelled', Object.values(saved().approvals).some(item => item.decision === 'cancelled'))
ok('approval without the notify tool still works (toast silently skipped)', notifyCalls.length === notifyBeforeMissing)
notifyAvailable = true

/* timeout path */
const pending4 = approvalListener({ agent: { id: sessionId }, toolName: 'bash' }, async () => 'unavailable')
await sleep(20)
const timeoutOutcome = await pending4
ok('timeout yields cancelled', timeoutOutcome === 'cancelled')
ok('timed-out approval still sent its initial toast', notifyCalls.length === notifyBeforeMissing + 1)
ok('timed-out approval recorded timeout', Object.values(saved().approvals).some(item => item.decision === 'timeout'))
const staleClick = await kind.act(owner, { ...proposal, cardId: 'msg-card-3', details: { approvalId: Object.keys(saved().approvals).find(id => saved().approvals[id].decision === 'timeout') } }, 'allow')
ok('click after timeout is settled as expired', staleClick.status === 'settled' && staleClick.decision.phase === 'timeout')

/* unknown approval id is refused */
const unknown = await kind.act(owner, { ...proposal, cardId: 'msg-card-4', details: { approvalId: 'ap-unknown' } }, 'allow')
ok('unknown approval id is refused', unknown.status === 'refused')
const badVerb = await kind.act(owner, proposal, 'dismiss')
ok('unknown verb is refused', badVerb.status === 'refused')

/* sandbox-denial nudge: branch tool failure teaches the one-step escalation retry */
const postExecute = (listeners.get('tools/post-execute') || [])[0]
ok('post-execute nudge listener is registered, prepended and global', postExecute !== undefined
  && listenerOptions.get(postExecute)?.prepend === true && listenerOptions.get(postExecute)?.global === true)
const accept = async () => ({ kind: 'accept' })
const deniedText = "[cwd: resolvedFrom=\"D:\\\\repo\"]\nCREATE_ERROR|System.Management.Automation.MethodInvocationException|Exception calling \"Open\" with \"4\" argument(s): \"Access to the path 'C:\\\\Users\\\\qthin\\\\Downloads\\\\x.txt' is denied.\"\r\n[exit code: 2]"
const deniedResult = { isError: false, content: [{ type: 'text', text: deniedText }] }
const shellDenied = { name: 'ops_bash', agent: { id: sessionId }, arguments: { command: 'powershell ...', description: 'write test' } }
const nudged = await postExecute(shellDenied, deniedResult, accept)
ok('a branch shell denial is blocked into an actionable nudge', nudged.kind === 'block'
  && nudged.feedback.length === 1
  && nudged.feedback[0].text.includes('权限不足时的下一步')
  && nudged.feedback[0].text.includes('sandbox_permissions: "danger-full-access"')
  && nudged.feedback[0].text.includes('justification')
  && nudged.feedback[0].text.includes('is denied')
  && nudged.feedback[0].text.includes('status=blocked'))
ok('nudge keeps the original denial text', nudged.feedback[0].text.includes('Access to the path'))
const alreadyEscalated = await postExecute({ ...shellDenied, arguments: { ...shellDenied.arguments, sandbox_permissions: 'danger-full-access', justification: 'need write' } }, deniedResult, accept)
ok('an attempt already carrying sandbox_permissions is not nudged again', alreadyEscalated.kind === 'accept')
const notDenied = await postExecute(shellDenied, { isError: false, content: [{ type: 'text', text: 'hello world\n[exit code: 0]' }] }, accept)
ok('a normal command result passes through', notDenied.kind === 'accept')
const otherBranch = await postExecute({ ...shellDenied, agent: { id: 'other-session' } }, deniedResult, accept)
ok('non-branch calls are not nudged', otherBranch.kind === 'accept')
const nonEscalatable = await postExecute({ name: 'ops_inspect_local_file', agent: { id: sessionId }, arguments: {} }, deniedResult, accept)
ok('read-only tools are not nudged to escalate', nonEscalatable.kind === 'accept')
const fsDenied = await postExecute({ name: 'write', agent: { id: sessionId }, arguments: { file_path: 'C:/Users/demo/Downloads/x.txt', content: '' } },
  { isError: true, content: [{ type: 'text', text: '[sandbox: workspace-write] write C:\\Users\\demo\\Downloads\\x.txt is denied' }] }, accept)
ok('a branch fs-tool sandbox denial is nudged too', fsDenied.kind === 'block' && fsDenied.feedback[0].text.includes('[sandbox: workspace-write]'))
const innerBlock = await postExecute(shellDenied, deniedResult, async () => ({ kind: 'block', feedback: [{ type: 'text', text: 'inner' }] }))
ok('an existing block decision is preserved', innerBlock.kind === 'block' && innerBlock.feedback[0].text === 'inner')
ok('policy injected in dispatch mode explains the bridge and not to forbid escalation', (() => {
  const text = section.text({ agent: owner })
  return text.includes('审批请求会回到本对话') && text.includes('action-card') && text.includes('不要') && text.includes('允许一次 / 拒绝')
})())
ok('scoped effect disposer unregisters the dispatch-approval kind', (disposers[0](), kinds.has('dispatch-approval') === false))

console.log(`verify-bridge: ${checked} checks passed`)
clearInterval(keepAlive)
fs.rmSync(tmp, { recursive: true, force: true })
