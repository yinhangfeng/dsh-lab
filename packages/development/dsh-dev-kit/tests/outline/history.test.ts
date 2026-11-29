/**
 * 上滑分页的闸门：判错了，面板会在顶部连发请求，把整个会话一次拉完。
 */
import { describe, expect, it } from 'vitest'
import { HISTORY_TOP_PX, nextArmed, shouldRequestOlder } from '../../src/client/outline/model/history.ts'

const ready = {
  armed: true,
  scrollTop: 0,
  hasMore: true,
  loading: false,
  visible: true,
} as const

describe('nextArmed', () => {
  it('arms once the reader leaves the top', () => {
    expect(nextArmed(false, HISTORY_TOP_PX + 1)).toBe(true)
  })

  it('stays armed while the reader is still at the top', () => {
    expect(nextArmed(true, 0)).toBe(true)
  })

  it('does not arm from the top band itself', () => {
    expect(nextArmed(false, HISTORY_TOP_PX)).toBe(false)
    expect(nextArmed(false, 0)).toBe(false)
  })
})

describe('shouldRequestOlder', () => {
  it('requests one page at the top with history left', () => {
    expect(shouldRequestOlder(ready)).toBe(true)
  })

  it('refuses without an upward gesture since the last request', () => {
    expect(shouldRequestOlder({ ...ready, armed: false })).toBe(false)
  })

  it('refuses away from the top', () => {
    expect(shouldRequestOlder({ ...ready, scrollTop: HISTORY_TOP_PX + 1 })).toBe(false)
  })

  it('refuses while a page is already loading', () => {
    expect(shouldRequestOlder({ ...ready, loading: true })).toBe(false)
  })

  it('refuses at the start of history', () => {
    expect(shouldRequestOlder({ ...ready, hasMore: false })).toBe(false)
  })

  it('refuses from a hidden pane', () => {
    expect(shouldRequestOlder({ ...ready, visible: false })).toBe(false)
  })
})
