import type { KvUnit } from '@deepseek-ai/dsh-storage'
import { REFERENCE_LIMITS, validStoredReferences, type ReferenceEntry, type StoredReferences } from './references.js'

const TABLE = 'references'
const KEY = 'roots'

interface RootBucket {
  root: string
  at: number
  entries: ReferenceEntry[]
}

/**
 * One owned record holding every workspace's referenced checkouts.
 *
 * Mutations are serialized from the capacity check through the durable write and the
 * in-memory publication, so a queued pick reads the last accepted map and a failed
 * write never leaves memory ahead of the medium. Reads are pure memory: the picker
 * opens on every draft edit and must not cost a disk hit.
 */
export class RepositoryReferenceStore {
  private writes: Promise<void> = Promise.resolve()
  private roots = new Map<string, RootBucket>()
  private loaded = false

  constructor(private readonly unit: KvUnit) {}

  async load(): Promise<void> {
    const snapshot = await this.unit.loadAll()
    const candidate = (snapshot.tables[TABLE] ?? {})[KEY]
    if (candidate !== undefined) {
      if (!validStoredReferences(candidate)) throw new Error('Invalid Dev Kit repository references record')
      for (const bucket of candidate.roots) {
        this.roots.set(bucket.root, {
          root: bucket.root,
          at: bucket.at,
          entries: bucket.entries.map((entry) => ({ ...entry })),
        })
      }
    }
    this.loaded = true
  }

  /** Newest-first paths for one workspace; an unknown root simply has none. */
  list(root: string): string[] {
    return (this.roots.get(root)?.entries ?? []).map((entry) => entry.path)
  }

  /** Record one pick and return that workspace's list after it, newest first. */
  record(root: string, path: string, at: number): Promise<string[]> {
    return this.mutate(async () => {
      const existing = this.roots.get(root)
      const entries = [{ path, at }, ...(existing?.entries ?? []).filter((entry) => entry.path !== path)].slice(
        0,
        REFERENCE_LIMITS.entries,
      )
      const next = new Map(this.roots)
      next.set(root, { root, at, entries })
      await this.commit(next)
      return entries.map((entry) => entry.path)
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

  private async commit(next: Map<string, RootBucket>): Promise<void> {
    if (!this.loaded) throw new Error('Dev Kit repository references record is not loaded')
    // Only the most recently touched workspaces stay; a pick elsewhere evicts the oldest.
    const roots = [...next.values()].sort((left, right) => right.at - left.at).slice(0, REFERENCE_LIMITS.roots)
    const payload: StoredReferences = {
      schemaVersion: 1,
      roots: roots.map((bucket) => ({ root: bucket.root, at: bucket.at, entries: bucket.entries })),
    }
    await this.unit.putRecord(TABLE, KEY, payload)
    this.roots = new Map(roots.map((bucket) => [bucket.root, bucket]))
  }

  async close(): Promise<void> {
    await this.writes
    await this.unit.close()
  }
}
