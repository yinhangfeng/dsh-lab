import { describe, expect, it, vi } from 'vitest'
import {
  ATTENTION_SORT_KEY,
  readAttentionSort,
  writeAttentionSort,
  ORGANIZATION_SORT_KEY,
  readOrganizationSort,
  writeOrganizationSort,
} from '../../src/client/organization/sort-preference.ts'

describe('attention sort preference', () => {
  it.each(['manual', 'recent', 'state'] as const)('round trips %s independently of the classified key', (sort) => {
    const saved = new Map<string, string>([[ORGANIZATION_SORT_KEY, 'manual']])
    const storage = {
      getItem: vi.fn((key: string) => saved.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        saved.set(key, value)
      }),
    }
    expect(ATTENTION_SORT_KEY).toBe('dev-kit.session-organization.attention-sort.v1')
    expect(ATTENTION_SORT_KEY).not.toBe(ORGANIZATION_SORT_KEY)
    writeAttentionSort(sort, storage)
    expect(storage.setItem).toHaveBeenCalledExactlyOnceWith(ATTENTION_SORT_KEY, sort)
    expect(readAttentionSort(storage)).toBe(sort)
    expect(readOrganizationSort(storage)).toBe('manual')
    // Fresh reader identity models a reload: only persisted explicit choices survive.
    expect(readAttentionSort({ getItem: (key) => saved.get(key) ?? null })).toBe(sort)
    writeOrganizationSort('recent', storage)
    expect(readAttentionSort(storage)).toBe(sort)
    expect(readOrganizationSort(storage)).toBe('recent')
  })

  it.each([null, '', 'obsolete', 'STATE', '{"sort":"manual"}'])(
    'defaults invalid attention input %s to state without writes',
    (value) => {
      const storage = { getItem: vi.fn(() => value), setItem: vi.fn() }
      expect(readAttentionSort(storage)).toBe('state')
      expect(storage.getItem).toHaveBeenCalledExactlyOnceWith(ATTENTION_SORT_KEY)
      expect(storage.setItem).not.toHaveBeenCalled()
    },
  )

  it('keeps attention state and category manual defaults when storage is unavailable or throwing', () => {
    expect(readAttentionSort()).toBe('state')
    expect(readOrganizationSort()).toBe('manual')
    expect(() => writeAttentionSort('manual')).not.toThrow()
    const storage = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('quota')
      },
    }
    expect(readAttentionSort(storage)).toBe('state')
    expect(() => writeAttentionSort('recent', storage)).not.toThrow()
  })
})

describe('classified sort preference', () => {
  it.each(['manual', 'recent', 'state'] as const)('round trips %s through its own key', (sort) => {
    let saved: string | null = null
    const storage = {
      getItem: vi.fn(() => saved),
      setItem: vi.fn((_key: string, value: string) => {
        saved = value
      }),
    }
    writeOrganizationSort(sort, storage)
    expect(storage.setItem).toHaveBeenCalledExactlyOnceWith(ORGANIZATION_SORT_KEY, sort)
    expect(readOrganizationSort(storage)).toBe(sort)
    expect(storage.getItem).toHaveBeenCalledExactlyOnceWith(ORGANIZATION_SORT_KEY)
  })

  it.each([null, '', 'obsolete', 'STATE', '{"sort":"state"}'])(
    'keeps the manual default for invalid stored input %s',
    (value) => {
      const storage = { getItem: vi.fn(() => value), setItem: vi.fn() }
      expect(readOrganizationSort(storage)).toBe('manual')
      expect(storage.setItem).not.toHaveBeenCalled()
    },
  )

  it('handles unavailable and throwing storage without changing list behaviour', () => {
    expect(readOrganizationSort()).toBe('manual')
    expect(() => writeOrganizationSort('state')).not.toThrow()
    const storage = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('quota')
      },
    }
    expect(readOrganizationSort(storage)).toBe('manual')
    expect(() => writeOrganizationSort('state', storage)).not.toThrow()
  })
})
