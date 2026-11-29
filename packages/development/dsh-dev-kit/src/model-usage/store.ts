import type { KvUnit } from '@deepseek-ai/dsh-storage'
import { WriteCoalescer } from '../directory-activity/write-coalescer.js'
import {
  capEntries,
  MODEL_USAGE_LIMITS,
  topModels,
  usageKey,
  validUsageSnapshot,
  type ModelUsageEntry,
  type ModelUsageSnapshot,
} from './types.js'

const TABLE = 'usage'
const KEY = 'counters'
const RECORD = 'model-usage'

interface StoredUsage {
  /** Version 2 dropped the one-time history seed; a version 1 record starts fresh. */
  schemaVersion: 2
  entries: ModelUsageEntry[]
}

/**
 * Usage counters for one Host, shared by every browser that connects to it.
 *
 * The hot path (`record`) only touches an in-memory map and a coalescer mark, so
 * a request never waits for the medium. Writes are debounced and serialized, and
 * the persisted copy is always the current map rather than a queued delta.
 */
export class ModelUsageStore {
  private readonly entries = new Map<string, ModelUsageEntry>()
  private readonly writes: WriteCoalescer
  private loaded = false

  constructor(
    private readonly unit: KvUnit,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.writes = new WriteCoalescer(() => this.persist())
  }

  async load(): Promise<void> {
    const snapshot = await this.unit.loadAll()
    const candidate = (snapshot.tables[TABLE] ?? {})[KEY]
    if (candidate !== undefined) {
      // A version 1 record holds history-seeded votes this module no longer produces,
      // so it is dropped instead of carried into a ranking that only counts live use.
      const version = (candidate as { schemaVersion?: unknown }).schemaVersion
      if (version === 2) {
        if (!validUsageSnapshot(candidate)) throw new Error('Invalid Dev Kit model usage counters')
        for (const entry of candidate.entries) this.entries.set(usageKey(entry.provider, entry.model), { ...entry })
      } else if (version !== 1) {
        throw new Error('Invalid Dev Kit model usage counters')
      }
    }
    this.loaded = true
  }

  /** Count one request. Safe to call from a per-request listener: no await, no I/O. */
  record(provider: string, model: string, at: number = this.now()): void {
    if (!this.loaded) return
    const key = usageKey(provider, model)
    const existing = this.entries.get(key)
    if (existing) {
      existing.uses += 1
      existing.lastUsedAt = at
    } else {
      this.entries.set(key, { provider, model, uses: 1, lastUsedAt: at })
      this.trim()
    }
    this.writes.mark(RECORD)
  }

  /** Favorites in display order, bounded by the configured count. */
  top(count: number): ModelUsageEntry[] {
    return topModels([...this.entries.values()], count)
  }

  snapshot(): ModelUsageSnapshot {
    return { entries: capEntries([...this.entries.values()]) }
  }

  async flush(): Promise<void> {
    await this.writes.flush(RECORD)
  }

  async close(): Promise<void> {
    await this.writes.close()
    await this.unit.close()
  }

  private trim(): void {
    if (this.entries.size <= MODEL_USAGE_LIMITS.entries) return
    const keep = capEntries([...this.entries.values()])
    this.entries.clear()
    for (const entry of keep) this.entries.set(usageKey(entry.provider, entry.model), entry)
  }

  private async persist(): Promise<void> {
    const payload: StoredUsage = { schemaVersion: 2, entries: capEntries([...this.entries.values()]) }
    await this.unit.putRecord(TABLE, KEY, payload)
  }
}
