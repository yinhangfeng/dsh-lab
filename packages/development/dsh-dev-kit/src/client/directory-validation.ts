import type { CheckoutTracking, Coverage } from '../types.js'
import type { ClientDirectorySummary, ClientSnapshot } from './directory-types.ts'

export function validSummary(value: unknown, sessionId: string): value is ClientDirectorySummary {
  return (
    record(value) &&
    value.schemaVersion === 1 &&
    value.sessionId === sessionId &&
    typeof value.state === 'string' &&
    ['loading', 'ready', 'unavailable'].includes(value.state) &&
    typeof value.revision === 'string' &&
    [value.workspaceRoot, value.currentCwd, value.checkoutRoot].every((path) => path === null || validPath(path)) &&
    (value.recent === undefined ||
      (Array.isArray(value.recent) &&
        value.recent.length <= CLIENT_LIMITS.recent &&
        value.recent.every(
          (row) =>
            record(row) &&
            validPath(row.path) &&
            validWriteTime(row.lastTime) &&
            typeof row.repo === 'string' &&
            (row.branch === null || typeof row.branch === 'string') &&
            (row.written === undefined || row.written === true),
        )))
  )
}

export const CLIENT_LIMITS = {
  seats: 8,
  agents: 128,
  directories: 4096,
  recent: 32,
  history: 10000,
  bytes: 8 * 1024 * 1024,
} as const
export function validWriteTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 8_640_000_000_000_000
}
export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
export function validPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.length > 0 &&
    path.length <= 32768 &&
    !/[\0\r\n]/.test(path) &&
    !path.includes('://') &&
    (path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\'))
  )
}
export function validCoverage(value: unknown): value is Coverage {
  return (
    record(value) &&
    typeof value.status === 'string' &&
    ['complete', 'partial', 'start-only', 'unavailable'].includes(value.status) &&
    ['throughSeq', 'sourceThroughSeq', 'inheritedEventCount', 'unknownExecutions', 'unresolvedPaths'].every((key) =>
      Number.isSafeInteger(value[key]),
    ) &&
    typeof value.truncated === 'boolean' &&
    Array.isArray(value.notes) &&
    value.notes.every((note) => typeof note === 'string')
  )
}
export function validTracking(tracking: unknown): tracking is CheckoutTracking | undefined {
  if (tracking === undefined) return true
  if (!record(tracking) || typeof tracking.state !== 'string') return false
  if (['unknown', 'no-upstream', 'detached', 'unborn'].includes(tracking.state))
    return tracking.ahead === undefined && tracking.behind === undefined
  if (
    !['synced', 'ahead', 'behind', 'diverged'].includes(tracking.state) ||
    typeof tracking.ahead !== 'number' ||
    !Number.isSafeInteger(tracking.ahead) ||
    tracking.ahead < 0 ||
    typeof tracking.behind !== 'number' ||
    !Number.isSafeInteger(tracking.behind) ||
    tracking.behind < 0
  )
    return false
  return (
    tracking.state ===
    (tracking.ahead ? (tracking.behind ? 'diverged' : 'ahead') : tracking.behind ? 'behind' : 'synced')
  )
}

