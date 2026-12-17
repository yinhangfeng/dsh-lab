import { describe, expect, it, vi } from 'vitest'
import type { GitWorld } from '../../src/directory-activity/git.js'
import { CHECKOUT_STATUS_TTL_MS, CheckoutStatusCache } from '../../src/directory-activity/git-status.js'
import { GIT_DEMAND_INTERVAL_MS } from '../../src/client/directory-store.ts'

const statusArgs = [
  'status',
  '--porcelain=v2',
  '--branch',
  '-z',
  '--untracked-files=normal',
  '--ignore-submodules=none',
]
const insideArgs = ['rev-parse', '--is-inside-work-tree']

function mockWorld() {
  const git = vi.fn<GitWorld['git']>().mockResolvedValue('')
  const world: GitWorld = {
    git,
    canonical: vi.fn(async () => {
      throw new Error('Unexpected canonical lookup')
    }),
    stat: vi.fn(async () => {
      throw new Error('Unexpected stat lookup')
    }),
    version: vi.fn(async () => {
      throw new Error('Unexpected version lookup')
    }),
  }
  return { git, world }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

describe('CheckoutStatusCache cache-only reads and negative cooldown', () => {
  it('peek never probes, flags an expired reading stale and isolates epochs', async () => {
    let now = 100
    const { world, git } = mockWorld()
    const cache = new CheckoutStatusCache(world, 2, 50, { now: () => now })
    expect(cache.peek('/a', 'one')).toEqual({ state: 'unknown', checkedAt: 0 })
    expect(git).not.toHaveBeenCalled()
    await cache.read('/a', 'one')
    expect(cache.peek('/a', 'one')).toEqual({ state: 'clean', checkedAt: 100 })
    expect(cache.peek('/a', 'two').state).toBe('unknown')
    // Expiry keeps the reading visible but marks it as an earlier one; a badge that
    // vanished would be indistinguishable from a checkout with no state.
    now = 150
    expect(cache.peek('/a', 'one')).toEqual({ state: 'clean', checkedAt: 100, stale: true })
    expect(git).toHaveBeenCalledTimes(1)
  })
  it('caches unknown until negative TTL completion boundary then refreshes', async () => {
    let now = 10
    const { world, git } = mockWorld()
    git.mockRejectedValueOnce(new Error('private'))
    const cache = new CheckoutStatusCache(world, 2, 5_000, { now: () => now })
    expect((await cache.read('/a')).state).toBe('unknown')
    now = 2_009
    expect((await cache.read('/a')).state).toBe('unknown')
    expect(git).toHaveBeenCalledTimes(1)
    now = 2_010
    expect((await cache.read('/a')).state).toBe('clean')
    expect(git).toHaveBeenCalledTimes(2)
  })
})

describe('CheckoutStatusCache readonly observations', () => {
  it('reports clean only for an explicitly empty successful status output', async () => {
    const { world, git } = mockWorld()
    const cache = new CheckoutStatusCache(world, 512, 5_000, { negativeTtlMs: 0, now: () => 123 })
    const result = await cache.read('/authorized/checkout', 'epoch-1')
    expect(result).toEqual({ state: 'clean', checkedAt: 123 })
    expect(Object.isFrozen(result)).toBe(true)
    expect(git.mock.calls).toEqual([['/authorized/checkout', statusArgs]])
    expect(world.canonical).not.toHaveBeenCalled()
    expect(world.stat).not.toHaveBeenCalled()
    expect(world.version).not.toHaveBeenCalled()
  })

  it.each([
    ['unstaged', ' M tracked.txt\0'],
    ['staged', 'M  tracked.txt\0'],
    ['untracked', '?? new directory/\0'],
    ['rename', 'R  new name\0old name\0'],
    ['submodule', ' M nested-submodule\0'],
    ['conflict', 'UU conflict.txt\0'],
    ['unusual filename', '?? private\n目录 ? \\"file\\"\0'],
    ['opaque nonempty', ' '],
  ])('reports dirty for %s without parsing or returning filenames', async (_label, output) => {
    const { world, git } = mockWorld()
    git.mockResolvedValue(output)
    const cache = new CheckoutStatusCache(world, 2, 5_000, { negativeTtlMs: 0, now: () => 7 })
    const result = await cache.read('/authorized/checkout')
    expect(result).toEqual({ state: 'dirty', checkedAt: 7 })
    expect(Object.keys(result)).toEqual(['state', 'checkedAt'])
    expect(JSON.stringify(cache)).not.toContain(output)
    expect(git.mock.calls).toEqual([['/authorized/checkout', statusArgs]])
  })

  it.each([undefined, 'true', '', 'false\n', 'unexpected'])(
    'undefined status stays unknown for inconclusive inside-work-tree result %s',
    async (inside) => {
      const { world, git } = mockWorld()
      git.mockResolvedValueOnce(undefined).mockResolvedValueOnce(inside)
      const cache = new CheckoutStatusCache(world, 2, 5_000, { negativeTtlMs: 0, now: () => 9 })
      expect(await cache.read('/authorized/checkout')).toEqual({ state: 'unknown', checkedAt: 9 })
      expect(git.mock.calls).toEqual([
        ['/authorized/checkout', statusArgs],
        ['/authorized/checkout', insideArgs],
      ])
    },
  )

  it('reports non-git only for explicit false and caches that observation', async () => {
    const { world, git } = mockWorld()
    git.mockResolvedValueOnce(undefined).mockResolvedValueOnce('false')
    const cache = new CheckoutStatusCache(world, 2, 5_000, { now: () => 10 })
    expect(await cache.read('/authorized/not-a-worktree')).toEqual({ state: 'non-git', checkedAt: 10 })
    expect(await cache.read('/authorized/not-a-worktree')).toEqual({ state: 'non-git', checkedAt: 10 })
    expect(git).toHaveBeenCalledTimes(2)
  })

  it('does not cache unknown, allowing an immediate successful retry', async () => {
    const { world, git } = mockWorld()
    git.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockResolvedValueOnce('')
    const cache = new CheckoutStatusCache(world, 2, 5_000, { negativeTtlMs: 0, now: () => 20 })
    expect((await cache.read('/authorized/checkout')).state).toBe('unknown')
    expect((await cache.read('/authorized/checkout')).state).toBe('clean')
    expect(git).toHaveBeenCalledTimes(3)
  })

  it('redacts rejected process/deadline/cleanup errors and retries immediately', async () => {
    const { world, git } = mockWorld()
    git.mockRejectedValueOnce(new Error('private command and filenames')).mockResolvedValueOnce('?? retry\0')
    const cache = new CheckoutStatusCache(world, 2, 5_000, { negativeTtlMs: 0, now: () => 21 })
    expect(await cache.read('/authorized/checkout')).toEqual({ state: 'unknown', checkedAt: 21 })
    expect(git).toHaveBeenCalledTimes(1)
    expect((await cache.read('/authorized/checkout')).state).toBe('dirty')
    expect(git).toHaveBeenCalledTimes(2)
  })

  it('keeps a failed non-git probe unknown', async () => {
    const { world, git } = mockWorld()
    git.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('private error'))
    const cache = new CheckoutStatusCache(world, 2, 5_000, { negativeTtlMs: 0, now: () => 22 })
    expect(await cache.read('/authorized/checkout')).toEqual({ state: 'unknown', checkedAt: 22 })
    expect((await cache.read('/authorized/checkout')).state).toBe('clean')
  })
})

