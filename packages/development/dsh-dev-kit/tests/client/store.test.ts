import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadClient, snapshot } from './harness.ts'

const flush = async () => {
  for (let index = 0; index < 12; index++) await Promise.resolve()
}
const response = (data = snapshot()) => ({ status: 200, ok: true, text: async () => JSON.stringify(data) })
afterEach(() => {
  vi.useRealTimers()
})

describe('visible bounded snapshot store', () => {
  it('shares one request, passes revision and cookies, and stops when hidden', async () => {
    vi.useFakeTimers()
    const { client } = await loadClient()
    const fetch = vi.fn().mockResolvedValueOnce(response()).mockResolvedValue({ status: 304 })
    const store = client.__pure.createDirectoryStore({
      routeUrl: () => 'https://host/proxy/dev-kit/api/directories',
      fetch,
    })
    const listener = vi.fn(),
      unsubscribe = store.subscribe('seat', listener)
    expect(fetch).not.toHaveBeenCalled()
    const first = store.retain('seat'),
      second = store.retain('seat')
    expect(fetch).toHaveBeenCalledTimes(1)
    await flush()
    expect(store.getSnapshot('seat').status).toBe('ready')
    expect(fetch.mock.calls[0]![1]).toMatchObject({ method: 'GET', credentials: 'same-origin', cache: 'no-store' })
    const cached = store.getSnapshot('seat').snapshot
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(new URL(fetch.mock.calls[1]![0]).searchParams.get('revision')).toBe('one')
    expect(store.getSnapshot('seat').snapshot).toBe(cached)
    first.dispose()
    second.dispose()
    unsubscribe()
    await vi.advanceTimersByTimeAsync(10000)
    expect(fetch).toHaveBeenCalledTimes(2)
    store.dispose()
  })
  it('gates on page visibility and rejects a late aborted response', async () => {
    vi.useFakeTimers()
    const { client } = await loadClient()
    let visibility: () => void = () => undefined
    const document = {
      visibilityState: 'hidden',
      addEventListener: vi.fn((_event, callback) => {
        visibility = callback
      }),
      removeEventListener: vi.fn(),
    }
    let resolve: (value: any) => void = () => undefined
    const fetch = vi.fn(
      (_url: string, _options: { signal: AbortSignal }) =>
        new Promise((done) => {
          resolve = done
        }),
    )
    const store = client.__pure.createDirectoryStore({
      routeUrl: () => 'https://host/dev-kit/api/directories',
      fetch,
      document,
    })
    const retained = store.retain('seat')
    expect(fetch).not.toHaveBeenCalled()
    document.visibilityState = 'visible'
    visibility()
    expect(fetch).toHaveBeenCalledTimes(1)
    const signal = fetch.mock.calls[0]![1].signal
    document.visibilityState = 'hidden'
    visibility()
    expect(signal.aborted).toBe(true)
    resolve(response())
    await flush()
    expect(store.getSnapshot('seat').snapshot).toBeUndefined()
    retained.dispose()
    store.dispose()
    store.dispose()
    expect(document.removeEventListener).toHaveBeenCalledTimes(1)
  })
  it('retains last good data across errors and rejects foreign/malformed snapshots', async () => {
    const { client } = await loadClient()
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce({ status: 403, ok: false })
      .mockResolvedValueOnce(response({ ...snapshot(), sessionId: 'foreign' }))
      .mockResolvedValueOnce({ status: 200, ok: true, text: async () => '{' })
    const store = client.__pure.createDirectoryStore({ routeUrl: () => 'https://host/dev-kit/api/directories', fetch })
    const retained = store.retain('seat')
    await flush()
    const good = store.getSnapshot('seat').snapshot
    store.refresh('seat')
    await flush()
    expect(store.getSnapshot('seat')).toEqual({ status: 'unavailable', snapshot: good })
    store.refresh('seat')
    await flush()
    expect(store.getSnapshot('seat')).toEqual({ status: 'invalid', snapshot: good })
    store.refresh('seat')
    await flush()
    expect(store.getSnapshot('seat').status).toBe('invalid')
    retained.dispose()
    store.dispose()
  })
  it('cancels an oversized streaming snapshot before accepting data', async () => {
    const { client } = await loadClient()
    const cancel = vi.fn(),
      releaseLock = vi.fn()
    const reader = {
      read: vi.fn().mockResolvedValue({ done: false, value: new Uint8Array(client.__pure.LIMITS.bytes + 1) }),
      cancel,
      releaseLock,
    }
    await expect(client.__pure.readSnapshotBody({ body: { getReader: () => reader } })).rejects.toThrow('invalid')
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(releaseLock).toHaveBeenCalledTimes(1)
  })
  it('bounds cache entries and refuses to evict an active seat', async () => {
    const { client } = await loadClient()
    const fetch = vi.fn(() => new Promise(() => undefined))
    const store = client.__pure.createDirectoryStore({ routeUrl: () => 'https://host/dev-kit/api/directories', fetch })
    const retained = Array.from({ length: 8 }, (_, index) => store.retain(`seat-${index}`))
    expect(store.retain('extra').value.status).toBe('capacity')
    expect(store.size()).toBe(8)
    retained[0].dispose()
    const extra = store.retain('extra')
    expect(extra.value).toBeUndefined()
    expect(store.size()).toBe(8)
    expect(store.getSnapshot('seat-0').snapshot).toBeUndefined()
    extra.dispose()
    retained.forEach((item) => item.dispose())
    store.dispose()
  })
})
