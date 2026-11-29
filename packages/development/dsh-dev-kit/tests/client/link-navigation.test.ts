import { describe, expect, it, vi } from 'vitest'
import { loadClient } from './harness.ts'

describe('native-link composition adapter', () => {
  it('accepts only normal HTTP(S) href and preserves encoded folder paths', async () => {
    const { client } = await loadClient(),
      safe = client.__pure.safeCodeLink
    expect(safe('https://host.test:8080/?folder=%2Fwork%2Fa%20b')).toBe(true)
    for (const value of [
      'javascript:alert(1)',
      'data:text/plain,test',
      'https://user:secret@host.test/',
      'https://host.test/#bad',
      'https://host.test/a b',
      '//host.test/',
      'https://host.test/\\x',
    ])
      expect(safe(value)).toBe(false)
  })
  it('walks mixed buttons and href anchors without consuming other native keys or modifiers', async () => {
    const { client } = await loadClient(),
      walk = client.__pure.navigateMenuLinks
    const items = [{ focus: vi.fn() }, { focus: vi.fn() }, { focus: vi.fn() }]
    const currentTarget = { querySelectorAll: vi.fn(() => items), ownerDocument: { activeElement: items[0] } }
    const event = (key: string, modifiers = {}) => ({
      key,
      currentTarget,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      ...modifiers,
    })
    const down = event('ArrowDown')
    walk(down)
    expect(items[1]!.focus).toHaveBeenCalledTimes(1)
    expect(down.preventDefault).toHaveBeenCalledTimes(1)
    walk(event('End'))
    expect(items[2]!.focus).toHaveBeenCalledTimes(1)
    const retry = { focus: vi.fn() },
      menu = { querySelectorAll: () => [...items, retry], ownerDocument: currentTarget.ownerDocument }
    const withRetry = { ...currentTarget, closest: () => menu }
    walk({ ...event('End'), currentTarget: withRetry })
    expect(retry.focus).toHaveBeenCalledTimes(1)
    walk(event('Home'))
    expect(items[0]!.focus).toHaveBeenCalledTimes(1)
    for (const e of [event('Tab'), event('Enter'), event('Escape'), event('ArrowDown', { ctrlKey: true })]) {
      walk(e)
      expect(e.preventDefault).not.toHaveBeenCalled()
    }
  })
})
