// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { usePickerDirectories } from '../../src/client/directory-picker.ts'
import type { ClientSnapshot } from '../../src/client/directory-types.ts'
import { CLIENT_LIMITS } from '../../src/client/directory-validation.ts'
import { snapshot as fixture } from '../client/snapshot-fixture.ts'

function snapshot(sessionId = 'seat', revision = 'one'): ClientSnapshot {
  const value = fixture(revision)
  value.sessionId = sessionId
  value.agents[0]!.sessionId = sessionId
  return value
}
function response(value: unknown = snapshot(), status = 200): Response {
  return new Response(JSON.stringify(value), { status })
}
function mockFetch() {
  const fetch = vi.fn<typeof window.fetch>()
  vi.stubGlobal('fetch', fetch)
  return fetch
}
async function flush(callback: () => void = () => undefined) {
  await act(async () => {
    callback()
    for (let index = 0; index < 12; index++) await Promise.resolve()
  })
}
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.querySelector('base[data-code-server-test]')?.remove()
})

describe('lazy code-server directories hook', () => {
  it('does nothing until enabled, reuses the same Session on rerender and never polls or probes', async () => {
    vi.useFakeTimers()
    const fetch = mockFetch(),
      pending = Promise.withResolvers<Response>()
    fetch.mockReturnValue(pending.promise)
    const { result, rerender } = renderHook(({ enabled }) => usePickerDirectories('seat', enabled), {
      initialProps: { enabled: false },
    })
    expect(result.current.status).toBe('idle')
    expect(result.current.snapshot).toBeUndefined()
    act(() => result.current.retry())
    expect(fetch).not.toHaveBeenCalled()
    rerender({ enabled: true })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(result.current.status).toBe('loading')
    await flush(() => pending.resolve(response()))
    expect(result.current.status).toBe('ready')
    const first = result.current.snapshot
    rerender({ enabled: true })
    expect(result.current.snapshot).toBe(first)
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('loads on opening, retains non-ready data after a failed reopen and reuses an unchanged revision on retry', async () => {
    const fetch = mockFetch(),
      refresh = Promise.withResolvers<Response>()
    fetch.mockResolvedValueOnce(response()).mockReturnValueOnce(refresh.promise).mockResolvedValueOnce(response())
    const { result, rerender } = renderHook(({ enabled }) => usePickerDirectories('seat', enabled), {
      initialProps: { enabled: false },
    })
    expect(result.current).toMatchObject({ status: 'idle', snapshot: undefined })
    expect(fetch).not.toHaveBeenCalled()
    rerender({ enabled: true })
    expect(result.current).toMatchObject({ status: 'loading', snapshot: undefined })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    const first = result.current.snapshot,
      enabledRetry = result.current.retry,
      signal = fetch.mock.calls[0]![1]!.signal
    rerender({ enabled: false })
    expect(signal?.aborted).toBe(true)
    expect(result.current).toMatchObject({ status: 'idle', snapshot: first })
    act(() => {
      result.current.retry()
      enabledRetry()
    })
    expect(fetch).toHaveBeenCalledTimes(1)
    rerender({ enabled: true })
    expect(result.current).toMatchObject({ status: 'loading', snapshot: first })
    await flush(() => refresh.resolve(new Response(null, { status: 500 })))
    expect(result.current.status).toBe('failed')
    expect(result.current.snapshot).toBe(first)
    act(() => result.current.retry())
    expect(result.current).toMatchObject({ status: 'loading', snapshot: first })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(result.current.snapshot).toBe(first)
    expect(new URL(String(fetch.mock.calls[1]![0])).searchParams.has('revision')).toBe(false)
    // Opening and reopening reuse the cached reading; the explicit retry demands a Git renewal.
    expect(new URL(String(fetch.mock.calls[0]![0])).searchParams.get('git')).toBeNull()
    expect(new URL(String(fetch.mock.calls[1]![0])).searchParams.get('git')).toBeNull()
    expect(new URL(String(fetch.mock.calls[2]![0])).searchParams.get('git')).toBe('1')
  })

  it('fences a fetch that ignores close/abort, including after the same menu reopens', async () => {
    const fetch = mockFetch(),
      old = Promise.withResolvers<Response>(),
      next = Promise.withResolvers<Response>()
    fetch.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise)
    const { result, rerender } = renderHook(({ enabled }) => usePickerDirectories('seat', enabled), {
      initialProps: { enabled: true },
    })
    const oldSignal = fetch.mock.calls[0]![1]!.signal
    rerender({ enabled: false })
    expect(oldSignal?.aborted).toBe(true)
    expect(result.current).toMatchObject({ status: 'idle', snapshot: undefined })
    rerender({ enabled: true })
    await flush(() => old.resolve(response(snapshot('seat', 'late'))))
    expect(result.current).toMatchObject({ status: 'loading', snapshot: undefined })
    await flush(() => next.resolve(response(snapshot('seat', 'fresh'))))
    expect(result.current.snapshot?.revision).toBe('fresh')
  })

  it('fences a late fetch across Sessions before reading its body', async () => {
    const fetch = mockFetch(),
      old = Promise.withResolvers<Response>(),
      next = Promise.withResolvers<Response>(),
      text = vi.fn(async () => JSON.stringify(snapshot('seat', 'late')))
    fetch.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise)
    const { result, rerender } = renderHook(({ sessionId }) => usePickerDirectories(sessionId, true), {
      initialProps: { sessionId: 'seat' },
    })
    const signal = fetch.mock.calls[0]![1]!.signal
    rerender({ sessionId: 'next' })
    expect(signal?.aborted).toBe(true)
    await flush(() => old.resolve({ ok: true, status: 200, body: null, text } as unknown as Response))
    expect(text).not.toHaveBeenCalled()
    expect(result.current).toMatchObject({ status: 'loading', snapshot: undefined })
    await flush(() => next.resolve(response(snapshot('next', 'fresh'))))
    expect(result.current.snapshot?.sessionId).toBe('next')
    expect(result.current.snapshot?.revision).toBe('fresh')
  })

  it('aborts a superseded retry request and prevents it from overwriting the replacement', async () => {
    const fetch = mockFetch(),
      old = Promise.withResolvers<Response>(),
      next = Promise.withResolvers<Response>()
    fetch.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise)
    const { result } = renderHook(() => usePickerDirectories('seat', true))
    const signal = fetch.mock.calls[0]![1]!.signal
    act(() => result.current.retry())
    expect(signal?.aborted).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(2)
    await flush(() => next.resolve(response(snapshot('seat', 'replacement'))))
    const replacement = result.current.snapshot
    await flush(() => old.resolve(response(snapshot('seat', 'superseded'))))
    expect(result.current.status).toBe('ready')
    expect(result.current.snapshot).toBe(replacement)
  })

  it('fences a late body across Sessions and rejects an old Session retry callback', async () => {
    const fetch = mockFetch(),
      body = Promise.withResolvers<string>(),
      text = vi.fn(() => body.promise)
    fetch
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce({ ok: true, status: 200, body: null, text } as unknown as Response)
      .mockResolvedValueOnce(response(snapshot('next', 'next-ready')))
    const { result, rerender } = renderHook(({ sessionId }) => usePickerDirectories(sessionId, true), {
      initialProps: { sessionId: 'seat' },
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    const oldRetry = result.current.retry
    act(() => result.current.retry())
    await waitFor(() => expect(text).toHaveBeenCalledTimes(1))
    const oldSignal = fetch.mock.calls[1]![1]!.signal
    rerender({ sessionId: 'next' })
    expect(oldSignal?.aborted).toBe(true)
    expect(result.current.snapshot).toBeUndefined()
    expect(result.current.status).toBe('loading')
    act(() => oldRetry())
    expect(fetch).toHaveBeenCalledTimes(3)
    await waitFor(() => expect(result.current.snapshot?.sessionId).toBe('next'))
    await flush(() => body.resolve(JSON.stringify(snapshot('seat', 'late-body'))))
    expect(result.current).toMatchObject({ status: 'ready', snapshot: { sessionId: 'next', revision: 'next-ready' } })
  })

  it('clears retained data when the Session changes while disabled', async () => {
    const fetch = mockFetch()
    fetch.mockResolvedValueOnce(response()).mockResolvedValueOnce(response(snapshot('next')))
    const { result, rerender } = renderHook(({ sessionId, enabled }) => usePickerDirectories(sessionId, enabled), {
      initialProps: { sessionId: 'seat', enabled: true },
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    rerender({ sessionId: 'next', enabled: false })
    expect(result.current).toMatchObject({ status: 'idle', snapshot: undefined })
    expect(fetch).toHaveBeenCalledTimes(1)
    rerender({ sessionId: 'next', enabled: true })
    expect(result.current.snapshot).toBeUndefined()
    await waitFor(() => expect(result.current.snapshot?.sessionId).toBe('next'))
  })

  it('aborts on unmount and ignores late rejection and retry after disposal', async () => {
    const fetch = mockFetch(),
      pending = Promise.withResolvers<Response>()
    fetch.mockReturnValue(pending.promise)
    const { result, unmount } = renderHook(() => usePickerDirectories('seat', true))
    const retry = result.current.retry,
      signal = fetch.mock.calls[0]![1]!.signal
    unmount()
    expect(signal?.aborted).toBe(true)
    await flush(() => {
      pending.reject(new Error('late failure'))
      retry()
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each([403, 404, 503])(
    'reports owner route HTTP %i as unavailable and retries only when enabled',
    async (status) => {
      const fetch = mockFetch()
      fetch
        .mockResolvedValueOnce(new Response(null, { status, headers: { 'X-DevKit-State': 'initializing' } }))
        .mockResolvedValueOnce(response())
      const { result } = renderHook(() => usePickerDirectories('seat', true))
      await waitFor(() => expect(result.current.status).toBe('unavailable'))
      expect(result.current.snapshot).toBeUndefined()
      act(() => result.current.retry())
      expect(result.current.status).toBe('loading')
      await waitFor(() => expect(result.current.status).toBe('ready'))
      expect(fetch).toHaveBeenCalledTimes(2)
    },
  )

  it('does not advertise old successful data as ready after network or HTTP failure', async () => {
    const fetch = mockFetch()
    fetch
      .mockResolvedValueOnce(response())
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(response(snapshot('seat', 'recovered')))
    const { result } = renderHook(() => usePickerDirectories('seat', true))
    await waitFor(() => expect(result.current.status).toBe('ready'))
    const first = result.current.snapshot
    act(() => result.current.retry())
    await waitFor(() => expect(result.current.status).toBe('failed'))
    expect(result.current.snapshot).toBe(first)
    act(() => result.current.retry())
    await waitFor(() => expect(result.current.status).toBe('failed'))
    expect(result.current.snapshot).toBe(first)
    act(() => result.current.retry())
    await waitFor(() => expect(result.current.snapshot?.revision).toBe('recovered'))
    expect(result.current.status).toBe('ready')
  })

  it('uses the document deployment prefix and only an encoded sessionId query with owner cookies', async () => {
    const base = document.createElement('base')
    base.dataset.codeServerTest = ''
    base.href = new URL('/proxy/dsh/', window.location.origin).href
    document.head.append(base)
    const fetch = mockFetch(),
      sessionId = 'seat + /?&中文'
    fetch.mockResolvedValue(response(snapshot(sessionId)))
    const { result } = renderHook(() => usePickerDirectories(sessionId, true))
    await waitFor(() => expect(result.current.status).toBe('ready'))
    const [input, init] = fetch.mock.calls[0]!,
      url = new URL(String(input))
    expect(url.origin).toBe(window.location.origin)
    expect(url.pathname).toBe('/proxy/dsh/dev-kit/api/directories')
    expect([...url.searchParams]).toEqual([['sessionId', sessionId]])
    expect(init).toEqual({
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: expect.any(AbortSignal),
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('fails locally without fetching when the document base is not same-origin', async () => {
    const base = document.createElement('base')
    base.dataset.codeServerTest = ''
    base.href = 'https://foreign.invalid/prefix/'
    document.head.append(base)
    const fetch = mockFetch()
    const { result } = renderHook(() => usePickerDirectories('seat', true))
    await waitFor(() => expect(result.current.status).toBe('failed'))
    expect(fetch).not.toHaveBeenCalled()
    expect(result.current.snapshot).toBeUndefined()
  })

  it.each([
    {},
    { ...snapshot(), sessionId: 'foreign' },
    { ...snapshot(), schemaVersion: 2 },
    { ...snapshot(), agents: [null] },
    { ...snapshot(), workspaceRoot: 'relative' },
  ])('rejects an invalid or foreign Session snapshot: %j', async (value) => {
    const fetch = mockFetch()
    fetch.mockResolvedValue(response(value))
    const { result } = renderHook(() => usePickerDirectories('seat', true))
    await waitFor(() => expect(result.current.status).toBe('failed'))
    expect(result.current.snapshot).toBeUndefined()
  })

  it.each(['json', 'oversized', 'utf8', 'unexpected-304'])(
    'rejects %s response bodies via shared validation',
    async (kind) => {
      const fetch = mockFetch()
      const malformed =
        kind === 'json'
          ? new Response('{')
          : kind === 'utf8'
            ? new Response(new Uint8Array([0xff]))
            : kind === 'unexpected-304'
              ? new Response(null, { status: 304 })
              : ({
                  ok: true,
                  status: 200,
                  text: async () => 'x'.repeat(CLIENT_LIMITS.bytes / 2 + 1),
                } as unknown as Response)
      fetch.mockResolvedValue(malformed)
      const { result } = renderHook(() => usePickerDirectories('seat', true))
      await waitFor(() => expect(result.current.status).toBe('failed'))
      expect(result.current.snapshot).toBeUndefined()
    },
  )
})
