// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { waitFor } from '@testing-library/react'
import { createRepositoryReferencesStore } from '../../src/client/repository-references-store.ts'
import { REFERENCE_LIMITS } from '../../src/repositories/references.js'

function payload(paths: string[], root = '/w') {
  return Response.json({ schemaVersion: 1, root, paths })
}

describe('repository references store', () => {
  it('mirrors the newest-first paths the Host reports', async () => {
    const fetch = vi.fn(async (_url: string | URL | Request) => payload(['/w/beta', '/w/alpha']))
    const store = createRepositoryReferencesStore({ fetch: fetch as typeof globalThis.fetch })
    store.ensure('A')
    await waitFor(() => expect(store.getSnapshot('A').status).toBe('ready'))
    expect(store.getSnapshot('A').paths).toEqual(['/w/beta', '/w/alpha'])
    expect(String(fetch.mock.calls[0]?.[0])).toContain('sessionId=A')
    store.dispose()
  })

  it('reads once per page and session instead of on every open', async () => {
    const fetch = vi.fn(async (_url: string | URL | Request) => payload(['/w/alpha']))
    const store = createRepositoryReferencesStore({ fetch: fetch as typeof globalThis.fetch })
    store.ensure('A')
    await waitFor(() => expect(store.getSnapshot('A').status).toBe('ready'))
    store.ensure('A')
    expect(fetch).toHaveBeenCalledTimes(1)
    store.dispose()
  })

  it('never serves one session the paths of another', async () => {
    const fetch = vi.fn(async (url: string | URL | Request) =>
      payload(String(url).includes('sessionId=A') ? ['/w/alpha'] : ['/w/beta']),
    )
    const store = createRepositoryReferencesStore({ fetch: fetch as typeof globalThis.fetch })
    store.ensure('A')
    await waitFor(() => expect(store.getSnapshot('A').paths).toEqual(['/w/alpha']))
    store.ensure('B')
    expect(store.getSnapshot('B').paths).toEqual([])
    expect(store.getSnapshot('A').paths).toEqual([])
    await waitFor(() => expect(store.getSnapshot('B').paths).toEqual(['/w/beta']))
    store.dispose()
  })

  it('fails closed on a payload it cannot trust', async () => {
    for (const body of [
      { schemaVersion: 2, root: '/w', paths: ['/w/alpha'] },
      { schemaVersion: 1, root: '/w', paths: ['/w/alpha', 7] },
      {
        schemaVersion: 1,
        root: '/w',
        paths: Array.from({ length: REFERENCE_LIMITS.entries + 1 }, (_, at) => `/w/${at}`),
      },
      { schemaVersion: 1, root: '', paths: [] },
    ]) {
      const fetch = vi.fn(async () => Response.json(body))
      const store = createRepositoryReferencesStore({ fetch: fetch as typeof globalThis.fetch })
      store.ensure('A')
      await waitFor(() => expect(store.getSnapshot('A').status).toBe('failed'))
      expect(store.getSnapshot('A').paths).toEqual([])
      store.dispose()
    }
  })

  it('reports a failed read without keeping a stale order', async () => {
    const fetch = vi.fn(async () => new Response('nope', { status: 503 }))
    const store = createRepositoryReferencesStore({ fetch: fetch as typeof globalThis.fetch })
    store.ensure('A')
    await waitFor(() => expect(store.getSnapshot('A').status).toBe('failed'))
    store.dispose()
  })

  it('ranks a pick locally before the Host answers, then adopts the Host order', async () => {
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) =>
      init?.method === 'POST' ? payload(['/w/beta', '/w/alpha']) : payload(['/w/alpha']),
    )
    const store = createRepositoryReferencesStore({ fetch: fetch as typeof globalThis.fetch })
    store.ensure('A')
    await waitFor(() => expect(store.getSnapshot('A').status).toBe('ready'))
    store.record('A', '/w/beta')
    // The panel closes on the pick, so the very next open already sees the new seat.
    expect(store.getSnapshot('A').paths).toEqual(['/w/beta', '/w/alpha'])
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    const init = fetch.mock.calls[1]?.[1] as RequestInit
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ sessionId: 'A', path: '/w/beta' })
    await waitFor(() => expect(store.getSnapshot('A').paths).toEqual(['/w/beta', '/w/alpha']))
    store.dispose()
  })

  it('keeps the local order when the Host refuses the record', async () => {
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) =>
      init?.method === 'POST' ? new Response('nope', { status: 503 }) : payload(['/w/alpha']),
    )
    const store = createRepositoryReferencesStore({ fetch: fetch as typeof globalThis.fetch })
    store.ensure('A')
    await waitFor(() => expect(store.getSnapshot('A').status).toBe('ready'))
    store.record('A', '/w/beta')
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    expect(store.getSnapshot('A').paths).toEqual(['/w/beta', '/w/alpha'])
    store.dispose()
  })

  it('moves a repeated pick to the front and bounds the list', async () => {
    const many = Array.from({ length: REFERENCE_LIMITS.entries }, (_, at) => `/w/${at}`)
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) =>
      init?.method === 'POST' ? payload(many) : payload(many),
    )
    const store = createRepositoryReferencesStore({ fetch: fetch as typeof globalThis.fetch })
    store.ensure('A')
    await waitFor(() => expect(store.getSnapshot('A').status).toBe('ready'))
    store.record('A', '/w/5')
    expect(store.getSnapshot('A').paths[0]).toBe('/w/5')
    expect(store.getSnapshot('A').paths).toHaveLength(REFERENCE_LIMITS.entries)
    expect(store.getSnapshot('A').paths.filter((path) => path === '/w/5')).toHaveLength(1)
    store.dispose()
  })

  it('ignores a record for a session this store no longer serves', async () => {
    const fetch = vi.fn(async () => payload(['/w/alpha']))
    const store = createRepositoryReferencesStore({ fetch: fetch as typeof globalThis.fetch })
    store.ensure('A')
    await waitFor(() => expect(store.getSnapshot('A').status).toBe('ready'))
    store.ensure('B')
    store.record('A', '/w/beta')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(store.getSnapshot('B').paths).toEqual([])
    store.dispose()
  })

  it('drops a late answer after the store is disposed', async () => {
    const fetch = vi.fn(async () => payload(['/w/alpha']))
    const store = createRepositoryReferencesStore({ fetch: fetch as typeof globalThis.fetch })
    store.ensure('A')
    store.dispose()
    await Promise.resolve()
    expect(store.getSnapshot('A').status).toBe('idle')
    expect(store.getSnapshot('A').paths).toEqual([])
  })
})
