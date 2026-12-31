/**
 * Self-growth capability ledger for dispatched branches.
 *
 * A branch may report reusable methods / scripts / pitfalls in result.json's
 * `skills` array. `dispatch_collect` harvests valid entries into a per-workspace
 * ledger; new branches receive a small, relevance-filtered selection injected
 * into their task brief. Everything here is best-effort: malformed entries are
 * skipped, a corrupt ledger is quarantined and recreated, and a missing or
 * unwritable ledger never blocks dispatch/collect.
 */
import fs from 'node:fs'
import path from 'node:path'

export const SKILL_KINDS = ['method', 'skill', 'script', 'template', 'pitfall', 'check']
const KIND_SET = new Set(SKILL_KINDS)
const MAX_TEXT = 240
const MAX_NAME = 48
const MAX_WHEN = 160
const MAX_EVIDENCE = 200
const MAX_TAGS = 5
const MAX_TAG = 24
const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'into', 'onto', 'not', 'are', 'was', 'were', 'will', 'would', 'should', 'can', 'could', 'have', 'has', 'had', 'but', 'all', 'any', 'task', 'branch', 'result', 'json', 'done', 'partial', 'blocked', 'open', 'true', 'false', 'null',
])

function canonicalPath(target) {
  try {
    return fs.realpathSync.native(target)
  } catch {
    return path.resolve(String(target || ''))
  }
}

function isInside(base, target) {
  const relative = path.relative(base, target)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function cleanText(value, max) {
  const text = String(value === undefined || value === null ? '' : value).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  const chars = [...text]
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : text
}

function finiteNumber(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function normalizeKind(value) {
  const kind = String(value || '').trim().toLowerCase()
  return KIND_SET.has(kind) ? kind : 'method'
}

function normalizeTags(value) {
  const raw = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(/[,，、;；]/g) : [])
  const tags = []
  const seen = new Set()
  for (const item of raw) {
    const tag = cleanText(item, MAX_TAG)
    if (!tag) continue
    const key = tag.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    tags.push(tag)
    if (tags.length >= MAX_TAGS) break
  }
  return tags
}

function safeName(value) {
  return cleanText(value, MAX_NAME).replace(/^[\s\-*•]+/, '').trim()
}

export function emptySkillLedger() {
  return { version: 1, scopes: {} }
}

/** Workspace-scoped key: a workspace id when known, else the canonical cwd. */
export function scopeKeyFor({ workspaceId, groupWorkspaceId, cwd } = {}) {
  if (typeof workspaceId === 'string' && workspaceId.trim() !== '') return `ws:${workspaceId}`
  if (typeof groupWorkspaceId === 'string' && groupWorkspaceId.trim() !== '') return `ws:${groupWorkspaceId}`
  return `cwd:${canonicalPath(cwd)}`
}

/**
 * Validate one raw skill (string or object) reported by a branch.
 * Returns { ok: true, skill } or { ok: false, reason }.
 */
export function normalizeSkill(raw, context = {}) {
  const cwd = typeof context.cwd === 'string' && context.cwd !== '' ? canonicalPath(context.cwd) : ''
  let name = ''
  let kind = 'method'
  let summary = ''
  let when = ''
  let evidence = ''
  let tags = []
  let rawPath

  if (typeof raw === 'string') {
    summary = cleanText(raw, MAX_TEXT)
    name = safeName(summary.split(/[：:。.;；,，\n]/)[0])
  } else if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    kind = normalizeKind(raw.kind ?? raw.type ?? raw.category)
    summary = cleanText(raw.summary ?? raw.capability ?? raw.description ?? raw.use ?? '', MAX_TEXT)
    when = cleanText(raw.when ?? raw.whenToUse ?? raw.trigger ?? raw.when_to_use ?? '', MAX_WHEN)
    evidence = cleanText(raw.evidence ?? raw.verifiedBy ?? raw.verified_by ?? raw.proof ?? '', MAX_EVIDENCE)
    tags = normalizeTags(raw.tags ?? raw.keywords ?? raw.labels)
    name = safeName(raw.name ?? raw.id ?? raw.title ?? '')
    rawPath = raw.path ?? raw.artifact ?? raw.file
  } else {
    return { ok: false, reason: 'not-object-or-string' }
  }

  if (!summary && !when) return { ok: false, reason: 'empty' }
  if (!summary) summary = when
  if (!name) name = safeName(summary.split(/[：:。.;；,，\n]/)[0])
  if (!name) name = safeName(summary)

  let storedPath
  if (typeof rawPath === 'string' && rawPath.trim() !== '' && cwd !== '') {
    const relative = rawPath.trim().replace(/\\/g, '/')
    if (!path.isAbsolute(relative) && relative.split('/').includes('..') === false) {
      const candidate = path.resolve(cwd, relative)
      try {
        if (isInside(cwd, candidate)) {
          const real = fs.realpathSync.native(candidate)
          const base = fs.realpathSync.native(cwd)
          if (isInside(base, real)) {
            const stat = fs.statSync(real)
            if (stat.isFile() && stat.size <= MAX_ARTIFACT_BYTES) {
              storedPath = path.relative(base, real).split(path.sep).join('/')
            }
          }
        }
      } catch {
        // The artifact is optional; an unverifiable path is dropped, not the method.
      }
    }
  }

  const now = finiteNumber(context.now, Date.now())
  const skill = {
    name: cleanText(name, MAX_NAME),
    kind,
    summary: cleanText(summary, MAX_TEXT),
    when: cleanText(when, MAX_WHEN),
    tags,
    evidence: cleanText(evidence, MAX_EVIDENCE),
    ...(storedPath ? { path: storedPath } : {}),
    ...(cwd ? { cwd } : {}),
    source: {
      ...(typeof context.dispatchId === 'string' && context.dispatchId ? { dispatchId: context.dispatchId } : {}),
      ...(typeof context.branch === 'string' && context.branch ? { branch: context.branch } : {}),
    },
    createdAt: now,
    updatedAt: now,
    uses: 0,
  }
  return { ok: true, skill }
}

