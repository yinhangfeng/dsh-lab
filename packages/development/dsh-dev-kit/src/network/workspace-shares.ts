import type { KvUnit } from '@deepseek-ai/dsh-storage'
import { validSharedId } from './config.js'
import type { WorkspaceShareRecord } from './types.js'

const TABLE = 'shares'
const KEY = 'shares'
export const WORKSPACE_SHARE_LIMIT = 4096

interface StoredShares {
  schemaVersion: 1
  shares: Record<string, string>
}

/** Minimal read surface consumed by the network service and routes. */
export interface WorkspaceShareProvider {
  list(): readonly WorkspaceShareRecord[]
  sharedIdFor(workspaceId: string): string | undefined
  hasSharedId(sharedId: string, exceptWorkspaceId?: string): boolean
}

/**
 * Durable workspace-sharing metadata keyed by DSH's stable Workspace.id.
 * The workshop's own title/path remain owned by the DSH workspace registry.
 */
export class WorkspaceShareStore implements WorkspaceShareProvider {
  private shares = new Map<string, string>()
  private loaded = false
  private writes: Promise<void> = Promise.resolve()

  constructor(private readonly unit: KvUnit) {}

  async load(): Promise<void> {
    const snapshot = await this.unit.loadAll()
    const record = (snapshot.tables[TABLE] ?? {})[KEY]
    if (record === undefined) {
      this.loaded = true
      return
    }
    if (typeof record !== 'object' || record === null) throw new Error('Invalid Dev Kit workspace shares')
    const value = record as Partial<StoredShares>
    if (
      value.schemaVersion !== 1 ||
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
    this.shares = next
    this.loaded = true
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

  async set(workspaceId: string, sharedId: string): Promise<void> {
    if (workspaceId === '' || workspaceId.length > 256 || !validSharedId(sharedId))
      throw new Error('Invalid Dev Kit workspace share')
    await this.mutate(async () => {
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
  }

  async close(): Promise<void> {
    await this.writes
    await this.unit.close()
  }
}