/** Keep the previous client acceptance rules without claiming unchecked Host fields are present. */
export function validSnapshot(value: unknown, sessionId: string): value is ClientSnapshot {
  if (
    !record(value) ||
    value.schemaVersion !== 1 ||
    value.sessionId !== sessionId ||
    typeof value.revision !== 'string' ||
    !(value.workspaceRoot === null || validPath(value.workspaceRoot)) ||
    !validCoverage(value.coverage) ||
    !Array.isArray(value.agents) ||
    value.agents.length > CLIENT_LIMITS.agents
  )
    return false
  let directories = 0,
    history = 0
  const owners = new Set<string>()
  for (const agent of value.agents as unknown[]) {
    if (
      !record(agent) ||
      typeof agent.sessionId !== 'string' ||
      owners.has(agent.sessionId) ||
      typeof agent.label !== 'string' ||
      typeof agent.relation !== 'string' ||
      !['seat', 'subagent', 'teammate'].includes(agent.relation) ||
      !validCoverage(agent.coverage) ||
      (agent.lastActivityTime !== undefined &&
        (typeof agent.lastActivityTime !== 'number' ||
          !Number.isFinite(agent.lastActivityTime) ||
          agent.lastActivityTime < 0)) ||
      (agent.writtenWorkspace !== undefined && !validPath(agent.writtenWorkspace)) ||
      (agent.writtenWorkspaceAt !== undefined &&
        (!validPath(agent.writtenWorkspace) || !validWriteTime(agent.writtenWorkspaceAt))) ||
      !(agent.currentCwd === null || validPath(agent.currentCwd)) ||
      !Array.isArray(agent.directories) ||
      !Array.isArray(agent.history) ||
      !Array.isArray(agent.latestDirectoryIds) ||
      !Array.isArray(agent.unresolvedPaths)
    )
      return false
    owners.add(agent.sessionId)
    directories += agent.directories.length
    history += agent.history.length
    if (directories > CLIENT_LIMITS.directories || history > CLIENT_LIMITS.history) return false
    const ids = new Set<string>()
    for (const directory of agent.directories as unknown[]) {
      if (
        !record(directory) ||
        typeof directory.id !== 'string' ||
        ids.has(directory.id) ||
        typeof directory.repo !== 'string' ||
        !(directory.branch === null || typeof directory.branch === 'string') ||
        !validPath(directory.path) ||
        (directory.lastTime !== undefined && !Number.isFinite(directory.lastTime)) ||
        (directory.written !== undefined && directory.written !== true) ||
        (directory.lastWrittenAt !== undefined &&
          (directory.written !== true || !validWriteTime(directory.lastWrittenAt))) ||
        typeof directory.kind !== 'string' ||
        !['primary', 'worktree', 'submodule'].includes(directory.kind) ||
        typeof directory.presence !== 'string' ||
        !['present', 'removed', 'inaccessible', 'unresolved'].includes(directory.presence)
      )
        return false
      ids.add(directory.id)
    }
    const intervals = new Set<string>()
    for (const interval of agent.history as unknown[]) {
      if (
        !record(interval) ||
        typeof interval.id !== 'string' ||
        intervals.has(interval.id) ||
        !Array.isArray(interval.directoryIds) ||
        interval.directoryIds.length === 0 ||
        interval.directoryIds.some((id) => typeof id !== 'string' || !ids.has(id)) ||
        !Number.isSafeInteger(interval.sourceSeq) ||
        !Number.isSafeInteger(interval.lastSourceSeq) ||
        !Number.isFinite(interval.time) ||
        !Number.isFinite(interval.lastTime) ||
        !Array.isArray(interval.evidence) ||
        interval.evidence.some((item) => typeof item !== 'string')
      )
        return false
      intervals.add(interval.id)
    }
    if (agent.latestDirectoryIds.some((id) => typeof id !== 'string' || !ids.has(id))) return false
    if (agent.unresolvedPaths.some((item) => !record(item) || typeof item.path !== 'string')) return false
  }
  if (value.gitStatus !== undefined) {
    if (!record(value.gitStatus) || Object.keys(value.gitStatus).length > CLIENT_LIMITS.directories) return false
    for (const [path, status] of Object.entries(value.gitStatus)) {
      if (
        !validPath(path) ||
        !record(status) ||
        typeof status.state !== 'string' ||
        !['clean', 'dirty', 'unknown', 'non-git'].includes(status.state) ||
        typeof status.checkedAt !== 'number' ||
        !Number.isFinite(status.checkedAt) ||
        status.checkedAt < 0 ||
        (status.stale !== undefined && status.stale !== true) ||
        !validTracking(status.tracking)
      )
        return false
    }
  }
  return true
}
