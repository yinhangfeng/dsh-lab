import { describe, expect, it, vi } from 'vitest'
import {
  OrganizationRequestRegistry,
  type OrganizationRequestKey,
} from '../../src/session-organization/request-registry.js'

function deferred<T = string>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => {
    resolve = yes
  })
  return { promise, resolve }
}
const key = (owner: object, extra: Partial<OrganizationRequestKey> = {}): OrganizationRequestKey => ({
  owner,
  workspaceId: 'ws',
  watermark: 1,
  inputDigest: 'sha-1',
  configGeneration: 1,
  rosterFence: { assignmentRevision: 0, rosterRevision: 0, assignmentIntent: 0, rosterIntent: 0 },
  route: { provider: 'p', model: 'm' },
  attempt: 0,
  ...extra,
})

describe('organization exact-lifecycle request registry', () => {
  it('publishes before execution, deduplicates reentry and shares exactly one request among consumers', async () => {
    const registry = new OrganizationRequestRegistry<string>(),
      owner = {},
      spec = key(owner)
    let reentry = ''
    const run = vi.fn(async (context) => {
      reentry = registry.getOrStart(spec, async () => 'should never execute').id
      return context.id
    })
    const first = registry.getOrStart(spec, run),
      second = registry.getOrStart(spec, run)
    expect(first).toBe(second)
    expect(run).not.toHaveBeenCalled()
    expect(await Promise.all([first.wait(), second.wait()])).toEqual([first.id, first.id])
    expect(reentry).toBe(first.id)
    expect(run).toHaveBeenCalledTimes(1)
    expect(registry.getOrStart(spec, run)).toBe(first)
    expect(await first.wait()).toBe(first.id)
    await registry.close()
  })

  it('title waiter abort detaches only title while the group still receives the single shared result', async () => {
    const registry = new OrganizationRequestRegistry<string>(),
      gate = deferred(),
      started = deferred<void>()
    const run = vi.fn(async () => {
      started.resolve()
      return gate.promise
    })
    const job = registry.getOrStart(key({}), run),
      title = new AbortController()
    const titleWait = job.wait(title.signal),
      groupWait = job.wait()
    await started.promise
    title.abort(new Error('private title pin reason'))
    await expect(titleWait).rejects.toMatchObject({ code: 'cancelled' })
    expect(job.signal.aborted).toBe(false)
    gate.resolve('unified result')
    expect(await groupWait).toBe('unified result')
    expect(run).toHaveBeenCalledTimes(1)
    await registry.close()
  })

  it('new content supersedes an ignoring-abort old request and never admits its late result', async () => {
    const registry = new OrganizationRequestRegistry<string>(),
      owner = {},
      gate = deferred(),
      started = deferred<void>()
    const old = registry.getOrStart(key(owner), async () => {
      started.resolve()
      return gate.promise
    })
    await started.promise
    const newer = registry.getOrStart(key(owner, { watermark: 2, inputDigest: 'sha-2' }), async () => 'new')
    expect(old.signal.aborted).toBe(true)
    expect(old.isCurrent()).toBe(false)
    expect(await newer.wait()).toBe('new')
    gate.resolve('late old')
    await expect(old.promise).rejects.toMatchObject({ code: 'stale' })
    expect(() => registry.getOrStart(key(owner), async () => 'bad resurrection')).toThrow('stale')
    await registry.close()
  })

  it('never caches a failure: the same key can start fresh work after a rejection', async () => {
    const registry = new OrganizationRequestRegistry<string>(),
      owner = {},
      run = vi.fn(async () => {
        throw new Error('private provider detail')
      })
    const original = registry.getOrStart(key(owner), run)
    await expect(original.wait()).rejects.toMatchObject({
      code: 'request-failed',
      message: 'organization-registry:request-failed',
    })
    // A failed job is not an answer. Replaying it forever would silently drop this
    // prompt's title/classification until the watermark moved.
    const retryRun = vi.fn(async () => 'retry success')
    const retried = registry.getOrStart(key(owner), retryRun)
    expect(retried).not.toBe(original)
    expect(await retried.wait()).toBe('retry success')
    expect(retryRun).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(await retried.wait().catch(() => ''))).not.toContain('private')
    await registry.close()
  })

  it('does not redispatch an old same-watermark route/digest key after supersession', async () => {
    const registry = new OrganizationRequestRegistry<string>(),
      owner = {},
      run = vi.fn(async () => 'done')
    const original = key(owner)
    await registry.getOrStart(original, run).wait()
    await registry
      .getOrStart(key(owner, { inputDigest: 'other-digest', route: { provider: 'other', model: 'small' } }), run)
      .wait()
    expect(() => registry.getOrStart(original, run)).toThrow('stale')
    expect(run).toHaveBeenCalledTimes(2)
    await registry.close()
  })

  it('never shares work between distinct exact Session objects or distinct workspace/route/fence keys', async () => {
    const registry = new OrganizationRequestRegistry<string>(),
      owner = {},
      other = {},
      run = vi.fn(async () => 'ok')
    const first = registry.getOrStart(key(owner), run),
      second = registry.getOrStart(key(other), run)
    expect(first.id).not.toBe(second.id)
    await Promise.all([first.wait(), second.wait()])
    const moved = registry.getOrStart(
      key(owner, {
        workspaceId: 'other-ws',
        route: { provider: 'aux', model: 'tiny' },
        rosterFence: { assignmentRevision: 1, rosterRevision: 2, assignmentIntent: 1, rosterIntent: 2 },
      }),
      run,
    )
    expect(moved.id).not.toBe(first.id)
    expect(await moved.wait()).toBe('ok')
    expect(first.isCurrent()).toBe(false)
    await registry.close()
  })

  it('bounded Session cache never evicts active work and fails closed on expired same-key replay', async () => {
    const registry = new OrganizationRequestRegistry<string>({ maxSessions: 1 }),
      owner = {},
      other = {},
      gate = deferred(),
      started = deferred<void>()
    const running = registry.getOrStart(key(owner), async () => {
      started.resolve()
      return gate.promise
    })
    await started.promise
    expect(() => registry.getOrStart(key(other), async () => 'must not start')).toThrow('capacity')
    expect(running.signal.aborted).toBe(false)
    gate.resolve('done')
    await running.wait()
    await registry.getOrStart(key(other), async () => 'other').wait()
    expect(() => registry.getOrStart(key(owner), async () => 'must not repeat finished request')).toThrow('expired')
    expect(
      await registry
        .getOrStart(key(owner, { watermark: 2, inputDigest: 'new-sha' }), async () => 'future content')
        .wait(),
    ).toBe('future content')
    await registry.close()
  })

  it('session disposal, config invalidation, embedding fence and close deny late success; close drains owned jobs', async () => {
    for (const mode of ['dispose', 'invalidate', 'fence', 'close'] as const) {
      const registry = new OrganizationRequestRegistry<string>(),
        owner = {},
        gate = deferred(),
        started = deferred<void>()
      let live = true
      const job = registry.getOrStart(key(owner, { isCurrent: () => live }), async () => {
        started.resolve()
        return gate.promise
      })
      await started.promise
      let close: Promise<void> | undefined
      if (mode === 'dispose') registry.disposeSession(owner)
      else if (mode === 'invalidate') registry.invalidateAll()
      else if (mode === 'fence') live = false
      else close = registry.close()
      expect(job.isCurrent()).toBe(false)
      let drained = false
      if (close)
        void close.then(() => {
          drained = true
        })
      expect(drained).toBe(false)
      gate.resolve('late')
      await expect(job.wait()).rejects.toMatchObject({ code: 'stale' })
      await expect(job.promise).rejects.toMatchObject({ code: 'stale' })
      await (close ?? registry.close())
      if (close) expect(drained).toBe(true)
      expect(() => registry.getOrStart(key(owner), async () => 'no')).toThrow('closed')
    }
  })

  it('rejects malformed keys and does not evict active jobs within one Session', async () => {
    expect(() => new OrganizationRequestRegistry({ maxSessions: 0 })).toThrow('capacity')
    const registry = new OrganizationRequestRegistry<string>({ maxActivePerSession: 1 }),
      owner = {},
      gate = deferred(),
      started = deferred<void>()
    expect(() => registry.getOrStart(key(owner, { watermark: -1 }), async () => 'invalid')).toThrow('invalid-key')
    const running = registry.getOrStart(key(owner), async () => {
      started.resolve()
      return gate.promise
    })
    await started.promise
    expect(() =>
      registry.getOrStart(key(owner, { watermark: 2, inputDigest: 'new' }), async () => 'cannot admit'),
    ).toThrow('capacity')
    expect(running.signal.aborted).toBe(true)
    gate.resolve('late')
    await expect(running.promise).rejects.toMatchObject({ code: 'stale' })
    await registry.close()
  })
})
