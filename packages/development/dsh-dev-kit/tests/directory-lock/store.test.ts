import { describe, expect, it, vi } from 'vitest'
import { DirectoryLockStore, type StoredLocks } from '../../src/directory-lock/store.js'
import { LOCK_LIMITS } from '../../src/directory-lock/types.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function unit(seed?: unknown) {
  const records = new Map<string, unknown>()
  if (seed !== undefined) records.set('sessions', seed)
  return {
    records,
    loadAll: async () => ({ tables: { locks: Object.fromEntries(records) } }),
    putRecord: vi.fn(async (_table: string, key: string, value: unknown) => {
      records.set(key, structuredClone(value))
    }),
    deleteRecord: vi.fn(async (_table: string, key: string) => {
      records.delete(key)
    }),
    close: vi.fn(async () => {}),
  }
}

describe('directory lock store', () => {
  it('round-trips one pin per Session through a single owned record', async () => {
    const u = unit(),
      store = new DirectoryLockStore(u as never)
    await store.load()
    expect(store.get('seat')).toBeUndefined()

    await store.set('seat', '/workspace/a', 1_000)
    expect(store.get('seat')).toEqual({ path: '/workspace/a', at: 1_000 })
    expect(u.putRecord).toHaveBeenCalledTimes(1)

    const reloaded = new DirectoryLockStore(unit(u.records.get('sessions')) as never)
    await reloaded.load()
    expect(reloaded.get('seat')).toEqual({ path: '/workspace/a', at: 1_000 })
  })

  it('replaces a pin in place and reports whether a clear removed anything', async () => {
    const store = new DirectoryLockStore(unit() as never)
    await store.load()
    await store.set('seat', '/workspace/a', 1)
    await store.set('seat', '/workspace/b', 2)
    expect(store.get('seat')).toEqual({ path: '/workspace/b', at: 2 })
    await expect(store.clear('seat')).resolves.toBe(true)
    await expect(store.clear('seat')).resolves.toBe(false)
    expect(store.get('seat')).toBeUndefined()
  })

  it('keeps Sessions independent', async () => {
    const store = new DirectoryLockStore(unit() as never)
    await store.load()
    await store.set('one', '/workspace/a', 1)
    await store.set('two', '/workspace/b', 2)
    await store.clear('one')
    expect(store.get('two')).toEqual({ path: '/workspace/b', at: 2 })
  })

  it('retains concurrent sets for different Sessions in memory and on disk', async () => {
    const u = unit()
    const store = new DirectoryLockStore(u as never)
    await store.load()

    await Promise.all([store.set('one', '/workspace/a', 1), store.set('two', '/workspace/b', 2)])

    expect(store.get('one')).toEqual({ path: '/workspace/a', at: 1 })
    expect(store.get('two')).toEqual({ path: '/workspace/b', at: 2 })
    expect(u.records.get('sessions')).toEqual({
      schemaVersion: 1,
      locks: { one: { path: '/workspace/a', at: 1 }, two: { path: '/workspace/b', at: 2 } },
    })
  })

  it('does not let a concurrent clear discard another Session set', async () => {
    const u = unit()
    const store = new DirectoryLockStore(u as never)
    await store.load()
    await store.set('one', '/workspace/a', 1)

    const [, cleared] = await Promise.all([store.set('two', '/workspace/b', 2), store.clear('one')])

    expect(cleared).toBe(true)
    expect(store.get('one')).toBeUndefined()
    expect(store.get('two')).toEqual({ path: '/workspace/b', at: 2 })
    expect(u.records.get('sessions')).toEqual({
      schemaVersion: 1,
      locks: { two: { path: '/workspace/b', at: 2 } },
    })
  })

  it('clears a queued set for the same Session and reports the committed result', async () => {
    const u = unit()
    const store = new DirectoryLockStore(u as never)
    await store.load()

    const [, cleared, clearedAgain] = await Promise.all([
      store.set('seat', '/workspace/a', 1),
      store.clear('seat'),
      store.clear('seat'),
    ])

    expect(cleared).toBe(true)
    expect(clearedAgain).toBe(false)
    expect(store.get('seat')).toBeUndefined()
    expect(u.putRecord).toHaveBeenCalledTimes(2)
    expect(u.records.get('sessions')).toEqual({ schemaVersion: 1, locks: {} })
  })

  it('reports true only once for concurrent clears of an existing pin', async () => {
    const u = unit()
    const store = new DirectoryLockStore(u as never)
    await store.load()
    await store.set('seat', '/workspace/a', 1)

    await expect(Promise.all([store.clear('seat'), store.clear('seat')])).resolves.toEqual([true, false])
    expect(u.putRecord).toHaveBeenCalledTimes(2)
  })

  it('admits only one concurrent new Session into the last capacity slot', async () => {
    const locks = Object.fromEntries(
      Array.from({ length: LOCK_LIMITS.sessions - 1 }, (_, index) => [
        `seed-${index}`,
        { path: `/workspace/${index}`, at: index },
      ]),
    )
    const u = unit({ schemaVersion: 1, locks })
    const store = new DirectoryLockStore(u as never)
    await store.load()

    const results = await Promise.allSettled([store.set('one', '/workspace/a', 1), store.set('two', '/workspace/b', 2)])

    expect(results[0].status).toBe('fulfilled')
    expect(results[1]).toMatchObject({
      status: 'rejected',
      reason: new Error('Dev Kit directory lock capacity reached'),
    })
    expect(store.get('one')).toEqual({ path: '/workspace/a', at: 1 })
    expect(store.get('two')).toBeUndefined()
    expect(Object.keys((u.records.get('sessions') as StoredLocks).locks)).toHaveLength(LOCK_LIMITS.sessions)
    expect(u.putRecord).toHaveBeenCalledTimes(1)
  })

  it('allows a queued set to reuse capacity released by a preceding clear', async () => {
    const locks = Object.fromEntries(
      Array.from({ length: LOCK_LIMITS.sessions }, (_, index) => [
        `seed-${index}`,
        { path: `/workspace/${index}`, at: index },
      ]),
    )
    const u = unit({ schemaVersion: 1, locks })
    const store = new DirectoryLockStore(u as never)
    await store.load()

    await expect(Promise.all([store.clear('seed-0'), store.set('new', '/workspace/new', 1)])).resolves.toEqual([
      true,
      { path: '/workspace/new', at: 1 },
    ])
    expect(store.get('seed-0')).toBeUndefined()
    expect(store.get('new')).toEqual({ path: '/workspace/new', at: 1 })
    expect(Object.keys((u.records.get('sessions') as StoredLocks).locks)).toHaveLength(LOCK_LIMITS.sessions)
  })

  it('keeps later queued mutations after a failed write without publishing the failed pin', async () => {
    const u = unit()
    const store = new DirectoryLockStore(u as never)
    await store.load()
    await store.set('seed', '/workspace/seed', 0)
    u.putRecord.mockRejectedValueOnce(new Error('disk'))

    const results = await Promise.allSettled([
      store.set('failed', '/workspace/failed', 1),
      store.set('one', '/workspace/a', 2),
      store.clear('seed'),
      store.set('two', '/workspace/b', 3),
    ])

    expect(results[0]).toMatchObject({ status: 'rejected', reason: new Error('disk') })
    expect(results.slice(1).map((result) => result.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled'])
    expect(store.get('failed')).toBeUndefined()
    expect(store.get('seed')).toBeUndefined()
    expect(store.get('one')).toEqual({ path: '/workspace/a', at: 2 })
    expect(store.get('two')).toEqual({ path: '/workspace/b', at: 3 })
    expect(u.records.get('sessions')).toEqual({
      schemaVersion: 1,
      locks: { one: { path: '/workspace/a', at: 2 }, two: { path: '/workspace/b', at: 3 } },
    })
  })

  it('publishes each mutation only after durability and closes after the full queued mutation', async () => {
    const u = unit()
    const store = new DirectoryLockStore(u as never)
    await store.load()
    const firstStarted = deferred()
    const firstAccepted = deferred()
    const secondStarted = deferred()
    const secondAccepted = deferred()
    u.putRecord
      .mockImplementationOnce(async (_table, key, value) => {
        firstStarted.resolve()
        await firstAccepted.promise
        u.records.set(key, structuredClone(value))
      })
      .mockImplementationOnce(async (_table, key, value) => {
        secondStarted.resolve()
        await secondAccepted.promise
        u.records.set(key, structuredClone(value))
      })
    const first = store.set('one', '/workspace/a', 1)
    const second = store.set('two', '/workspace/b', 2)
    const closing = store.close()

    await firstStarted.promise
    expect(store.get('one')).toBeUndefined()
    expect(store.get('two')).toBeUndefined()
    expect(u.putRecord).toHaveBeenCalledTimes(1)
    expect(u.close).not.toHaveBeenCalled()
    firstAccepted.resolve()
    await first
    await secondStarted.promise
    expect(store.get('one')).toEqual({ path: '/workspace/a', at: 1 })
    expect(store.get('two')).toBeUndefined()
    expect(u.close).not.toHaveBeenCalled()
    u.close.mockImplementationOnce(async () => {
      expect(store.get('one')).toEqual({ path: '/workspace/a', at: 1 })
      expect(store.get('two')).toEqual({ path: '/workspace/b', at: 2 })
    })
    secondAccepted.resolve()
    await Promise.all([second, closing])
    expect(u.close).toHaveBeenCalledTimes(1)
    expect(u.records.get('sessions')).toEqual({
      schemaVersion: 1,
      locks: { one: { path: '/workspace/a', at: 1 }, two: { path: '/workspace/b', at: 2 } },
    })
  })

  it('retains a pin until a clear is durable and publishes its deletion before close', async () => {
    const u = unit()
    const store = new DirectoryLockStore(u as never)
    await store.load()
    await store.set('seat', '/workspace/a', 1)
    const started = deferred()
    const accepted = deferred()
    u.putRecord.mockImplementationOnce(async (_table, key, value) => {
      started.resolve()
      await accepted.promise
      u.records.set(key, structuredClone(value))
    })
    const clearing = store.clear('seat')
    const closing = store.close()

    await started.promise
    expect(store.get('seat')).toEqual({ path: '/workspace/a', at: 1 })
    expect(u.close).not.toHaveBeenCalled()
    u.close.mockImplementationOnce(async () => {
      expect(store.get('seat')).toBeUndefined()
    })
    accepted.resolve()
    await expect(clearing).resolves.toBe(true)
    await closing
    expect(u.records.get('sessions')).toEqual({ schemaVersion: 1, locks: {} })
    expect(u.close).toHaveBeenCalledTimes(1)
  })

  it('keeps a failed clear out of memory and lets its queued successor remove the pin', async () => {
    const u = unit()
    const store = new DirectoryLockStore(u as never)
    await store.load()
    await store.set('seat', '/workspace/a', 1)
    const started = deferred()
    const rejected = deferred()
    u.putRecord.mockImplementationOnce(async () => {
      started.resolve()
      await rejected.promise
      throw new Error('disk')
    })
    const failed = expect(store.clear('seat')).rejects.toThrow('disk')
    const replacement = store.set('two', '/workspace/b', 2)
    const clearing = store.clear('seat')

    await started.promise
    expect(store.get('seat')).toEqual({ path: '/workspace/a', at: 1 })
    expect(store.get('two')).toBeUndefined()
    rejected.resolve()
    await Promise.all([failed, replacement])
    await expect(clearing).resolves.toBe(true)
    expect(store.get('seat')).toBeUndefined()
    expect(store.get('two')).toEqual({ path: '/workspace/b', at: 2 })
    expect(u.records.get('sessions')).toEqual({
      schemaVersion: 1,
      locks: { two: { path: '/workspace/b', at: 2 } },
    })
  })

  it('closes after a rejected in-flight write and its queued successor settle', async () => {
    const u = unit()
    const store = new DirectoryLockStore(u as never)
    await store.load()
    const started = deferred()
    const rejected = deferred()
    u.putRecord.mockImplementationOnce(async () => {
      started.resolve()
      await rejected.promise
      throw new Error('disk')
    })
    const failed = expect(store.set('failed', '/workspace/failed', 1)).rejects.toThrow('disk')
    const accepted = store.set('seat', '/workspace/a', 2)
    const closing = store.close()

    await started.promise
    expect(u.close).not.toHaveBeenCalled()
    rejected.resolve()
    await Promise.all([failed, accepted, closing])
    expect(store.get('failed')).toBeUndefined()
    expect(store.get('seat')).toEqual({ path: '/workspace/a', at: 2 })
    expect(u.close).toHaveBeenCalledTimes(1)
  })

  it('rejects a persisted record it cannot trust instead of serving it', async () => {
    const store = new DirectoryLockStore(unit({ schemaVersion: 1, locks: { seat: { path: 42 } } }) as never)
    await expect(store.load()).rejects.toThrow('Invalid Dev Kit directory lock record')
  })

  it('refuses writes before the record is loaded', async () => {
    const store = new DirectoryLockStore(unit() as never)
    await expect(store.set('seat', '/workspace/a', 1)).rejects.toThrow('not loaded')
  })

  it('keeps the last accepted value when the medium rejects a write', async () => {
    const u = unit()
    const store = new DirectoryLockStore(u as never)
    await store.load()
    await store.set('seat', '/workspace/a', 1)
    u.putRecord.mockRejectedValueOnce(new Error('disk'))
    await expect(store.set('seat', '/workspace/b', 2)).rejects.toThrow('disk')
    expect(store.get('seat')).toEqual({ path: '/workspace/a', at: 1 })
  })
})
