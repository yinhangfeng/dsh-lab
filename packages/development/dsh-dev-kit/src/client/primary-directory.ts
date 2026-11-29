/**
 * Which directory the strip speaks for.
 *
 * The order is a fixed rule, not a guess with a hidden tie-break: a lock the operator
 * set wins, then the directory the seat's shell actually stands in, then the checkout
 * this task confirmed writes to, then the last directory any Agent touched, then the
 * recent-activity order. Every input is already-published snapshot data.
 */
import {
  agentActivityTime,
  aggregateRecentDirectories,
  checkoutKey,
  compareText,
  currentCwdTargets,
  pathKey,
} from './directory-model.ts'
import type { ClientAgent, ClientSnapshot, DirectoryRow } from './directory-types.ts'

export type PrimaryReason = 'locked' | 'cwd' | 'written' | 'latest' | 'recent' | 'workspace'

export interface PrimaryDirectory {
  row: DirectoryRow
  /** Why this row leads; presentation never shows it, tests and diagnostics rely on it. */
  reason: PrimaryReason
}

export interface LockResolution {
  /** The locked path resolved to a checkout this snapshot still reports. */
  locked?: DirectoryRow
  /** A lock exists but no row matches it any more (checkout removed or moved). */
  stale: boolean
}

/** Seat first, then the most recently active Agent: the seat owns the Session's own shell. */
function orderedAgents(snapshot: ClientSnapshot): ClientAgent[] {
  return [...snapshot.agents].sort(
    (a, b) =>
      Number(b.sessionId === snapshot.sessionId) - Number(a.sessionId === snapshot.sessionId) ||
      agentActivityTime(b) - agentActivityTime(a) ||
      compareText(a.sessionId, b.sessionId),
  )
}

/**
 * Match the operator's pin against the rows this snapshot reports. A path the
 * snapshot no longer reports is stale rather than silently retargeted.
 */
export function resolveLock(rows: readonly DirectoryRow[], lockedPath: string | null | undefined): LockResolution {
  const key = pathKey(lockedPath)
  if (!key) return { stale: false }
  const row = rows.find((candidate) => pathKey(candidate.path) === key)
  return row ? { locked: row, stale: false } : { stale: true }
}

/**
 * The workspace root as a checkout, when it is one.
 *
 * `aggregateRecentDirectories` drops the workspace root so the list never repeats the
 * bucket header. A Session whose whole life stayed in the workspace root therefore has
 * no rows at all, even though that directory is a real checkout with a branch — which
 * is exactly the case where the reader most needs to see one.
 */
function workspaceCheckout(snapshot: ClientSnapshot): DirectoryRow | undefined {
  const root = pathKey(snapshot.workspaceRoot)
  if (!root) return undefined
  for (const agent of snapshot.agents) {
    for (const directory of agent.directories) {
      if (pathKey(directory.path) !== root || directory.presence !== 'present') continue
      return {
        ...directory,
        key: checkoutKey(directory),
        lastTime:
          typeof directory.lastTime === 'number' && Number.isFinite(directory.lastTime) ? directory.lastTime : 0,
        newestSessionId: agent.sessionId,
        markerAgents: [],
        startOnly: agent.coverage.status === 'start-only',
      }
    }
  }
  return undefined
}

function mostRecentlyWritten(rows: readonly DirectoryRow[]): DirectoryRow | undefined {
  let best: DirectoryRow | undefined
  for (const row of rows) {
    // Absence of write evidence is unknown, never a weaker confirmation.
    if (row.written !== true) continue
    const at = Number.isFinite(row.lastWrittenAt) ? (row.lastWrittenAt as number) : 0
    const current = Number.isFinite(best?.lastWrittenAt) ? (best?.lastWrittenAt as number) : 0
    if (!best || at > current) best = row
  }
  return best
}

/**
 * The leading row for this Session, or undefined when the snapshot has no checkout
 * row yet. The workspace root is excluded by `aggregateRecentDirectories`, so the
 * strip never claims a repository identity for a plain bucket.
 */
export function primaryDirectory(
  snapshot: ClientSnapshot | undefined,
  lockedPath: string | null | undefined,
  options: { workspaceOnly?: boolean } = {},
): PrimaryDirectory | undefined {
  if (!snapshot) return undefined
  const rows = aggregateRecentDirectories(snapshot, options)
  const workspace = workspaceCheckout(snapshot)
  // A pin may name the workspace root, which is not one of the recent rows.
  const candidates = workspace ? [...rows, workspace] : rows
  const lock = resolveLock(candidates, lockedPath)
  if (lock.locked) return { row: lock.locked, reason: 'locked' }
  if (!rows.length) return workspace ? { row: workspace, reason: 'workspace' } : undefined

  // Only the seat owns this Session's shell: a child's directory is evidence, not its cwd.
  const seat = snapshot.agents.find((agent) => agent.sessionId === snapshot.sessionId)
  const target = seat ? currentCwdTargets(snapshot).get(seat.sessionId) : undefined
  // `workspace` means the shell sits outside every known checkout: no repository claim.
  if (target && target !== 'workspace') {
    const row = rows.find((candidate) => candidate.key === target)
    if (row) return { row, reason: 'cwd' }
  }
  const agents = orderedAgents(snapshot)

  const written = mostRecentlyWritten(rows)
  if (written) return { row: written, reason: 'written' }

  for (const agent of agents) {
    for (const id of agent.latestDirectoryIds) {
      const row = rows.find((candidate) => candidate.id === id)
      if (row) return { row, reason: 'latest' }
    }
  }

  // aggregateRecentDirectories already orders by last confirmed activity, newest first.
  return { row: rows[0]!, reason: 'recent' }
}
