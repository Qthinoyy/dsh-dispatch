/**
 * Durable state: one JSON file under $DSH_HOME/storages/dsh-dispatch.
 * The file is the source of truth: reads verify size and shape, a corrupt file
 * is quarantined instead of being overwritten, and every mutation re-reads disk
 * so a second host process cannot be silently overwritten by a stale cache.
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const dir = path.join(home, 'storages', 'dsh-dispatch')
const file = path.join(dir, 'state.json')
const MAX_BYTES = 1024 * 1024

let cache
let cacheStamp

export function statePath() {
  return file
}

function empty() {
  return { modes: {}, dispatches: {} }
}

function valid(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalize(value) {
  if (!valid(value)) return empty()
  if (!valid(value.modes)) value.modes = {}
  if (!valid(value.dispatches)) value.dispatches = {}
  return value
}

function quarantine() {
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    fs.renameSync(file, `${file}.corrupt-${stamp}`)
  } catch {
    // A file that cannot be moved stays where it is; the next write replaces it.
  }
}

function load() {
  let stamp
  try {
    const stat = fs.statSync(file)
    stamp = `${stat.mtimeMs}:${stat.size}`
    if (stat.size > MAX_BYTES) {
      quarantine()
      return empty()
    }
  } catch (error) {
    if (error && error.code === 'ENOENT') return empty()
    return empty()
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!valid(parsed)) {
      quarantine()
      return empty()
    }
    cacheStamp = stamp
    return normalize(parsed)
  } catch {
    quarantine()
    return empty()
  }
}

export function readState() {
  if (cache !== undefined && cacheStamp !== undefined) {
    try {
      const stat = fs.statSync(file)
      if (`${stat.mtimeMs}:${stat.size}` === cacheStamp) return cache
    } catch {
      // fall through to a reload
    }
  }
  cache = load()
  return cache
}

export function mutateState(change) {
  const state = load()
  const result = change(state)
  write(state)
  cache = state
  return result
}

function write(state) {
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
    fs.renameSync(tmp, file)
    const stat = fs.statSync(file)
    cacheStamp = `${stat.mtimeMs}:${stat.size}`
  } finally {
    try {
      fs.unlinkSync(tmp)
    } catch {
      // The rename already consumed it, or the write never happened.
    }
  }
}