/** Normalize whatever was read from disk into a usable ledger (never throws). */
export function normalizeLedger(raw) {
  const ledger = emptySkillLedger()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return ledger
  const scopes = raw.scopes !== null && typeof raw.scopes === 'object' && !Array.isArray(raw.scopes) ? raw.scopes : {}
  for (const [scope, bucket] of Object.entries(scopes)) {
    if (bucket === null || typeof bucket !== 'object' || Array.isArray(bucket)) continue
    const skills = []
    const seen = new Set()
    for (const item of Array.isArray(bucket.skills) ? bucket.skills : []) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
      const name = safeName(item.name)
      const summary = cleanText(item.summary, MAX_TEXT)
      if (!name || !summary) continue
      const key = name.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      skills.push({
        name,
        kind: normalizeKind(item.kind),
        summary,
        when: cleanText(item.when, MAX_WHEN),
        tags: normalizeTags(item.tags),
        evidence: cleanText(item.evidence, MAX_EVIDENCE),
        ...(typeof item.path === 'string' && item.path ? { path: item.path } : {}),
        ...(typeof item.cwd === 'string' && item.cwd ? { cwd: item.cwd } : {}),
        ...(item.source !== null && typeof item.source === 'object' && !Array.isArray(item.source) ? { source: item.source } : {}),
        createdAt: finiteNumber(item.createdAt, 0),
        updatedAt: finiteNumber(item.updatedAt, 0),
        uses: Math.max(0, Math.floor(finiteNumber(item.uses, 0))),
      })
    }
    ledger.scopes[scope] = {
      updatedAt: finiteNumber(bucket.updatedAt, 0),
      skills,
    }
  }
  return ledger
}

function pruneScope(skills, now, ttlDays) {
  const expiry = now - Math.max(1, ttlDays) * 24 * 3600 * 1000
  return skills.filter(item => item.updatedAt === 0 ? false : item.updatedAt >= expiry)
}

function trimScope(skills, maxPerScope) {
  if (skills.length <= maxPerScope) return skills
  const ranked = skills.slice().sort((left, right) => (right.uses - left.uses) || (right.updatedAt - left.updatedAt))
  const keep = new Set(ranked.slice(0, maxPerScope).map(item => item.name.toLowerCase()))
  return skills.filter(item => keep.has(item.name.toLowerCase()))
}

