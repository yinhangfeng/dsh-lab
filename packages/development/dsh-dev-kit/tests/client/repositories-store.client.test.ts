// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { waitFor } from '@testing-library/react'
import { createRepositoryIndexStore, validRepositoryIndex } from '../../src/client/repositories-store.ts'
import type { RepositoryIndex } from '../../src/repositories/types.js'

function index(root: string): RepositoryIndex {
  return {
    schemaVersion: 1,
    root,
    scannedAt: 1,
    notes: [],
    repos: [
      {
        id: 'owner/repo',
        name: 'repo',
        owner: 'owner',
        host: 'example.com',
        origin: null,
        primary: `${root}/repo`,
        checkouts: [{ path: `${root}/repo`, kind: 'primary', branch: 'main' }],
      },
    ],
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('repository catalog isolation', () => {
  it('does not serve A cached paths to B within the TTL', async () => {
    const fetch = vi.fn(async (url: string | URL | Request) =>
      Response.json(index(String(url).includes('sessionId=A') ? '/a' : '/b')),
    )
    const store = createRepositoryIndexStore({ fetch: fetch as typeof globalThis.fetch })
    store.ensure('A')
    await waitFor(() => expect(store.getSnapshot('A').status).toBe('ready'))
    store.ensure('A')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(store.getSnapshot('B').index).toBeUndefined()
    store.ensure('B')
    expect(store.getSnapshot('B').index).toBeUndefined()
    await waitFor(() => expect(store.getSnapshot('B').index?.root).toBe('/b'))
    expect(store.getSnapshot('A').index).toBeUndefined()
    expect(fetch).toHaveBeenCalledTimes(2)
    store.dispose()
  })

  it('supersedes an in-flight A and ignores its late success even if fetch ignores abort', async () => {
    const a = deferred<Response>()
    const b = deferred<Response>()
    const signals: AbortSignal[] = []
    const fetch = vi.fn((_url: unknown, init?: RequestInit) => {
      signals.push(init!.signal as AbortSignal)
      return signals.length === 1 ? a.promise : b.promise
    })
    const store = createRepositoryIndexStore({ fetch: fetch as typeof globalThis.fetch })
    store.ensure('A')
    store.ensure('B')
    expect(signals[0]!.aborted).toBe(true)
    b.resolve(Response.json(index('/b')))
    await waitFor(() => expect(store.getSnapshot('B').index?.root).toBe('/b'))
    a.resolve(Response.json(index('/a')))
    await a.promise
    expect(store.getSnapshot('B').index?.root).toBe('/b')
    store.dispose()
  })

  it.each(['cancel', 'dispose'] as const)('does not publish a late response after %s', async (action) => {
    const response = deferred<Response>()
    const store = createRepositoryIndexStore({ fetch: vi.fn(() => response.promise) as typeof fetch })
    const listener = vi.fn()
    store.subscribe(listener)
    store.ensure('A')
    if (action === 'cancel') store.cancel!('A')
    else store.dispose()
    const count = listener.mock.calls.length
    response.resolve(Response.json(index('/a')))
    await response.promise
    expect(listener).toHaveBeenCalledTimes(count)
    expect(store.getSnapshot('A').index).toBeUndefined()
    store.dispose()
  })

  it('retries after cancellation and expired cache without keeping failed indexes', async () => {
    let now = 0
    const fetch = vi.fn(async () => Response.json(index('/a')))
    const store = createRepositoryIndexStore({ fetch, now: () => now, ttlMs: 10 })
    store.ensure('A')
    await waitFor(() => expect(store.getSnapshot('A').status).toBe('ready'))
    now = 20
    store.ensure('A')
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(store.getSnapshot('A').status).toBe('ready'))
    fetch.mockImplementationOnce(async () => new Response('', { status: 503 }))
    store.ensure('A', true)
    await waitFor(() => expect(store.getSnapshot('A').status).toBe('failed'))
    expect(store.getSnapshot('A').index).toBeUndefined()
    store.ensure('A')
    await waitFor(() => expect(store.getSnapshot('A').status).toBe('ready'))
    store.dispose()
  })

  it('cancels an oversized response stream while reading it', async () => {
    const cancel = vi.fn()
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(513 * 1024))
        },
        cancel,
      }),
    )
    const store = createRepositoryIndexStore({ fetch: vi.fn(async () => response) })
    store.ensure('A')
    await waitFor(() => expect(store.getSnapshot('A').status).toBe('failed'))
    expect(cancel).toHaveBeenCalledTimes(1)
    store.dispose()
  })

  it('rejects malformed paths, timestamps and branch fields at the wire boundary', () => {
    expect(validRepositoryIndex(index('/a'))).toBeDefined()
    expect(validRepositoryIndex({ ...index('/a'), root: 'relative' })).toBeUndefined()
    expect(validRepositoryIndex({ ...index('/a'), scannedAt: NaN })).toBeUndefined()
    const bad = index('/a')
    bad.repos[0]!.checkouts[0]!.branch = 7 as never
    expect(validRepositoryIndex(bad)).toBeUndefined()
  })
})
