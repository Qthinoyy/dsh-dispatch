/**
 * Self-growth capability ledger tests (pure module + file persistence).
 * Run: node scripts/verify-skills.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const plugin = path.dirname(here)
const mod = await import(pathToFileURL(path.join(plugin, 'lib', 'skills.js')).href)
const {
  emptySkillLedger, scopeKeyFor, normalizeSkill, normalizeLedger,
  harvestSkills, selectSkills, bumpSkillUses, artifactOf,
  loadSkillLedger, saveSkillLedger, SKILL_KINDS,
} = mod

let checked = 0
const ok = (label, condition) => { assert.ok(condition, label); checked += 1 }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-skills-'))
const cwd = path.join(tmp, 'work')
fs.mkdirSync(path.join(cwd, 'tools'), { recursive: true })
fs.writeFileSync(path.join(cwd, 'tools', 'ufw_check.py'), 'print("ok")\n', 'utf8')
fs.writeFileSync(path.join(tmp, 'outside.txt'), 'secret', 'utf8')

/* ---------- scope keys ---------- */
ok('scope prefers workspaceId', scopeKeyFor({ workspaceId: 'ws-1', groupWorkspaceId: 'ws-2', cwd }) === 'ws:ws-1')
ok('scope falls back to groupWorkspaceId', scopeKeyFor({ groupWorkspaceId: 'ws-2', cwd }) === 'ws:ws-2')
ok('scope falls back to canonical cwd', scopeKeyFor({ cwd }).startsWith('cwd:'))

/* ---------- normalization ---------- */
const now = 1_800_000_000_000
const normScript = normalizeSkill({
  name: 'ufw-crc32-check', kind: 'script', summary: 'UFW 固件 CRC32 校验脚本',
  when: '修改 UFW 镜像后', path: 'tools/ufw_check.py', tags: ['UFW', 'CRC32', 'crc32', '固件'],
}, { cwd, dispatchId: 'd-test', branch: 'b1', now })
ok('valid script skill is accepted', normScript.ok === true)
ok('kind/summary/when/path are normalized', normScript.skill.kind === 'script' && normScript.skill.summary.includes('CRC32')
  && normScript.skill.path === 'tools/ufw_check.py' && normScript.skill.cwd === fs.realpathSync.native(cwd))
ok('tags are trimmed/deduped and bounded', normScript.skill.tags.length === 3 && normScript.skill.tags[0] === 'UFW')
ok('source and timestamps are recorded', normScript.skill.source.dispatchId === 'd-test' && normScript.skill.source.branch === 'b1'
  && normScript.skill.createdAt === now && normScript.skill.uses === 0)

const normString = normalizeSkill('先核对 MCU 版本字段再合并固件', { cwd, dispatchId: 'd-test', branch: 'b2', now })
ok('plain string skill becomes a method', normString.ok && normString.skill.kind === 'method' && normString.skill.summary.includes('MCU'))
ok('unknown kind falls back to method', normalizeSkill({ name: 'x', kind: 'weird', summary: 'y' }, { cwd, now }).skill.kind === 'method')
ok('missing name is derived from summary', normalizeSkill({ summary: '检查 APK 重签名结果', when: '打包后' }, { cwd, now }).skill.name.includes('检查 APK'))
const escapePath = normalizeSkill({ name: 'escape', kind: 'method', summary: '越界路径', path: '../outside.txt' }, { cwd, now })
ok('traversal paths are dropped but the method is kept', escapePath.ok && escapePath.skill.path === undefined)
const missingPath = normalizeSkill({ name: 'missing', kind: 'script', summary: '不存在文件', path: 'tools/nope.py' }, { cwd, now })
ok('non-existent paths are dropped', missingPath.ok && missingPath.skill.path === undefined)
const absolutePath = normalizeSkill({ name: 'abs', kind: 'script', summary: '绝对路径', path: path.join(cwd, 'tools', 'ufw_check.py') }, { cwd, now })
ok('absolute paths are dropped', absolutePath.ok && absolutePath.skill.path === undefined)
ok('empty/non-object entries are rejected', normalizeSkill(null, { cwd }).ok === false && normalizeSkill({}, { cwd }).ok === false && normalizeSkill([], { cwd }).ok === false)
ok('overlong summary is bounded', normalizeSkill({ name: 'long', summary: '很长'.repeat(400), when: '很长'.repeat(200) }, { cwd, now }).skill.summary.length <= 240)
ok('artifactOf resolves an existing verified artifact', artifactOf(normScript.skill) === fs.realpathSync.native(path.join(cwd, 'tools', 'ufw_check.py')))
ok('all declared kinds are accepted', SKILL_KINDS.every(kind => normalizeSkill({ name: kind, kind, summary: kind }, { cwd, now }).skill.kind === kind))