/**
 * Harvest `result.skills` from rows (rows shaped like buildReport rows).
 * Only done branches with unchanged targets and a valid result.json report
 * into the ledger. Same-name entries are updated in place (self-healing by
 * re-report), and per-scope TTL/count bounds keep the ledger small.
 */
export function harvestSkills(ledgerInput, rows, options = {}) {
  const ledger = normalizeLedger(ledgerInput)
  const dispatch = options.dispatch || {}
  const scope = options.scope || scopeKeyFor(dispatch)
  const now = finiteNumber(options.now, Date.now())
  const maxPerScope = Math.min(2000, Math.max(1, Math.floor(finiteNumber(options.maxPerScope, 200))))
  const ttlDays = Math.min(3650, Math.max(1, finiteNumber(options.ttlDays, 90)))
  const bucket = ledger.scopes[scope] || { updatedAt: now, skills: [] }
  let list = pruneScope(bucket.skills, now, ttlDays)
  let added = 0
  let updated = 0
  let unchanged = 0
  let skipped = 0
  const learned = []

  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue
    const result = row.result
    if (result === null || typeof result !== 'object' || Array.isArray(result)) continue
    if (row.status === 'failed' || row.status === 'cancelled' || row.status === 'queued') continue
    if (result.status !== 'done' || result.target === 'changed' || result.target === 'aborted') continue
    const rawSkills = Array.isArray(result.skills)
      ? result.skills
      : (typeof result.skills === 'string' && result.skills.trim() !== '' ? [result.skills] : [])
    for (const raw of rawSkills.slice(0, 8)) {
      const normalized = normalizeSkill(raw, {
        cwd: dispatch.cwd,
        dispatchId: dispatch.id,
        branch: typeof row.branch === 'string' ? row.branch : '',
        now,
      })
      if (!normalized.ok) {
        skipped += 1
        continue
      }
      const skill = normalized.skill
      const existing = list.find(item => item.name.toLowerCase() === skill.name.toLowerCase())
      if (existing === undefined) {
        list.push(skill)
        added += 1
        learned.push(skill)
        continue
      }
      let changed = false
      for (const key of ['kind', 'summary', 'when', 'evidence']) {
        if (skill[key] && existing[key] !== skill[key]) {
          existing[key] = skill[key]
          changed = true
        }
      }
      if (skill.path && existing.path !== skill.path) {
        existing.path = skill.path
        changed = true
      }
      if (skill.cwd && existing.cwd !== skill.cwd) {
        existing.cwd = skill.cwd
        changed = true
      }
      if (skill.tags.length > 0 && JSON.stringify(existing.tags) !== JSON.stringify(skill.tags)) {
        existing.tags = skill.tags
        changed = true
      }
      existing.source = skill.source
      existing.updatedAt = now
      if (changed) {
        updated += 1
        learned.push(existing)
      } else {
        unchanged += 1
      }
    }
  }

  list = trimScope(list, maxPerScope)
  ledger.scopes[scope] = { updatedAt: now, skills: list }
  return {
    ledger,
    scope,
    added,
    updated,
    unchanged,
    skipped,
    learned,
    scopeTotal: list.length,
  }
}

function tokenize(text) {
  const lower = String(text || '').toLowerCase()
  const tokens = new Set()
  for (const match of lower.matchAll(/[a-z0-9][a-z0-9_-]{1,}/g)) {
    const token = match[0]
    if (token.length >= 2 && !STOP_WORDS.has(token)) tokens.add(token)
  }
  for (const match of lower.matchAll(/[\u3400-\u9fff]+/g)) {
    const run = [...match[0]]
    for (let index = 0; index < run.length; index += 1) {
      if (run.length === 1) {
        tokens.add(run[index])
      } else if (index + 1 < run.length) {
        tokens.add(run[index] + run[index + 1])
      }
    }
  }
  return tokens
}

export function artifactOf(skill) {
  if (!skill || typeof skill.path !== 'string' || skill.path === '') return undefined
  if (typeof skill.cwd !== 'string' || skill.cwd === '') return undefined
  try {
    const base = fs.realpathSync.native(skill.cwd)
    const candidate = path.resolve(base, skill.path)
    if (!isInside(base, candidate)) return undefined
    const real = fs.realpathSync.native(candidate)
    if (!isInside(base, real)) return undefined
    return fs.statSync(real).isFile() ? real : undefined
  } catch {
    return undefined
  }
}

