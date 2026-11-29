import type { KvUnit } from '@deepseek-ai/dsh-storage'
import { LOCK_LIMITS, type DirectoryLock } from './types.js'

export interface StoredLocks {
  schemaVersion: 1
  locks: Record<string, DirectoryLock>
}
const TABLE = 'locks'
const KEY = 'sessions'

function validLock(candidate: unknown): candidate is DirectoryLock {
  if (typeof candidate !== 'object' || candidate === null) return false
  const value = candidate as Record<string, unknown>
  return (
    typeof value.path === 'string' &&
    value.path.length > 0 &&
    value.path.length <= LOCK_LIMITS.pathLength &&
    !value.path.includes('\0') &&
    typeof value.at === 'number' &&
    Number.isSafeInteger(value.at) &&
    value.at >= 0
  )
}

function validStored(candidate: unknown): candidate is StoredLocks {
  if (typeof candidate !== 'object' || candidate === null) return false
  const value = candidate as Record<string, unknown>
  if (value.schemaVersion !== 1) return false
  if (typeof value.locks !== 'object' || value.locks === null || Array.isArray(value.locks)) return false
  const entries = Object.entries(value.locks as Record<string, unknown>)
  return entries.length <= LOCK_LIMITS.sessions && entries.every(([, lock]) => validLock(lock))
}

/**
 * One owned record holding every Session's pinned directory. Mutations are serialized
 * from capacity checks through durable writes and in-memory publication, so queued
 * mutations read the last accepted map and failed writes never diverge from disk.
 */
export class DirectoryLockStore {
  private writes: Promise<void> = Promise.resolve()
  private locks = new Map<string, DirectoryLock>()
  private loaded = false

  constructor(private readonly unit: KvUnit) {}

  async load(): Promise<void> {
    const snapshot = await this.unit.loadAll()
    const candidate = (snapshot.tables[TABLE] ?? {})[KEY]
    if (candidate === undefined) {
      this.loaded = true
      return
    }
    if (!validStored(candidate)) throw new Error('Invalid Dev Kit directory lock record')
    this.locks = new Map(Object.entries(candidate.locks))
    this.loaded = true
  }

  get(sessionId: string): DirectoryLock | undefined {
    return this.locks.get(sessionId)
  }

  async set(sessionId: string, path: string, at: number): Promise<DirectoryLock> {
    return this.mutate(async () => {
      if (!this.locks.has(sessionId) && this.locks.size >= LOCK_LIMITS.sessions)
        throw new Error('Dev Kit directory lock capacity reached')
      const lock: DirectoryLock = { path, at }
      const next = new Map(this.locks)
      next.set(sessionId, lock)
      await this.commit(next)
      return lock
    })
  }

  async clear(sessionId: string): Promise<boolean> {
    return this.mutate(async () => {
      if (!this.locks.has(sessionId)) return false
      const next = new Map(this.locks)
      next.delete(sessionId)
      await this.commit(next)
      return true
    })
  }

  private mutate<T>(mutation: () => Promise<T>): Promise<T> {
    const operation = this.writes.then(mutation)
    this.writes = operation.then(
      () => {},
      () => {},
    )
    return operation
  }

  private async commit(next: Map<string, DirectoryLock>): Promise<void> {
    if (!this.loaded) throw new Error('Dev Kit directory lock record is not loaded')
    const payload: StoredLocks = { schemaVersion: 1, locks: Object.fromEntries(next) }
    await this.unit.putRecord(TABLE, KEY, payload)
    this.locks = next
  }

  async close(): Promise<void> {
    await this.writes
    await this.unit.close()
  }
}
