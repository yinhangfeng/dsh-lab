import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { createOrganizationLifecycle, createOrganizationReadiness } from '../../src/session-organization/lifecycle.js'

const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('registry readiness ownership', () => {
  it('serializes rapid off/on across a pending readiness mount without a late old handle closing the new owner', async () => {
    const ctx = new Context()
    ctx.provide('workspaceRegistry', {})
    let enabled = true
    const opened = deferred(),
      closeFinished = deferred()
    const first = { dispose: vi.fn(() => closeFinished.promise) }
    const second = { dispose: vi.fn(async () => {}) }
    const open = vi
      .fn()
      .mockImplementationOnce(async () => {
        await opened.promise
        return first
      })
      .mockResolvedValueOnce(second)
    const lifecycle = createOrganizationReadiness(ctx, { enabled: () => enabled, open, report: vi.fn() })
    try {
      const starting = lifecycle.sync()
      await vi.waitFor(() => expect(open).toHaveBeenCalledOnce())
      enabled = false
      const off = lifecycle.sync()
      enabled = true
      const on = lifecycle.sync()
      opened.resolve()
      await vi.waitFor(() => expect(first.dispose).toHaveBeenCalledOnce())
      expect(open).toHaveBeenCalledOnce()
      closeFinished.resolve()
      await Promise.all([starting, off, on])
      expect(open).toHaveBeenCalledTimes(2)
      expect(lifecycle.current()).toBe(second)
      expect(first.dispose).toHaveBeenCalledOnce()
      await lifecycle.dispose()
      expect(second.dispose).toHaveBeenCalledOnce()
    } finally {
      opened.resolve()
      closeFinished.resolve()
      await lifecycle.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('drains an in-flight open when readiness disappears and replays only after the old child has cleaned up', async () => {
    const ctx = new Context()
    const remove = ctx.provide('workspaceRegistry', {})
    const opened = deferred()
    const first = { dispose: vi.fn(async () => {}) }
    const second = { dispose: vi.fn(async () => {}) }
    const open = vi
      .fn()
      .mockImplementationOnce(async () => {
        await opened.promise
        return first
      })
      .mockResolvedValueOnce(second)
    const lifecycle = createOrganizationReadiness(ctx, { enabled: () => true, open, report: vi.fn() })
    try {
      const starting = lifecycle.sync()
      await vi.waitFor(() => expect(open).toHaveBeenCalledOnce())
      const removed = remove()
      // The provider's async retirement has begun, but the child still owns its
      // pending open. A replacement service cannot bypass that child's cleanup.
      await new Promise<void>((resolve) => setImmediate(resolve))
      ctx.provide('workspaceRegistry', {})
      expect(open).toHaveBeenCalledOnce()
      opened.resolve()
      await starting
      await removed
      await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2))
      expect(first.dispose).toHaveBeenCalledOnce()
      expect(lifecycle.current()).toBe(second)
    } finally {
      opened.resolve()
      await lifecycle.dispose()
      await ctx.fiber.dispose()
    }
  })
})

describe('owned organization data lifecycle', () => {
  it('does not open a disabled module, and rehydrates only after prior close', async () => {
    let enabled = false
    const stopped = deferred()
    const first = { dispose: vi.fn(() => stopped.promise) }
    const second = { dispose: vi.fn(async () => {}) }
    const open = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    const lifecycle = createOrganizationLifecycle({ enabled: () => enabled, open, report: vi.fn() })
    await lifecycle.sync()
    expect(open).not.toHaveBeenCalled()
    enabled = true
    await lifecycle.sync()
    expect(lifecycle.current()).toBe(first)
    enabled = false
    const off = lifecycle.sync()
    expect(first.dispose).toHaveBeenCalledOnce()
    expect(lifecycle.current()).toBeUndefined()
    enabled = true
    const on = lifecycle.sync()
    await Promise.resolve()
    expect(open).toHaveBeenCalledOnce()
    stopped.resolve()
    await off
    await on
    expect(open).toHaveBeenCalledTimes(2)
    expect(lifecycle.current()).toBe(second)
    await lifecycle.dispose()
    expect(second.dispose).toHaveBeenCalledOnce()
  })
  it('disposes a late mount before honoring a rapid off/on', async () => {
    let enabled = true
    const ready = deferred()
    const late = { dispose: vi.fn(async () => {}) }
    const final = { dispose: vi.fn(async () => {}) }
    const open = vi
      .fn()
      .mockImplementationOnce(async () => {
        await ready.promise
        return late
      })
      .mockResolvedValueOnce(final)
    const lifecycle = createOrganizationLifecycle({ enabled: () => enabled, open, report: vi.fn() })
    const pending = lifecycle.sync()
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce())
    enabled = false
    const off = lifecycle.sync()
    enabled = true
    const on = lifecycle.sync()
    ready.resolve()
    await pending
    await off
    await on
    expect(late.dispose).toHaveBeenCalledOnce()
    expect(lifecycle.current()).toBe(final)
    await lifecycle.dispose()
  })
  it('disposal drains startup and never publishes a post-unload route owner', async () => {
    const ready = deferred()
    const late = { dispose: vi.fn(async () => {}) }
    const lifecycle = createOrganizationLifecycle({
      enabled: () => true,
      open: async () => {
        await ready.promise
        return late
      },
      report: vi.fn(),
    })
    const pending = lifecycle.sync()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const close = lifecycle.dispose()
    ready.resolve()
    await pending
    await close
    expect(late.dispose).toHaveBeenCalledOnce()
    expect(lifecycle.current()).toBeUndefined()
    expect(lifecycle.dispose()).toBe(close)
  })
  it('keeps failed startup retryable but does not reopen after unknown close failure', async () => {
    const report = vi.fn()
    const first = {
      dispose: vi.fn(async () => {
        throw new Error('private backend failure')
      }),
    }
    const open = vi.fn().mockRejectedValueOnce(new Error('private initialization')).mockResolvedValue(first)
    let enabled = true
    const lifecycle = createOrganizationLifecycle({ enabled: () => enabled, open, report })
    await lifecycle.sync()
    expect(report).toHaveBeenCalledOnce()
    await lifecycle.sync()
    expect(lifecycle.current()).toBe(first)
    enabled = false
    await lifecycle.sync()
    expect(report).toHaveBeenCalledTimes(2)
    enabled = true
    await lifecycle.sync()
    expect(open).toHaveBeenCalledTimes(2)
    expect(lifecycle.current()).toBeUndefined()
    await lifecycle.dispose()
  })
  it('does not allow a throwing diagnostic to become an unhandled startup rejection', async () => {
    const lifecycle = createOrganizationLifecycle({
      enabled: () => true,
      open: async () => {
        throw new Error('private')
      },
      report: () => {
        throw new Error('logger')
      },
    })
    await expect(lifecycle.sync()).resolves.toBeUndefined()
    await lifecycle.dispose()
  })
})
