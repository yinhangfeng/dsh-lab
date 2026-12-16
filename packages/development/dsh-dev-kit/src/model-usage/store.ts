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

  /**
   * Count one request. Safe to call from a per-request listener: no await, no I/O.
   * @param provider - the request's provider route.
   * @param model - the request's model.
   * @param request - when the request ran, and the reasoning effort it ran with;
   * an absent effort (a model without a catalog default) clears the remembered one.
   */
  record(provider: string, model: string, request: { at?: number; reasoningEffort?: string } = {}): void {
    if (!this.loaded) return
    const key = usageKey(provider, model)
    const at = request.at ?? this.now()
    const effort = request.reasoningEffort
    const existing = this.entries.get(key)
    if (existing) {
      existing.uses += 1
      existing.lastUsedAt = at
      // The latest request decides: a later provider-default run must not leave a stale effort.
      if (effort === undefined) delete existing.reasoningEffort
      else existing.reasoningEffort = effort
    } else {
      this.entries.set(key, {
        provider,
        model,
        uses: 1,
        lastUsedAt: at,
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
      })
      this.trim()
    }
    this.writes.mark(RECORD)
  }

  /**
   * Clear one pair's counters and remembered effort.
   *
   * Idempotent: an absent pair is already removed, so nothing is written. The
   * explicit action waits for its write instead of the usual debounce, so a
   * restart right after cannot resurrect the entry.
   */
  async remove(provider: string, model: string): Promise<void> {
    if (!this.loaded) return
    const key = usageKey(provider, model)
    const removed = this.entries.get(key)
    if (removed === undefined) return
    this.entries.delete(key)
    this.writes.mark(RECORD)
    try {
      await this.writes.flush(RECORD)
    } catch (error) {
      // The persisted record still has the pair; keep memory showing what the caller
      // was told was not removed. A newer request for it wins over the old snapshot.
      if (!this.entries.has(key)) this.entries.set(key, removed)
      throw error
    }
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
