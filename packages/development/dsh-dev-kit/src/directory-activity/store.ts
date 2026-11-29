import type { KvUnit } from '@deepseek-ai/dsh-storage'
import type { AgentDirectories } from '../types.js'
import type { ActivityState } from './activity.js'
import { record, validWriteTime } from './adapters.js'
import { stableId } from './git.js'

export interface StoredActivity {
  schemaVersion: 1
  state: ActivityState
  view?: AgentDirectories
  /** Raw state.throughSeq is separate from the last materialized index cut. */
  materializedThroughSeq?: number
  /** Binding to non-replayable source identity; absent in legacy schema1 indexes. */
  sourceHeaderKey?: string
}
function validStored(candidate: unknown): candidate is StoredActivity {
  const value = record(candidate),
    state = record(value.state)
  const int = (n: unknown, min = 0) => Number.isSafeInteger(n) && (n as number) >= min
  const path = (n: unknown) => typeof n === 'string' && n.length <= 16_384 && !n.includes('\0')
  const validPaths = (paths: unknown) =>
    Array.isArray(paths) &&
    paths.length <= 1024 &&
    paths.every((use) => {
      const item = record(use)
      return (
        path(item.path) &&
        path(item.inputPath) &&
        (item.written === undefined || item.written === true) &&
        (item.identityOmitted === undefined || item.identityOmitted === true) &&
        (item.writtenAt === undefined || (item.written === true && validWriteTime(item.writtenAt))) &&
        ['cwd-change', 'execution-directory', 'file-path', 'shell-literal', 'provider-start'].includes(
          item.evidence as string,
        )
      )
    })
  if (
    value.schemaVersion !== 1 ||
    (value.materializedThroughSeq !== undefined && !int(value.materializedThroughSeq, -1)) ||
    (value.sourceHeaderKey !== undefined && !path(value.sourceHeaderKey)) ||
    !path(state.sessionId) ||
    (state.workspaceRoot !== null && !path(state.workspaceRoot)) ||
    (state.currentCwd !== null && !path(state.currentCwd)) ||
    !int(state.inheritedEventCount) ||
    !int(state.throughSeq, -1) ||
    !int(state.sourceThroughSeq, -1) ||
    typeof state.truncated !== 'boolean'
  )
    return false
  if (
    state.lastActivityTime !== undefined &&
    (typeof state.lastActivityTime !== 'number' ||
      !Number.isFinite(state.lastActivityTime) ||
      state.lastActivityTime < 0)
  )
    return false
  if (
    !Array.isArray(state.facts) ||
    state.facts.length > 20_000 ||
    !state.facts.every((fact) => {
      const item = record(fact)
      return (
        path(item.key) &&
        (item.tool === undefined || path(item.tool)) &&
        int(item.sourceSeq) &&
        typeof item.time === 'number' &&
        Number.isFinite(item.time) &&
        ['confirmed', 'denied', 'unknown'].includes(item.status as string) &&
        typeof item.incompleteShell === 'boolean' &&
        (item.supplemental === undefined || item.supplemental === true) &&
        validPaths(item.paths)
      )
    })
  )
    return false
  if (
    state.retainedFacts !== undefined &&
    (!Array.isArray(state.retainedFacts) ||
      state.retainedFacts.length > 4096 ||
      !state.retainedFacts.every((fact) => {
        const item = record(fact)
        return (
          path(item.key) &&
          (item.tool === undefined || path(item.tool)) &&
          int(item.sourceSeq) &&
          validPaths(item.paths) &&
          item.status === 'confirmed'
        )
      }))
  )
    return false
  if (state.resolutions !== undefined) {
    const resolutions = record(state.resolutions)
    if (
      Object.keys(resolutions).length > 24_096 ||
      !Object.values(resolutions).every((value) => {
        const item = record(value),
          checkout = record(item.checkout)
        return (
          path(item.path) &&
          path(item.inputPath) &&
          typeof item.resolved === 'boolean' &&
          (item.checkout === undefined || (path(checkout.id) && path(checkout.repositoryId) && path(checkout.path)))
        )
      })
    )
      return false
  }
  if (
    !Array.isArray(state.receipts) ||
    state.receipts.length > 20_000 ||
    !state.receipts.every((receipt) => {
      const item = record(receipt)
      return (
        path(item.callId) &&
        path(item.rootCallId) &&
        path(item.tool) &&
        int(item.sourceSeq) &&
        typeof item.time === 'number' &&
        Number.isFinite(item.time) &&
        ['confirmed', 'denied', 'unknown'].includes(item.status as string) &&
        typeof item.incompleteShell === 'boolean' &&
        (item.supplemental === undefined || item.supplemental === true) &&
        (item.completedTime === undefined || validWriteTime(item.completedTime)) &&
        validPaths(item.paths)
      )
    })
  )
    return false
  if (
    !Array.isArray(state.ownership) ||
    state.ownership.length > 128 ||
    !state.ownership.every((owner) => {
      const item = record(owner)
      return (
        path(item.sessionId) &&
        path(item.label) &&
        ['subagent', 'teammate'].includes(item.relation as string) &&
        int(item.sourceSeq) &&
        (item.startCwd === undefined || path(item.startCwd)) &&
        (item.startOnly === undefined || typeof item.startOnly === 'boolean')
      )
    })
  )
    return false
  if (value.view !== undefined) {
    const view = record(value.view),
      coverage = record(view.coverage)
    if (
      (view.writtenWorkspace !== undefined && !path(view.writtenWorkspace)) ||
      (view.writtenWorkspaceAt !== undefined &&
        (!path(view.writtenWorkspace) || !validWriteTime(view.writtenWorkspaceAt))) ||
      view.sessionId !== state.sessionId ||
      !Array.isArray(view.directories) ||
      view.directories.length > 20_000 ||
      !Array.isArray(view.history) ||
      view.history.length > 10_000 ||
      !Array.isArray(view.unresolvedPaths) ||
      !Array.isArray(view.latestDirectoryIds) ||
      !Array.isArray(coverage.notes)
    )
      return false
    if (
      !view.directories.every((dir) => {
        const item = record(dir)
        return (
          path(item.id) &&
          path(item.repositoryId) &&
          path(item.repo) &&
          path(item.path) &&
          int(item.firstSourceSeq) &&
          int(item.lastSourceSeq) &&
          int(item.uses) &&
          (item.written === undefined || item.written === true) &&
          (item.lastWrittenAt === undefined || (item.written === true && validWriteTime(item.lastWrittenAt))) &&
          ['present', 'removed', 'inaccessible', 'unresolved'].includes(item.presence as string)
        )
      })
    )
      return false
  }
  return true
}
/** Caller serializes each session; this class serializes medium writes across all sessions. */
export class ActivityStore {
  private writes: Promise<void> = Promise.resolve()
  private readonly records = new Map<string, StoredActivity>()
  private bytes = 0
  private readonly serialized = new Map<string, string>()
  private readonly sizes = new Map<string, number>()
  /** Records this instance refused or evicted. Diagnostics only; never a load failure. */
  readonly skipped: string[] = []
  constructor(
    private readonly unit: KvUnit,
    private readonly maxSessions = 256,
    private readonly maxBytes = 64 * 1024 * 1024,
  ) {}
  /**
   * Load the derived index without ever failing the caller.
   *
   * This index is rebuildable from Session history, so an unreadable record is dropped
   * instead of making every Dev Kit module unusable until someone clears it by hand,
   * and capacity is a policy (evict the oldest) rather than an error.
   */
  async load(): Promise<void> {
    const snapshot = await this.unit.loadAll()
    for (const [key, candidate] of Object.entries(snapshot.tables.sessions ?? {})) {
      if (!validStored(candidate)) {
        this.skipped.push(`invalid:${key}`)
        await this.unit.deleteRecord('sessions', key).catch(() => undefined)
        continue
      }
      const stored = candidate
      const json = JSON.stringify(stored)
      const size = Buffer.byteLength(json)
      this.records.set(stored.state.sessionId, structuredClone(stored))
      this.serialized.set(stored.state.sessionId, json)
      this.sizes.set(stored.state.sessionId, size)
      this.bytes += size
    }
    await this.evictToFit()
  }
  /** Oldest confirmed activity first; an unreadable ordering falls back to insertion order. */
  private async evictToFit(): Promise<void> {
    while (this.records.size > this.maxSessions || this.bytes > this.maxBytes) {
      let victim: StoredActivity | undefined
      for (const candidate of this.records.values())
        if (victim === undefined || (candidate.state.lastActivityTime ?? 0) < (victim.state.lastActivityTime ?? 0))
          victim = candidate
      if (victim === undefined) return
      this.skipped.push(`evicted:${victim.state.sessionId}`)
      await this.remove(victim.state.sessionId).catch(() => undefined)
    }
  }
  get(id: string): StoredActivity | undefined {
    return this.records.get(id)
  }
  ids(): string[] {
    return [...this.records.keys()]
  }
  async put(stored: StoredActivity): Promise<void> {
    // Snapshot before joining the queue: future live events cannot mutate this write.
    const json = JSON.stringify(stored)
    const detached = JSON.parse(json) as StoredActivity
    await this.write(async () => {
      if (this.serialized.get(detached.state.sessionId) === json) return
      const previous = this.records.get(detached.state.sessionId)
      const size = Buffer.byteLength(json),
        oldSize = this.sizes.get(detached.state.sessionId) ?? 0
      // Capacity is a policy: make room by dropping the oldest other session. This
      // closure already owns the write queue, so the removal is inline, never remove().
      while ((!previous && this.records.size >= this.maxSessions) || this.bytes - oldSize + size > this.maxBytes) {
        const victim = this.oldestExcept(detached.state.sessionId)
        if (victim === undefined) break
        await this.unit.deleteRecord('sessions', stableId('session', victim.state.sessionId)).catch(() => undefined)
        this.skipped.push(`evicted:${victim.state.sessionId}`)
        this.bytes -= this.sizes.get(victim.state.sessionId) ?? 0
        this.records.delete(victim.state.sessionId)
        this.serialized.delete(victim.state.sessionId)
        this.sizes.delete(victim.state.sessionId)
      }
      if ((!previous && this.records.size >= this.maxSessions) || this.bytes - oldSize + size > this.maxBytes)
        throw new Error('Dev Kit storage capacity reached')
      try {
        await this.unit.putRecord('sessions', stableId('session', detached.state.sessionId), detached)
      } catch {
        throw new Error('Derived storage write failed')
      }
      // Publication follows durability; a failed write must not advance a cached checkpoint.
      this.records.set(detached.state.sessionId, detached)
      this.bytes = this.bytes - oldSize + size
      this.serialized.set(detached.state.sessionId, json)
      this.sizes.set(detached.state.sessionId, size)
    })
  }
  /** Oldest confirmed activity, never the record being written. */
  private oldestExcept(keep: string): StoredActivity | undefined {
    let victim: StoredActivity | undefined
    for (const candidate of this.records.values()) {
      if (candidate.state.sessionId === keep) continue
      if (victim === undefined || (candidate.state.lastActivityTime ?? 0) < (victim.state.lastActivityTime ?? 0))
        victim = candidate
    }
    return victim
  }
  async remove(id: string, isCurrent: () => boolean = () => true): Promise<boolean> {
    let removed = false
    await this.write(async () => {
      // Admission must happen inside the write queue: the caller may have been
      // retired while another durable operation occupied it.
      if (!isCurrent()) return
      const previous = this.records.get(id)
      const key = stableId('session', id)
      await this.unit.deleteRecord('sessions', key)
      if (!isCurrent()) {
        // Delete cannot be cancelled once dispatched. Restore the old durable cut
        // while still owning this queue; a newer put runs afterwards, never before
        // this compensation. Keep cached state/byte accounting unchanged.
        if (previous) {
          const serialized = this.serialized.get(id)
          // A failed compensation leaves durability unknown. Do not let an
          // identical future put be skipped merely because memory still has it.
          this.serialized.delete(id)
          await this.unit.putRecord('sessions', key, previous)
          if (serialized !== undefined) this.serialized.set(id, serialized)
        }
        return
      }
      this.bytes -= this.sizes.get(id) ?? 0
      this.records.delete(id)
      this.serialized.delete(id)
      this.sizes.delete(id)
      removed = true
    })
    return removed
  }
  private write(action: () => Promise<void>): Promise<void> {
    const operation = this.writes.then(action)
    // Keep the chain usable but propagate every write failure to its owner.
    this.writes = operation.catch(() => {})
    return operation
  }
  async close(): Promise<void> {
    await this.writes
    await this.unit.close()
  }
}
