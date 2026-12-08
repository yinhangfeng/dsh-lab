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
  provider: 'acme',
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
    expect(topModels(many, 1_000)).toHaveLength(MODEL_USAGE_LIMITS.candidates)
    // A nonsense count still yields a usable list rather than an empty menu.
    expect(topModels(many, 0)).toHaveLength(1)
    expect(topModels([], 5)).toEqual([])
  })

  it('opens the menu on the full row budget rather than a smaller legacy count', () => {
    // The Host schema and the client form both fall back to this, so a smaller value
    // here silently cuts the menu down for everyone who never saved a choice.
    expect(MODEL_USAGE_LIMITS.defaultFavorites).toBe(8)
    expect(MODEL_USAGE_LIMITS.defaultFavorites).toBe(MODEL_USAGE_LIMITS.favorites)
    // A menu showing its whole budget still needs spares to skip unroutable favorites,
    // so the wire budget stays twice the row budget instead of collapsing onto it.
    expect(MODEL_USAGE_LIMITS.candidates).toBe(MODEL_USAGE_LIMITS.favorites * 2)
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
    expect(usageKey('acme', 'a/b')).toBe('acme/a/b')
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

  it('accepts a remembered effort only as a bounded id, and keeps older entries without one', () => {
    expect(validUsageEntry(entry({ reasoningEffort: 'high' }))).toBe(true)
    expect(validUsageEntry(entry())).toBe(true)
    expect(validUsageEntry(entry({ reasoningEffort: '' }))).toBe(false)
    // A non-string effort is a malformed entry, not a compile error to work around.
    expect(validUsageEntry(entry({ reasoningEffort: 3 as never }))).toBe(false)
    expect(validUsageEntry(entry({ reasoningEffort: 'x'.repeat(MODEL_USAGE_LIMITS.id + 1) }))).toBe(false)
  })

  it('accepts a stored snapshot only when every entry is readable', () => {
    expect(validUsageSnapshot({ entries: [entry()] })).toBe(true)
    expect(validUsageSnapshot({ entries: [{ provider: 'p' }] })).toBe(false)
    expect(validUsageSnapshot({ entries: 'nope' })).toBe(false)
    expect(validUsageSnapshot({ schemaVersion: 2, entries: [] })).toBe(true)
  })
})