describe('CheckoutStatusCache TTL, bounds and checkout epochs', () => {
  it('uses the default clock and default TTL, expiring exactly at the boundary', async () => {
    const clock = vi.spyOn(Date, 'now')
    try {
      clock.mockReturnValue(100)
      const { world, git } = mockWorld()
      const cache = new CheckoutStatusCache(world)
      expect(await cache.read('/authorized/checkout')).toEqual({ state: 'clean', checkedAt: 100 })
      clock.mockReturnValue(100 + CHECKOUT_STATUS_TTL_MS - 1)
      expect((await cache.read('/authorized/checkout')).checkedAt).toBe(100)
      expect(git).toHaveBeenCalledTimes(1)
      git.mockResolvedValue(' M changed\0')
      clock.mockReturnValue(100 + CHECKOUT_STATUS_TTL_MS)
      expect(await cache.read('/authorized/checkout')).toEqual({
        state: 'dirty',
        checkedAt: 100 + CHECKOUT_STATUS_TTL_MS,
      })
      expect(git).toHaveBeenCalledTimes(2)
    } finally {
      clock.mockRestore()
    }
  })

  it('keeps the readable status window longer than the client demand interval', () => {
    expect(CHECKOUT_STATUS_TTL_MS).toBeGreaterThan(GIT_DEMAND_INTERVAL_MS)
  })

  it('keeps a readable value past the freshness window instead of blanking', async () => {
    // The reader only peeks; probes are a separate throttled pass. If the TTL were
    // shorter than gate + probe time, `peek` would answer `unknown` for part of every
    // cycle and the Git badges would disappear and reappear.
    const REFRESH_GATE_MS = 5_000
    const PROBE_STARTS_PER_SECOND = 4
    const MAX_PROBED_PATHS = 17
    // One pass reads the status for every path and re-resolves the identity of each
    // due path (three Git calls for a full identity probe); both probe families share
    // the one budgeted queue.
    const PROBES_PER_PATH = 4
    const worstCaseCycle = REFRESH_GATE_MS + ((MAX_PROBED_PATHS * PROBES_PER_PATH) / PROBE_STARTS_PER_SECOND) * 1_000
    expect(CHECKOUT_STATUS_TTL_MS).toBeGreaterThan(worstCaseCycle)

    let now = 1_000
    const { world } = mockWorld()
    const cache = new CheckoutStatusCache(world, 512, CHECKOUT_STATUS_TTL_MS, { now: () => now })
    await cache.read('/authorized/checkout')
    // A peek anywhere inside the slowest refresh cycle must still see the observation.
    for (const offset of [1, REFRESH_GATE_MS, worstCaseCycle - 1]) {
      now = 1_000 + offset
      expect(cache.peek('/authorized/checkout').state).toBe('clean')
    }
    now = 1_000 + CHECKOUT_STATUS_TTL_MS
    // Past the window the reading survives, flagged: the reader never loses the badge.
    expect(cache.peek('/authorized/checkout')).toEqual({ state: 'clean', checkedAt: 1_000, stale: true })
  })

  it('sets checkedAt and the TTL from completed observation rather than process start', async () => {
    let now = 10
    const { world, git } = mockWorld()
    const probe = deferred<string | undefined>()
    git.mockReturnValueOnce(probe.promise)
    const cache = new CheckoutStatusCache(world, 2, 50, { negativeTtlMs: 0, now: () => now })
    const first = cache.read('/authorized/checkout')
    now = 1_000
    probe.resolve('')
    expect(await first).toEqual({ state: 'clean', checkedAt: 1_000 })
    now = 1_049
    expect((await cache.read('/authorized/checkout')).checkedAt).toBe(1_000)
    expect(git).toHaveBeenCalledTimes(1)
    now = 1_050
    expect((await cache.read('/authorized/checkout')).checkedAt).toBe(1_050)
    expect(git).toHaveBeenCalledTimes(2)
  })

  it('does not fall back to stale clean after an expired probe fails', async () => {
    let now = 100
    const { world, git } = mockWorld()
    const cache = new CheckoutStatusCache(world, 2, 10, { negativeTtlMs: 0, now: () => now })
    expect((await cache.read('/authorized/checkout')).state).toBe('clean')
    now = 110
    git.mockRejectedValueOnce(new Error('deadline')).mockResolvedValueOnce(' M changed\0')
    expect(await cache.read('/authorized/checkout')).toEqual({ state: 'unknown', checkedAt: 110 })
    expect((await cache.read('/authorized/checkout')).state).toBe('dirty')
  })

  it('rechecks rather than retaining a future observation after clock rollback', async () => {
    let now = 100
    const { world, git } = mockWorld()
    const cache = new CheckoutStatusCache(world, 2, 5_000, { negativeTtlMs: 0, now: () => now })
    await cache.read('/authorized/checkout')
    now = 99
    git.mockResolvedValue(' M changed\0')
    expect(await cache.read('/authorized/checkout')).toEqual({ state: 'dirty', checkedAt: 99 })
    expect(git).toHaveBeenCalledTimes(2)
  })

  it('bounds completed observations with least-recently-used eviction', async () => {
    const { world, git } = mockWorld()
    const cache = new CheckoutStatusCache(world, 2, 5_000, { negativeTtlMs: 0, now: () => 1 })
    await cache.read('/authorized/a')
    await cache.read('/authorized/b')
    await cache.read('/authorized/a')
    await cache.read('/authorized/c')
    await cache.read('/authorized/a')
    expect(git).toHaveBeenCalledTimes(3)
    await cache.read('/authorized/b')
    expect(git).toHaveBeenCalledTimes(4)
  })

  it('defaults to a bounded 512-entry completed cache', async () => {
    const { world, git } = mockWorld()
    const cache = new CheckoutStatusCache(world)
    for (let i = 0; i < 513; i++) await cache.read(`/authorized/checkout-${i}`)
    await cache.read('/authorized/checkout-512')
    expect(git).toHaveBeenCalledTimes(513)
    await cache.read('/authorized/checkout-0')
    expect(git).toHaveBeenCalledTimes(514)
  })

  it('isolates each root and identity epoch, including omitted versus empty identity', async () => {
    const { world, git } = mockWorld()
    git.mockResolvedValueOnce('').mockResolvedValueOnce(' M new epoch\0').mockResolvedValueOnce('')
    const cache = new CheckoutStatusCache(world, 8, 5_000, { negativeTtlMs: 0, now: () => 1 })
    expect((await cache.read('/authorized/a', 'old')).state).toBe('clean')
    expect((await cache.read('/authorized/a', 'new')).state).toBe('dirty')
    expect((await cache.read('/authorized/b', 'old')).state).toBe('clean')
    expect((await cache.read('/authorized/a', 'old')).state).toBe('clean')
    expect((await cache.read('/authorized/a', 'new')).state).toBe('dirty')
    await cache.read('/authorized/a')
    await cache.read('/authorized/a', '')
    expect(git).toHaveBeenCalledTimes(5)
  })

  it('uses collision-free tuple keys for roots and epochs', async () => {
    const { world, git } = mockWorld()
    const cache = new CheckoutStatusCache(world, 4, 5_000, { negativeTtlMs: 0, now: () => 1 })
    await cache.read('/authorized/a\0b', 'c')
    await cache.read('/authorized/a', 'b\0c')
    expect(git).toHaveBeenCalledTimes(2)
  })

  it.each([
    [0, 5_000],
    [2, 0],
  ])('can disable completed caching with size=%s, ttl=%s', async (size, ttl) => {
    const { world, git } = mockWorld()
    const probe = deferred<string | undefined>()
    git.mockReturnValueOnce(probe.promise)
    const cache = new CheckoutStatusCache(world, size, ttl, { negativeTtlMs: 0, now: () => 1 })
    const first = cache.read('/authorized/checkout')
    expect(cache.read('/authorized/checkout')).toBe(first)
    probe.resolve('')
    await first
    await cache.read('/authorized/checkout')
    expect(git).toHaveBeenCalledTimes(2)
  })

  it.each([-1, 0.5, NaN, Infinity])('rejects invalid capacity %s rather than silently unbounding the cache', (size) => {
    expect(() => new CheckoutStatusCache(mockWorld().world, size)).toThrow(RangeError)
  })

  it.each([-1, NaN, Infinity])('rejects invalid TTL %s', (ttl) => {
    expect(() => new CheckoutStatusCache(mockWorld().world, 2, ttl)).toThrow(RangeError)
  })
})