/* ---------- harvest ---------- */
const dispatch = { id: 'd-test', cwd, workspaceId: 'ws-1' }
const rows = [
  { branch: 'b1', status: 'idle', result: { status: 'done', target: 'unchanged', skills: [normScript.skill, { name: 'bad', summary: '' }, '检查 APK 重签名结果'] } },
  { branch: 'b2', status: 'idle', result: { status: 'partial', target: 'unchanged', skills: [{ name: 'partial-skill', kind: 'script', summary: '不应收获' }] } },
  { branch: 'b3', status: 'failed', result: { status: 'done', target: 'unchanged', skills: [{ name: 'failed-branch', summary: '不应收获' }] } },
  { branch: 'b4', status: 'idle', result: { status: 'done', target: 'changed', skills: [{ name: 'changed-skill', summary: '不应收获' }] } },
]
const first = harvestSkills(emptySkillLedger(), rows, { dispatch, now, maxPerScope: 200, ttlDays: 90 })
ok('harvest adds only done + unchanged valid skills', first.added === 2 && first.updated === 0 && first.scopeTotal === 2)
ok('harvest counts invalid entries as skipped', first.skipped === 1)
ok('partial/failed/changed rows are not harvested', first.ledger.scopes['ws:ws-1'].skills.every(item => !['partial-skill', 'failed-branch', 'changed-skill'].includes(item.name)))
ok('harvest writes into the workspace scope', first.scope === 'ws:ws-1' && first.ledger.scopes['ws:ws-1'].skills.length === 2)
ok('learned list contains the newly added entries', first.learned.length === 2)

const again = harvestSkills(first.ledger, [rows[0]], { dispatch, now: now + 1000, maxPerScope: 200, ttlDays: 90 })
ok('collecting again is idempotent (unchanged, no duplicates)', again.added === 0 && again.updated === 0 && again.unchanged === 2 && again.scopeTotal === 2)
const corrected = harvestSkills(first.ledger, [{
  branch: 'b1', status: 'idle', result: { status: 'done', target: 'unchanged', skills: [{ name: 'ufw-crc32-check', kind: 'script', summary: '更新后的 CRC32 校验', when: '更新后使用', tags: ['UFW'] }] },
}], { dispatch, now: now + 2000, maxPerScope: 200, ttlDays: 90 })
ok('same-name re-report updates in place (self-healing)', corrected.updated === 1 && corrected.added === 0 && corrected.scopeTotal === 2)
const updatedSkill = corrected.ledger.scopes['ws:ws-1'].skills.find(item => item.name === 'ufw-crc32-check')
ok('updated skill keeps createdAt and takes new summary/when', updatedSkill.createdAt === normScript.skill.createdAt && updatedSkill.summary.includes('更新后') && updatedSkill.when === '更新后使用')
const bounded = harvestSkills(first.ledger, [{
  branch: 'b1', status: 'idle', result: { status: 'done', target: 'unchanged', skills: [{ name: 'tmp-a', summary: 'a' }, { name: 'tmp-b', summary: 'b' }, { name: 'tmp-c', summary: 'c' }] },
}], { dispatch, now: now + 3000, maxPerScope: 2, ttlDays: 90 })
ok('per-scope count cap is enforced', bounded.scopeTotal === 2)
const expired = harvestSkills({ version: 1, scopes: { 'ws:ws-1': { updatedAt: now - 100 * 86400000, skills: [{ name: 'old', kind: 'method', summary: 'old', when: '', tags: [], evidence: '', cwd, source: {}, createdAt: now - 100 * 86400000, updatedAt: now - 100 * 86400000, uses: 0 }] } } }, [], { dispatch, now, maxPerScope: 200, ttlDays: 30 })
ok('TTL prune removes expired skills', expired.scopeTotal === 0)

