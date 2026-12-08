import { describe, expect, it, vi } from 'vitest'
import { trackModelUsage } from '../../src/model-usage/tracker.js'

/** Capture the listener the tracker registers, so the counting rule can be driven directly. */
function harness() {
  let listener:
    | ((
        options: { provider: string; model: string; purpose?: string; reasoningEffort?: string },
        next: () => unknown,
      ) => unknown)
    | undefined
  const off = vi.fn()
  const ctx = {
    on: (name: string, registered: typeof listener, options: { global?: boolean }) => {
      expect(name).toBe('llm/stream')
      expect(options.global).toBe(true)
      listener = registered
      return off
    },
  }
  const record = vi.fn()
  const store = { record } as never
  const dispose = trackModelUsage(ctx as never, store)
  return {
    record,
    off,
    dispose,
    emit: (options: { provider: string; model: string; purpose?: string; reasoningEffort?: string }) => {
      const next = vi.fn(() => 'downstream')
      const result = listener?.(options, next)
      return { result, next }
    },
  }
}

describe('model usage tracker', () => {
  it('counts a purpose-less request and forwards the waterfall untouched', () => {
    const h = harness()
    const { result, next } = h.emit({ provider: 'acme', model: 'flash' })
    expect(h.record).toHaveBeenCalledWith('acme', 'flash', {})
    // The waterfall must reach the adapter: returning anything but next() would short-circuit it.
    expect(next).toHaveBeenCalledTimes(1)
    expect(result).toBe('downstream')
  })

  it('ignores background requests that only ride along on the Session model', () => {
    const h = harness()
    for (const purpose of ['session-title', 'compaction', 'auto-review']) {
      const { next } = h.emit({ provider: 'acme', model: 'flash', purpose })
      expect(next).toHaveBeenCalledTimes(1)
    }
    expect(h.record).not.toHaveBeenCalled()
  })

  it('remembers the effort the request ran with, and forwards a provider-default run as none', () => {
    const h = harness()
    h.emit({ provider: 'acme', model: 'flash', reasoningEffort: 'high' })
    expect(h.record).toHaveBeenLastCalledWith('acme', 'flash', { reasoningEffort: 'high' })
    h.emit({ provider: 'acme', model: 'flash' })
    expect(h.record).toHaveBeenLastCalledWith('acme', 'flash', {})
  })

  it('returns the registration disposer', () => {
    const h = harness()
    expect(h.dispose).toBe(h.off)
  })
})