describe('CheckoutStatusCache inflight deduplication', () => {
  it('shares one pending process even after TTL elapsed', async () => {
    let now = 0
    const { world, git } = mockWorld()
    const probe = deferred<string | undefined>()
    git.mockReturnValueOnce(probe.promise)
    const cache = new CheckoutStatusCache(world, 2, 5, { negativeTtlMs: 0, now: () => now })
    const first = cache.read('/authorized/checkout', 'epoch')
    now = 100
    const second = cache.read('/authorized/checkout', 'epoch')
    expect(second).toBe(first)
    expect(git).toHaveBeenCalledTimes(1)
    probe.resolve('?? new\0')
    expect(await first).toEqual({ state: 'dirty', checkedAt: 100 })
    expect(await second).toEqual(await first)
  })

  it('keeps inflight deduplication independent of capacity eviction', async () => {
    const { world, git } = mockWorld()
    const probe = deferred<string | undefined>()
    git.mockReturnValueOnce(probe.promise)
    const cache = new CheckoutStatusCache(world, 1, 5_000, { negativeTtlMs: 0, now: () => 1 })
    const first = cache.read('/authorized/a')
    await cache.read('/authorized/b')
    await cache.read('/authorized/c')
    expect(cache.read('/authorized/a')).toBe(first)
    expect(git).toHaveBeenCalledTimes(3)
    probe.resolve('')
    await first
    await cache.read('/authorized/a')
    expect(git).toHaveBeenCalledTimes(3)
  })

  it('shares a failed inflight result and releases it for retry', async () => {
    const { world, git } = mockWorld()
    const probe = deferred<string | undefined>()
    git.mockReturnValueOnce(probe.promise)
    const cache = new CheckoutStatusCache(world, 2, 5_000, { negativeTtlMs: 0, now: () => 1 })
    const first = cache.read('/authorized/checkout')
    const second = cache.read('/authorized/checkout')
    probe.reject(new Error('private failure'))
    expect(await first).toEqual({ state: 'unknown', checkedAt: 1 })
    expect(await second).toEqual({ state: 'unknown', checkedAt: 1 })
    expect((await cache.read('/authorized/checkout')).state).toBe('clean')
    expect(git).toHaveBeenCalledTimes(2)
  })

  it('cannot let an old epoch completion overwrite the new epoch result', async () => {
    const { world, git } = mockWorld()
    const old = deferred<string | undefined>()
    const fresh = deferred<string | undefined>()
    git.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
    const cache = new CheckoutStatusCache(world, 2, 5_000, { negativeTtlMs: 0, now: () => 1 })
    const oldRead = cache.read('/authorized/checkout', 'old')
    const freshRead = cache.read('/authorized/checkout', 'fresh')
    expect(freshRead).not.toBe(oldRead)
    fresh.resolve(' M replacement\0')
    expect((await freshRead).state).toBe('dirty')
    old.resolve('')
    expect((await oldRead).state).toBe('clean')
    expect((await cache.read('/authorized/checkout', 'fresh')).state).toBe('dirty')
    expect(git).toHaveBeenCalledTimes(2)
  })
})
