import { beforeEach, describe, expect, it, vi } from 'vitest'
import { loadBookmarks, loadExpanded, saveBookmarks, saveExpanded } from '../../src/client/outline/store.ts'

function memoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key)
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value))
    },
  } as Storage
}

beforeEach(() => {
  vi.stubGlobal('window', { localStorage: memoryStorage() })
})

describe('preference persistence', () => {
  it('defaults to questions only and round-trips the expanded intent', () => {
    expect(loadExpanded()).toBe(false)
    saveExpanded(true)
    expect(loadExpanded()).toBe(true)
    saveExpanded(false)
    expect(loadExpanded()).toBe(false)
  })

  it('ignores a non-boolean intent instead of guessing one', () => {
    window.localStorage.setItem('dsh-outline:expanded', '"yes"')
    expect(loadExpanded()).toBe(false)
    window.localStorage.setItem('dsh-outline:expanded', '1')
    expect(loadExpanded()).toBe(false)
  })

  it('drops the removed level strip key so its stale number cannot be replayed', () => {
    window.localStorage.setItem('dsh-outline:expandLevel', '2')
    expect(loadExpanded()).toBe(false)
    expect(window.localStorage.getItem('dsh-outline:expandLevel')).toBeNull()
  })

  it('round-trips bookmarks per session and filters non-strings', () => {
    saveBookmarks('session-1', new Set(['a', 'b']))
    expect(loadBookmarks('session-1')).toEqual(['a', 'b'])
    expect(loadBookmarks('session-2')).toEqual([])
    window.localStorage.setItem('dsh-outline:bookmarks:session-1', JSON.stringify(['a', 2, null]))
    expect(loadBookmarks('session-1')).toEqual(['a'])
    window.localStorage.setItem('dsh-outline:bookmarks:session-1', '{}')
    expect(loadBookmarks('session-1')).toEqual([])
  })

  it('caps stored bookmarks at the documented limit', () => {
    const ids = new Set(Array.from({ length: 250 }, (_, index) => `id-${index}`))
    saveBookmarks('session-1', ids)
    const stored = JSON.parse(window.localStorage.getItem('dsh-outline:bookmarks:session-1')!)
    expect(stored).toHaveLength(200)
    expect(stored.at(-1)).toBe('id-249')
  })
})
