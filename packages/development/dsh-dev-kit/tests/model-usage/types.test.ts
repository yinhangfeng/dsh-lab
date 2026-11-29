import { describe, expect, it } from 'vitest'
import {
  MODEL_USAGE_LIMITS,
  capEntries,
  rankUsage,
  topModels,
  usageKey,
  validUsageEntry,
  validUsageSnapshot,
  type ModelUsageEntry,
} from '../../src/model-usage/types.js'

const entry = (patch: Partial<ModelUsageEntry> = {}): ModelUsageEntry => ({
  provider: 'traex',
  model: 'deepseek-v4.1-flash',
  uses: 1,
  lastUsedAt: 10,
  ...patch,
})

describe('model usage ranking', () => {
  it('orders by uses, then recency, then ids so equal counts stay stable', () => {
    const ranked = rankUsage([
      entry({ model: 'b', uses: 2 }),
      entry({ model: 'a', uses: 2 }),
      entry({ model: 'c', uses: 9 }),
    ])
    expect(ranked.map((item) => item.model)).toEqual(['c', 'a', 'b'])
    expect(rankUsage([entry({ model: 'old', lastUsedAt: 1 }), entry({ model: 'new', lastUsedAt: 5 })])[0]?.model).toBe(
      'new',
    )
  })

  it('bounds the favorites by the requested count and by the module limit', () => {
    const many = Array.from({ length: 20 }, (_, index) => entry({ model: `m${index}`, uses: index }))
    expect(topModels(many, 3)).toHaveLength(3)
    expect(topModels(many, 3)[0]?.model).toBe('m19')
    expect(topModels(many, 1_000)).toHaveLength(MODEL_USAGE_LIMITS.favorites)
    // A nonsense count still yields a usable list rather than an empty menu.
    expect(topModels(many, 0)).toHaveLength(1)
    expect(topModels([], 5)).toEqual([])
  })

  it('caps the tracked set by dropping the least used entries', () => {
    const many = Array.from({ length: MODEL_USAGE_LIMITS.entries + 5 }, (_, index) =>
      entry({ model: `m${index}`, uses: index }),
    )
    const capped = capEntries(many)
    expect(capped).toHaveLength(MODEL_USAGE_LIMITS.entries)
    expect(capped.some((item) => item.model === 'm0')).toBe(false)
    expect(capped.some((item) => item.model === `m${MODEL_USAGE_LIMITS.entries + 4}`)).toBe(true)
  })

  it('addresses an entry by its provider and model without parsing either', () => {
    expect(usageKey('traex', 'a/b')).toBe('traex/a/b')
  })
})

describe('model usage validation', () => {
  it('accepts a well-formed entry and rejects a malformed one', () => {
    expect(validUsageEntry(entry())).toBe(true)
    expect(validUsageEntry({ ...entry(), provider: '' })).toBe(false)
    expect(validUsageEntry({ ...entry(), uses: -1 })).toBe(false)
    expect(validUsageEntry({ ...entry(), uses: 1.5 })).toBe(false)
    expect(validUsageEntry({ ...entry(), lastUsedAt: Number.NaN })).toBe(false)
    expect(validUsageEntry({ ...entry(), model: `m${'\0'}` })).toBe(false)
    expect(validUsageEntry(null)).toBe(false)
  })

  it('accepts a stored snapshot only when every entry is readable', () => {
    expect(validUsageSnapshot({ entries: [entry()] })).toBe(true)
    expect(validUsageSnapshot({ entries: [{ provider: 'p' }] })).toBe(false)
    expect(validUsageSnapshot({ entries: 'nope' })).toBe(false)
    expect(validUsageSnapshot({ schemaVersion: 2, entries: [] })).toBe(true)
  })
})
