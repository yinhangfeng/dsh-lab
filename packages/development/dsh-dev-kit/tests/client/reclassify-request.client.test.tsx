// @vitest-environment jsdom
/**
 * The request store between the Session menu and the category list: a click publishes
 * one request, the view retires exactly the one it handled, and a newer click survives.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  clearReclassify,
  reclassifyRequest,
  requestReclassify,
  subscribeReclassify,
} from '../../src/client/organization/reclassify-request.ts'

describe('reclassify request store', () => {
  it('publishes a request, notifies subscribers and retires only the handled serial', () => {
    const listener = vi.fn()
    const stop = subscribeReclassify(listener)
    requestReclassify('a')
    const first = reclassifyRequest()!
    expect(first.sessionId).toBe('a')
    expect(listener).toHaveBeenCalledTimes(1)

    // A newer click while the first is still pending keeps the newer one.
    requestReclassify('b')
    const second = reclassifyRequest()!
    expect(second.sessionId).toBe('b')
    clearReclassify(first.serial)
    expect(reclassifyRequest()).toBe(second)

    // The stale clear above notified nobody; only the handled one publishes again.
    clearReclassify(second.serial)
    expect(reclassifyRequest()).toBeUndefined()
    expect(listener).toHaveBeenCalledTimes(3)
    stop()
    requestReclassify('c')
    expect(listener).toHaveBeenCalledTimes(3)
    clearReclassify(reclassifyRequest()!.serial)
  })
})
