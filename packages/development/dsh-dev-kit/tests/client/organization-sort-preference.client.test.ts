import { describe, expect, it, vi } from 'vitest'
import {
  ORGANIZATION_SORT_KEY,
  readOrganizationSort,
  writeOrganizationSort,
} from '../../src/client/organization/sort-preference.ts'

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
