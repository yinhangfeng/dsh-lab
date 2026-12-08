import { describe, expect, it, vi } from 'vitest'
import { ModelUsageStore } from '../../src/model-usage/store.js'
import { MODEL_USAGE_LIMITS } from '../../src/model-usage/types.js'

function unit(seed?: unknown) {
  const records = new Map<string, unknown>()
  if (seed !== undefined) records.set('counters', seed)
  return {
    records,
    loadAll: async () => ({ tables: { usage: Object.fromEntries(records) } }),
    putRecord: vi.fn(async (_table: string, key: string, value: unknown) => {
      records.set(key, structuredClone(value))
    }),
    deleteRecord: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }
}

describe('model usage store', () => {
  it('counts requests, then persists the ranking on flush', async () => {
    const u = unit(),
      store = new ModelUsageStore(u as never, () => 7)
    await store.load()
    expect(store.top(5)).toEqual([])
    store.record('acme', 'flash')
    store.record('acme', 'flash')
    store.record('other', 'sol')
    expect(store.top(2).map((item) => [item.model, item.uses])).toEqual([
      ['flash', 2],
      ['sol', 1],
    ])
    // Recording stays off the medium until the coalescer flushes.
    expect(u.putRecord).not.toHaveBeenCalled()
    await store.flush()
    expect(u.putRecord).toHaveBeenCalledTimes(1)
  })

  it('round-trips through one owned record', async () => {
    const u = unit(),
      store = new ModelUsageStore(u as never)
    await store.load()
    store.record('acme', 'flash', { at: 100 })
    await store.flush()

    const reloaded = new ModelUsageStore(unit(u.records.get('counters')) as never)
    await reloaded.load()
    expect(reloaded.top(1)).toEqual([{ provider: 'acme', model: 'flash', uses: 1, lastUsedAt: 100 }])
  })

  it('remembers the effort of the latest request and round-trips it', async () => {
    const u = unit(),
      store = new ModelUsageStore(u as never, () => 50)
    await store.load()
    store.record('acme', 'flash', { reasoningEffort: 'low' })
    store.record('acme', 'flash', { reasoningEffort: 'high' })
    store.record('other', 'sol')
    await store.flush()

    const reloaded = new ModelUsageStore(unit(u.records.get('counters')) as never)
    await reloaded.load()
    expect(reloaded.top(5)).toEqual([
      { provider: 'acme', model: 'flash', uses: 2, lastUsedAt: 50, reasoningEffort: 'high' },
      // A pair that only ran on the provider default carries no effort at all.
      { provider: 'other', model: 'sol', uses: 1, lastUsedAt: 50 },
    ])
  })

  it('clears a remembered effort once the model runs on the provider default again', async () => {
    const store = new ModelUsageStore(unit() as never, () => 7)
    await store.load()
    store.record('acme', 'flash', { reasoningEffort: 'high' })
    store.record('acme', 'flash')
    expect(store.snapshot().entries).toEqual([{ provider: 'acme', model: 'flash', uses: 2, lastUsedAt: 7 }])
  })

  it('refuses a corrupted record instead of dropping counts', async () => {
    await expect(
      new ModelUsageStore(unit({ schemaVersion: 2, entries: [{ provider: 1 }] }) as never).load(),
    ).rejects.toThrow('Invalid Dev Kit model usage counters')
  })

  it('drops a version 1 record instead of carrying history-seeded votes forward', async () => {
    const seeded = { schemaVersion: 1, entries: [{ provider: 'acme', model: 'flash', uses: 40, lastUsedAt: 9 }] }
    const store = new ModelUsageStore(unit(seeded) as never)
    await store.load()
    // Counting now starts from live use only, so the old votes must not resurface.
    expect(store.top(5)).toEqual([])
  })

  it('keeps the most used entries when the tracked set overflows', async () => {
    const store = new ModelUsageStore(unit() as never)
    await store.load()
    for (let index = 0; index < MODEL_USAGE_LIMITS.entries + 3; index += 1) {
      for (let use = 0; use <= index; use += 1) store.record('p', `m${index}`)
    }
    const snapshot = store.snapshot()
    expect(snapshot.entries).toHaveLength(MODEL_USAGE_LIMITS.entries)
    expect(snapshot.entries.some((item) => item.model === 'm0')).toBe(false)
  })

  it('ignores records before the store is loaded', async () => {
    const store = new ModelUsageStore(unit() as never)
    store.record('acme', 'flash')
    expect(store.snapshot().entries).toEqual([])
  })

  it('closes the medium after the pending write lands', async () => {
    const u = unit(),
      store = new ModelUsageStore(u as never)
    await store.load()
    store.record('acme', 'flash')
    await store.close()
    expect(u.putRecord).toHaveBeenCalledTimes(1)
    expect(u.close).toHaveBeenCalledTimes(1)
  })
})