/**
 * Pick at most `limit` relevant skills for a task query. Empty query lists
 * most-used/recent entries (used by the `/dispatch skills` viewer).
 */
export function selectSkills(ledgerInput, options = {}) {
  const ledger = normalizeLedger(ledgerInput)
  const scope = typeof options.scope === 'string' ? options.scope : ''
  const limit = Math.min(50, Math.max(0, Math.floor(finiteNumber(options.limit, 5))))
  if (limit === 0) return []
  const now = finiteNumber(options.now, Date.now())
  const ttlDays = Math.min(3650, Math.max(1, finiteNumber(options.ttlDays, 90)))
  const bucket = ledger.scopes[scope]
  if (!bucket) return []
  const entries = pruneScope(bucket.skills, now, ttlDays)
  const query = cleanText(options.query, 2000)
  const cwd = typeof options.cwd === 'string' && options.cwd !== '' ? canonicalPath(options.cwd) : ''
  const queryTokens = tokenize(query)
  const ranked = []
  for (const skill of entries) {
    let score = 0
    if (queryTokens.size > 0) {
      const strong = tokenize(`${skill.name} ${skill.kind} ${(skill.tags || []).join(' ')}`)
      const weak = tokenize(`${skill.when} ${skill.summary} ${skill.evidence}`)
      for (const token of queryTokens) {
        if (strong.has(token)) score += 3
        else if (weak.has(token)) score += 1
      }
      if (score > 0 && cwd && typeof skill.cwd === 'string' && skill.cwd !== '') {
        const skillCwd = canonicalPath(skill.cwd)
        if (skillCwd === cwd) score += 2
        else if (isInside(skillCwd, cwd) || isInside(cwd, skillCwd)) score += 1
      }
      if (score <= 0) continue
    }
    ranked.push({ skill, score })
  }
  ranked.sort((left, right) => (right.score - left.score)
    || (right.skill.uses - left.skill.uses)
    || (right.skill.updatedAt - left.skill.updatedAt))
  return ranked.slice(0, limit).map(item => ({ ...item.skill, artifact: artifactOf(item.skill), score: item.score }))
}

/** Increment reference counters for skills actually injected into a branch brief. */
export function bumpSkillUses(ledgerInput, scope, names, now = Date.now()) {
  const ledger = normalizeLedger(ledgerInput)
  const bucket = ledger.scopes[scope]
  if (!bucket) return { ledger, changed: 0 }
  const wanted = new Set((Array.isArray(names) ? names : []).map(name => String(name).toLowerCase()))
  let changed = 0
  for (const skill of bucket.skills) {
    if (!wanted.has(skill.name.toLowerCase())) continue
    skill.uses += 1
    skill.lastUsedAt = now
    changed += 1
  }
  bucket.updatedAt = now
  return { ledger, changed }
}

/** Read the ledger; a corrupt or oversized file is quarantined and replaced by an empty ledger. */
export function loadSkillLedger(file) {
  if (typeof file !== 'string' || file === '') return emptySkillLedger()
  try {
    const stat = fs.statSync(file)
    if (stat.size > MAX_ARTIFACT_BYTES) throw new Error('ledger too large')
    const text = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad ledger root')
    return normalizeLedger(parsed)
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptySkillLedger()
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      fs.renameSync(file, `${file}.corrupt-${stamp}`)
    } catch {
      // If it cannot be moved, the next save overwrites it.
    }
    return emptySkillLedger()
  }
}

/** Persist the ledger with a temp-file + rename; returns false (never throws) on failure. */
export function saveSkillLedger(file, ledger) {
  if (typeof file !== 'string' || file === '') return false
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    try {
      fs.writeFileSync(tmp, JSON.stringify(normalizeLedger(ledger), null, 2), 'utf8')
      fs.renameSync(tmp, file)
    } finally {
      try {
        fs.unlinkSync(tmp)
      } catch {
        // Renamed already, or the write never happened.
      }
    }
    return true
  } catch {
    return false
  }
}
