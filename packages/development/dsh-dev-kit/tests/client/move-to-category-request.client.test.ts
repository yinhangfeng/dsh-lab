// @vitest-environment jsdom
/**
 * The request store between the Session menu and the frame-wide dialog: a click publishes
 * one request, the entry retires exactly the one it handled, and a newer click survives.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  clearMoveToCategory,
  moveToCategoryRequest,
  requestMoveToCategory,
  subscribeMoveToCategory,
} from '../../src/client/organization/move-to-category-request.ts'

describe('move-to-category request store', () => {
  it('publishes a request, notifies subscribers and retires only the handled serial', () => {
    const listener = vi.fn()
    const stop = subscribeMoveToCategory(listener)
    requestMoveToCategory('a')
    const first = moveToCategoryRequest()!
    expect(first.sessionId).toBe('a')
    expect(listener).toHaveBeenCalledTimes(1)

    // A newer click while the first is still pending keeps the newer one.
    requestMoveToCategory('b')
    const second = moveToCategoryRequest()!
    expect(second.sessionId).toBe('b')
    clearMoveToCategory(first.serial)
    expect(moveToCategoryRequest()).toBe(second)

    // The stale clear above notified nobody; only the handled one publishes again.
    clearMoveToCategory(second.serial)
    expect(moveToCategoryRequest()).toBeUndefined()
    expect(listener).toHaveBeenCalledTimes(3)
    stop()
    requestMoveToCategory('c')
    expect(listener).toHaveBeenCalledTimes(3)
    clearMoveToCategory(moveToCategoryRequest()!.serial)
  })
})