/* ---------- selection & usage ---------- */
const selectLedger = corrected.ledger
selectLedger.scopes['ws:ws-1'].skills.push({
  name: 'apk-resign', kind: 'script', summary: 'APK 重打包与重签名流水线', when: '产出 APK 后', tags: ['apk', '签名'], cwd, uses: 5, createdAt: now, updatedAt: now,
})
selectLedger.scopes['ws:ws-1'].skills.push({
  name: 'unrelated', kind: 'method', summary: '写周报', when: '每周五', tags: ['周报'], cwd, uses: 99, createdAt: now, updatedAt: now,
})
const picked = selectSkills(selectLedger, { scope: 'ws:ws-1', cwd, query: 'UFW 固件 CRC32 校验回归', limit: 5, now: now + 10000, ttlDays: 90 })
ok('relevance selects matching skills', picked.length >= 1 && picked[0].name === 'ufw-crc32-check')
ok('query selection excludes unrelated skills', picked.every(item => item.name !== 'unrelated'))
ok('selected skill carries its verified artifact', picked[0].artifact === fs.realpathSync.native(path.join(cwd, 'tools', 'ufw_check.py')))
const listAll = selectSkills(selectLedger, { scope: 'ws:ws-1', cwd, query: '', limit: 2, now: now + 10000, ttlDays: 90 })
ok('empty query lists most-used/recent skills up to limit', listAll.length === 2 && listAll[0].name === 'unrelated' && listAll[1].name === 'apk-resign')
const wrongScope = selectSkills(selectLedger, { scope: 'ws:other', cwd, query: 'UFW', limit: 5, now, ttlDays: 90 })
ok('selection is scoped to the workspace', wrongScope.length === 0)
const bumped = bumpSkillUses(selectLedger, 'ws:ws-1', ['ufw-crc32-check', 'apk-resign'], now + 11000)
ok('bumpSkillUses increments only selected entries', bumped.changed === 2
  && bumped.ledger.scopes['ws:ws-1'].skills.find(item => item.name === 'ufw-crc32-check').uses === 1
  && bumped.ledger.scopes['ws:ws-1'].skills.find(item => item.name === 'unrelated').uses === 99)

/* ---------- persistence & corrupt self-heal ---------- */
const file = path.join(tmp, 'storages', 'dsh-dispatch', 'skills.json')
ok('empty/missing ledger loads as empty', loadSkillLedger(file).scopes !== undefined && Object.keys(loadSkillLedger(file).scopes).length === 0)
ok('ledger saves and reloads', saveSkillLedger(file, selectLedger) === true && loadSkillLedger(file).scopes['ws:ws-1'].skills.length >= 4)
fs.writeFileSync(file, '{not json', 'utf8')
const healed = loadSkillLedger(file)
ok('corrupt ledger is quarantined and returns empty', Object.keys(healed.scopes).length === 0
  && fs.readdirSync(path.dirname(file)).some(name => name.includes('.corrupt-')))
ok('ledger saves again after corrupt file was moved', saveSkillLedger(file, selectLedger) === true && loadSkillLedger(file).scopes['ws:ws-1'].skills.length >= 4)
const normalized = normalizeLedger({ scopes: { bad: null, ok: { skills: [{ name: 'x', summary: 'y', uses: '3' }, { name: 'x', summary: 'duplicate' }] } } })
ok('normalizeLedger drops bad scopes/duplicates and keeps valid entries', Object.keys(normalized.scopes).length === 1 && normalized.scopes.ok.skills.length === 1 && normalized.scopes.ok.skills[0].uses === 3)

console.log(`verify-skills: ${checked} checks passed`)
fs.rmSync(tmp, { recursive: true, force: true })
