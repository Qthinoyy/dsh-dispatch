/**
 * Proactive compaction policy: fold idle history before the host's own pressure
 * threshold. The dispatcher is compacted after a turn ends; reopened branches
 * are compacted while idle before their queued continuation starts.
 *
 * Pure helpers (no host imports) so the decision logic is cheap and testable.
 */

export const DEFAULT_COMPACT_RATIO = 0.6
export const DEFAULT_COMPACT_COOLDOWN_SECONDS = 60

/** `proactiveCompact: 'off'` disables both dispatcher and branch triggers. */
export function proactiveCompactOn(config) {
  try {
    return !config || config.proactiveCompact !== 'off'
  } catch {
    return false
  }
}

/** Pressure ratio (0.2–0.95, default 0.6) applied to both trigger points. */
export function compactRatio(config) {
  const raw = config && config.compactRatio !== undefined && config.compactRatio !== null
    ? config.compactRatio
    : DEFAULT_COMPACT_RATIO
  const value = Number(raw)
  if (!Number.isFinite(value)) return DEFAULT_COMPACT_RATIO
  return Math.min(0.95, Math.max(0.2, value))
}

/** Per-session minimum gap between compaction attempts (seconds, default 60). */
export function compactCooldownMs(config) {
  const raw = config && config.compactCooldownSeconds !== undefined && config.compactCooldownSeconds !== null
    ? config.compactCooldownSeconds
    : DEFAULT_COMPACT_COOLDOWN_SECONDS
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return DEFAULT_COMPACT_COOLDOWN_SECONDS * 1000
  return Math.min(86400, value) * 1000
}

/**
 * Decide from a token-meter context pressure snapshot whether the session is
 * already above the proactive ratio. Missing or nonsensical values never
 * trigger compaction.
 */
export function shouldProactivelyCompact(pressure, ratio) {
  try {
    if (!pressure || typeof pressure !== 'object') return false
    const tokens = Number(pressure.pressureTokens)
    const contextWindow = Number(pressure.contextWindow)
    const threshold = Number(ratio)
    if (!Number.isFinite(tokens) || !Number.isFinite(contextWindow) || !Number.isFinite(threshold)) return false
    if (tokens <= 0 || contextWindow <= 0 || threshold <= 0) return false
    return tokens / contextWindow >= threshold
  } catch {
    return false
  }
}
