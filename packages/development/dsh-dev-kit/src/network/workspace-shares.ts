import type { KvUnit } from '@deepseek-ai/dsh-storage'
import { validSharedId } from './config.js'
import type { WorkspaceShareRecord } from './types.js'

const TABLE = 'shares'
const KEY = 'shares'
const SCHEMA_VERSION = 1
export const WORKSPACE_SHARE_LIMIT = 4096

/** Raised when another workspace already owns the requested shared id. */
export class SharedIdConflictError extends Error {
  constructor(readonly sharedId: string) {
    super(`Dev Kit workspace shared id is already in use: ${sharedId}`)
    this.name = 'SharedIdConflictError'
  }
}

interface StoredShares {
  schemaVersion: number
  shares: Record<string, string>
}

/** Minimal read surface consumed by the network service and routes. */
export interface WorkspaceShareProvider {
  list(): readonly WorkspaceShareRecord[]
  sharedIdFor(workspaceId: string): string | undefined
  hasSharedId(sharedId: string, exceptWorkspaceId?: string): boolean
  /** Change subscription used to push Session state events. */
  subscribe(listener: () => void): () => void
}

/**
 * Durable workspace-sharing metadata keyed by DSH's stable Workspace.id.
 * The workshop's own title/path remain owned by the DSH workspace registry.
 *
 * A corrupted or unsupported-version record is quarantined under a sibling key and
 * the store starts empty instead of blocking the whole network module.
 */
export class WorkspaceShareStore implements WorkspaceShareProvider {
  private shares = new Map<string, string>()
  private readonly listeners = new Set<() => void>()
  private loaded = false
  private writes: Promise<void> = Promise.resolve()
  /** Set when load() found a corrupted/unsupported record that was quarantined. */
  recovered = false
  /** Human-readable reason of the last quarantine, for a Host warning log. */
  recoveryReason: string | undefined

  constructor(private readonly unit: KvUnit) {}

  async load(): Promise<void> {
    const snapshot = await this.unit.loadAll()
    const record = (snapshot.tables[TABLE] ?? {})[KEY]
    if (record === undefined) {
      this.loaded = true
      return
    }
    try {
      this.shares = readShares(record)
    } catch (error) {
      await this.quarantine(record, error)
    }
    this.loaded = true
  }

  private async quarantine(record: unknown, error: unknown): Promise<void> {
    this.shares = new Map()
    this.recovered = true
    this.recoveryReason = error instanceof Error ? error.message : String(error)
    try {
      await this.unit.putRecord(TABLE, `${KEY}-corrupt-${Date.now()}`, record)
    } catch {
      // Best-effort backup; an unwritable unit still boots with empty shares.
    }
  }

  list(): WorkspaceShareRecord[] {
    return [...this.shares.entries()].map(([workspaceId, sharedId]) => ({ workspaceId, sharedId }))
  }

  sharedIdFor(workspaceId: string): string | undefined {
    return this.shares.get(workspaceId)
  }

  hasSharedId(sharedId: string, exceptWorkspaceId?: string): boolean {
    for (const [workspaceId, value] of this.shares) {
      if (value === sharedId && workspaceId !== exceptWorkspaceId) return true
    }
    return false
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // A subscriber failure must not break share persistence.
      }
    }
  }

  async set(workspaceId: string, sharedId: string): Promise<void> {
    if (workspaceId === '' || workspaceId.length > 256 || !validSharedId(sharedId))
      throw new Error('Invalid Dev Kit workspace share')
    await this.mutate(async () => {
      // Uniqueness is re-checked inside the serialized write so two concurrent requests
      // cannot both claim the same shared id for different workspaces.
      if (this.hasSharedId(sharedId, workspaceId)) throw new SharedIdConflictError(sharedId)
      if (!this.shares.has(workspaceId) && this.shares.size >= WORKSPACE_SHARE_LIMIT)
        throw new Error('Dev Kit workspace share capacity reached')
      const next = new Map(this.shares)
      next.set(workspaceId, sharedId)
      await this.commit(next)
    })
  }

  async remove(workspaceId: string): Promise<void> {
    if (!this.shares.has(workspaceId)) return
    await this.mutate(async () => {
      const next = new Map(this.shares)
      next.delete(workspaceId)
      await this.commit(next)
    })
  }

  private mutate(operation: () => Promise<void>): Promise<void> {
    const next = this.writes.then(operation)
    this.writes = next.then(
      () => {},
      () => {},
    )
    return next
  }

  private async commit(next: Map<string, string>): Promise<void> {
    if (!this.loaded) throw new Error('Dev Kit workspace share store is not loaded')
    const payload: StoredShares = { schemaVersion: 1, shares: Object.fromEntries(next) }
    await this.unit.putRecord(TABLE, KEY, payload)
    this.shares = next
    this.notify()
  }

  async close(): Promise<void> {
    await this.writes
    await this.unit.close()
  }
}

/**
 * Parse one persisted shares record. This product is unpublished: only the exact current
 * schemaVersion is accepted and there are no upgrade/migration shims; mismatches are quarantined.
 */
function readShares(record: unknown): Map<string, string> {
  if (typeof record !== 'object' || record === null) throw new Error('Invalid Dev Kit workspace shares')
  const value = record as Partial<StoredShares>
  if (
    value.schemaVersion !== SCHEMA_VERSION ||
    typeof value.shares !== 'object' ||
    value.shares === null ||
    Array.isArray(value.shares)
  )
    throw new Error('Invalid Dev Kit workspace shares')
  const entries = Object.entries(value.shares)
  if (entries.length > WORKSPACE_SHARE_LIMIT) throw new Error('Invalid Dev Kit workspace shares')
  const next = new Map<string, string>()
  for (const [workspaceId, sharedId] of entries) {
    if (workspaceId === '' || workspaceId.length > 256 || !validSharedId(sharedId))
      throw new Error('Invalid Dev Kit workspace shares')
    next.set(workspaceId, sharedId)
  }
  return next
}
