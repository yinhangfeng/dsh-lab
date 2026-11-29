/** Cross-worktree lease for the shared 3090 preview. Importing never touches the Host. */
import { closeSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_TTL_MS = 30 * 60_000
export const DEFAULT_WAIT_MS = 10 * 60_000

/** One lock file per preview profile, outside the repository so every worktree shares it. */
export function lockPath(profile, directory = tmpdir()) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(profile)) throw new Error('unsafe test profile name')
  return join(directory, `dsh-lab-preview-${profile}.lock`)
}

/** Read the current holder without mutating anything. */
export function readLock(path, now = Date.now()) {
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    return { corrupt: true, path, expiresAt: 0 }
  }
  return { ...value, path, expired: now >= Number(value.expiresAt) }
}

export function describeLock(lock) {
  if (!lock) return 'free'
  if (lock.corrupt) return 'unreadable lock file (treat as stale)'
  const state = lock.expired ? 'expired' : 'held'
  const forced = lock.forced ? ' (forced)' : ''
  return `${state}${forced} by ${lock.worktree} — ${lock.reason}; expires ${new Date(lock.expiresAt).toISOString()}`
}

function write(path, value, { exclusive = true } = {}) {
  const handle = openSync(path, exclusive ? 'wx' : 'w')
  try {
    writeSync(handle, JSON.stringify(value, null, 2))
  } finally {
    closeSync(handle)
  }
}

/**
 * Acquire or refresh the preview lease.
 * @param options - profile, worktree, reason, ttl/wait budgets, and the user-approved force switch.
 */
export async function acquireLock(options) {
  const {
    profile,
    worktree,
    reason,
    ttlMs = DEFAULT_TTL_MS,
    waitMs = 0,
    force = false,
    allowForce = false,
    now = () => Date.now(),
    sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
    directory = tmpdir(),
  } = options
  const path = lockPath(profile, directory)
  const deadline = now() + waitMs
  let announced = false
  for (;;) {
    const at = now()
    const current = readLock(path, at)
    if (current === null || current.expired || current.corrupt) {
      if (current !== null) rmSync(path, { force: true })
      write(path, { pid: process.pid, worktree, reason, acquiredAt: at, expiresAt: at + ttlMs })
      return { path, refreshed: false, forcedFrom: null }
    }
    if (current.worktree === worktree) {
      write(path, { ...current, reason, expiresAt: at + ttlMs }, { exclusive: false })
      return { path, refreshed: true, forcedFrom: null }
    }
    if (force) {
      if (!allowForce) throw new Error('refusing --force without DSH_PREVIEW_FORCE_LOCK=1 and explicit user approval')
      rmSync(path, { force: true })
      write(path, {
        pid: process.pid,
        worktree,
        reason,
        acquiredAt: at,
        expiresAt: at + ttlMs,
        forced: true,
        forcedFrom: current,
      })
      return { path, refreshed: false, forcedFrom: current }
    }
    if (now() >= deadline) throw new Error(`preview lock ${describeLock(current)}`)
    if (!announced) {
      console.error(`waiting for preview lock ${describeLock(current)}`)
      announced = true
    }
    await sleep(Math.min(5_000, Math.max(0, deadline - now())))
  }
}

/** Extend a lease this worktree already holds; used by every mutating command. */
export function refreshLock({ profile, worktree, ttlMs = DEFAULT_TTL_MS, directory = tmpdir(), now = Date.now() }) {
  const path = lockPath(profile, directory)
  const current = readLock(path, now)
  if (!current || current.expired || current.corrupt)
    throw new Error('no active preview lock; run `local:instance lock --reason ...` first')
  if (current.worktree !== worktree)
    throw new Error(`preview lock ${describeLock(current)}; wait or ask the user before forcing it`)
  write(path, { ...current, expiresAt: now + ttlMs }, { exclusive: false })
  return path
}

/** Release only this worktree's lease. */
export function releaseLock({ profile, worktree, directory = tmpdir() }) {
  const path = lockPath(profile, directory)
  const current = readLock(path)
  if (!current) return false
  if (!current.corrupt && current.worktree !== worktree)
    throw new Error(`preview lock ${describeLock(current)}; refusing to release another worktree's lease`)
  rmSync(path, { force: true })
  return true
}

/** True when the file exists at all, for status output. */
export function lockExists(path) {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}
