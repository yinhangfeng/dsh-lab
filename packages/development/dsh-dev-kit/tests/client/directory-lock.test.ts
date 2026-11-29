import { describe, expect, it, vi } from 'vitest'
import { createDirectoryLockStore, type DirectoryLockStore } from '../../src/client/directory-lock.ts'
import type { DirectoryFetch } from '../../src/client/directory-types.ts'

/** vi.fn() keeps its own call-recording type; the store only needs the call shape. */
const asFetch = (mock: ReturnType<typeof vi.fn>) => mock as unknown as DirectoryFetch

function response(status: number, payload: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
  }
}

function storeWith(fetch: ReturnType<typeof vi.fn>, seats?: number): DirectoryLockStore {
  return createDirectoryLockStore({
    routeUrl: () => '/dev-kit/api/directory-lock',
    fetch: asFetch(fetch),
    ...(seats === undefined ? {} : { seats }),
  })
}

const settle = async () => {
  for (let index = 0; index < 8; index++) await Promise.resolve()
}

describe('directory lock store', () => {
  it('reads the pin for one seat and reports a missing pin as null', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response(200, { lock: { path: '/workspace/a', at: 5 } }))
      .mockResolvedValueOnce(response(200, { lock: null }))
    const store = storeWith(fetch)
    const first = store.retain('one')
    const second = store.retain('two')
    await settle()
    // A fresh retain carries no value; the snapshot is the read path until the Host answers.
    expect(first.value).toBeUndefined()
    expect(store.getSnapshot('one')).toEqual({ status: 'ready', lock: { path: '/workspace/a', at: 5 } })
    expect(store.getSnapshot('two')).toEqual({ status: 'ready', lock: null })
    first.dispose()
    second.dispose()
    store.dispose()
  })

  it('distinguishes an unavailable route from a failure and from an untrusted body', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response(503, { error: 'unavailable' }))
      .mockResolvedValueOnce(response(500, {}))
      .mockResolvedValueOnce(response(200, { lock: { path: 'relative', at: 5 } }))
      .mockResolvedValueOnce(response(200, { lock: { path: '/workspace/a', at: -1 } }))
      .mockResolvedValueOnce(response(200, 'not json'))
    const store = storeWith(fetch)
    const statuses: string[] = []
    for (const seat of ['a', 'b', 'c', 'd', 'e']) {
      const retained = store.retain(seat)
      await settle()
      statuses.push(store.getSnapshot(seat).status)
      retained.dispose()
    }
    expect(statuses).toEqual(['unavailable', 'failed', 'invalid', 'invalid', 'invalid'])
    store.dispose()
  })

  it('keeps the last known pin when a later read fails', async () => {
    const listeners: Array<() => void> = []
    const doc = {
      visibilityState: 'visible',
      addEventListener(_: string, fn: () => void) {
        listeners.push(fn)
      },
      removeEventListener() {},
    }
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response(200, { lock: { path: '/workspace/a', at: 5 } }))
      .mockResolvedValueOnce(response(500, {}))
    const store = createDirectoryLockStore({
      routeUrl: () => '/dev-kit/api/directory-lock',
      fetch: asFetch(fetch),
      document: doc as never,
    })
    const retained = store.retain('seat')
    await settle()
    expect(store.getSnapshot('seat').lock?.path).toBe('/workspace/a')
    // A visible page re-reads; the failure must not erase what the operator pinned.
    listeners[0]!()
    await settle()
    expect(store.getSnapshot('seat')).toEqual({ status: 'failed', lock: { path: '/workspace/a', at: 5 } })
    retained.dispose()
    store.dispose()
  })

  it('writes a pin and publishes the Host answer', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response(200, { lock: null }))
      .mockResolvedValueOnce(response(200, { lock: { path: '/workspace/b', at: 9 } }))
    const store = storeWith(fetch)
    const retained = store.retain('seat')
    await settle()
    await expect(store.set('seat', '/workspace/b')).resolves.toBe(true)
    expect(store.getSnapshot('seat').lock).toEqual({ path: '/workspace/b', at: 9 })
    retained.dispose()
    store.dispose()
  })

  it('reports a rejected write without inventing a new value', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response(200, { lock: { path: '/workspace/a', at: 5 } }))
      .mockResolvedValueOnce(response(400, { error: 'invalid-request' }))
      .mockResolvedValueOnce(response(200, { lock: 'nope' }))
    const store = storeWith(fetch)
    const retained = store.retain('seat')
    await settle()
    await expect(store.set('seat', '/workspace/b')).resolves.toBe(false)
    expect(store.getSnapshot('seat')).toEqual({ status: 'failed', lock: { path: '/workspace/a', at: 5 } })
    await expect(store.set('seat', null)).resolves.toBe(false)
    retained.dispose()
    store.dispose()
  })

  it('stops polling a hidden page and re-reads when it becomes visible again', async () => {
    let visible = 'hidden'
    const listeners: Array<() => void> = []
    const doc = {
      get visibilityState() {
        return visible
      },
      addEventListener(_: string, fn: () => void) {
        listeners.push(fn)
      },
      removeEventListener() {},
    }
    const fetch = vi.fn(async () => response(200, { lock: null }))
    const store = createDirectoryLockStore({
      routeUrl: () => '/dev-kit/api/directory-lock',
      fetch: asFetch(fetch),
      document: doc as never,
    })
    const retained = store.retain('seat')
    await settle()
    expect(fetch).not.toHaveBeenCalled()
    visible = 'visible'
    listeners[0]!()
    await settle()
    expect(fetch).toHaveBeenCalledTimes(1)
    retained.dispose()
    store.dispose()
  })

  it('reports capacity instead of evicting a seat that is still in use', async () => {
    const fetch = vi.fn(async () => response(200, { lock: null }))
    const store = storeWith(fetch, 1)
    const first = store.retain('one')
    const second = store.retain('two')
    await settle()
    // Capacity is reported by the retain result; an unregistered seat has no snapshot.
    expect(second.value?.status).toBe('capacity')
    expect(store.getSnapshot('two').status).toBe('loading')
    first.dispose()
    second.dispose()
    store.dispose()
  })

  it('drops a listener without losing the cached pin', async () => {
    const fetch = vi.fn(async () => response(200, { lock: { path: '/workspace/a', at: 1 } }))
    const store = storeWith(fetch)
    const retained = store.retain('seat')
    const listener = vi.fn()
    const unsubscribe = store.subscribe('seat', listener)
    await settle()
    expect(listener).toHaveBeenCalled()
    unsubscribe()
    retained.dispose()
    expect(store.getSnapshot('seat').lock?.path).toBe('/workspace/a')
    store.dispose()
  })
})
