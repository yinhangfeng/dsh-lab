// @vitest-environment jsdom
import * as React from 'react'
import { Context } from '@deepseek-ai/cordis'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HeaderDirectoryMenu, SessionDirectoryMenuItem, __pure } from '../../src/client/index.ts'
import type {
  DirectoryFetch,
  DirectoryStore,
  DirectoryState,
  DirectorySummaryState,
  DirectorySummaryStore,
} from '../../src/client/directory-types.ts'
import { summary, snapshot } from './snapshot-fixture.ts'

const en = __pure.text.en
const t = (key: keyof typeof en) => en[key]
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
function fixture() {
  const ctx = new Context()
  ctx.provide('sidebarRight')
  ctx.set('sidebarRight', { mounted: { getSnapshot: () => 'seat', subscribe: () => () => {} } })
  const value: DirectoryState = { status: 'ready', snapshot: snapshot() }
  const light: DirectorySummaryState = { status: 'ready', summary: summary() }
  const detailRelease = vi.fn(),
    summaryRelease = vi.fn()
  const store: DirectoryStore = {
    getSnapshot: () => value,
    subscribe: vi.fn(() => () => {}),
    retain: vi.fn(() => ({ dispose: detailRelease })),
    refresh: vi.fn(),
    dispose() {},
    size: () => 1,
  }
  const summaryStore: DirectorySummaryStore = {
    getSnapshot: () => light,
    subscribe: vi.fn(() => () => {}),
    retain: vi.fn(() => ({ dispose: summaryRelease })),
    refresh: vi.fn(),
    dispose() {},
    size: () => 1,
  }
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0))
  vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id))
  return { ctx, store, summaryStore, light, detailRelease, summaryRelease, launcherState: __pure.createLauncherState() }
}

describe('summary and detail demand source DOM', () => {
  it('retains only summary while closed and releases detail immediately on Escape', async () => {
    const f = fixture()
    try {
      const view = render(<HeaderDirectoryMenu {...f} t={t} sessionId="seat" />)
      expect(f.store.retain).not.toHaveBeenCalled()
      expect(f.summaryStore.retain).toHaveBeenCalledExactlyOnceWith('seat')
      expect(document.querySelector('[data-dev-kit="header-summary"]')?.textContent).toBe('a')
      fireEvent.click(screen.getByRole('button', { name: /^Task directories/ }))
      await screen.findAllByRole('menuitem', { name: /^Open folder:/ })
      expect(f.store.retain).toHaveBeenCalledExactlyOnceWith('seat')
      expect(f.summaryRelease).toHaveBeenCalledTimes(1)
      fireEvent.keyDown(document, { key: 'Escape' })
      await waitFor(() => expect(f.detailRelease).toHaveBeenCalledTimes(1))
      expect(f.summaryStore.retain).toHaveBeenCalledTimes(2)
      view.unmount()
      expect(f.summaryRelease).toHaveBeenCalledTimes(2)
    } finally {
      cleanup()
      await f.ctx.fiber.dispose()
    }
  })
  it('borrows only an existing legacy cache, with no closed detail subscription or retain', async () => {
    const f = fixture()
    try {
      render(<HeaderDirectoryMenu ctx={f.ctx} store={f.store} launcherState={f.launcherState} t={t} sessionId="seat" />)
      expect(document.querySelector('[data-dev-kit="header-summary"]')?.textContent).toBe('a')
      expect(f.store.retain).not.toHaveBeenCalled()
      expect(f.store.subscribe).not.toHaveBeenCalled()
    } finally {
      cleanup()
      await f.ctx.fiber.dispose()
    }
  })
  it('uses current cwd for unknown checkout identity and stays quiet for workspace/loading states', async () => {
    const f = fixture()
    try {
      f.light.summary = { ...summary(), checkoutRoot: null, currentCwd: '/workspace/new/src' }
      const view = render(<HeaderDirectoryMenu {...f} t={t} sessionId="seat" />)
      expect(document.querySelector('[data-dev-kit="header-summary"]')?.textContent).toBe('src')
      expect(document.querySelector('[data-dev-kit="header-summary"]')?.getAttribute('title')).toContain(
        '/workspace/new/src',
      )
      f.light.summary = { ...summary(), currentCwd: '/workspace' }
      view.rerender(<HeaderDirectoryMenu {...f} t={t} sessionId="seat" />)
      expect(document.querySelector('[data-dev-kit="header-summary"]')).toBeNull()
      f.light.status = 'loading'
      view.rerender(<HeaderDirectoryMenu {...f} t={t} sessionId="seat" />)
      expect(document.querySelector('[data-dev-kit="header-summary"]')).toBeNull()
    } finally {
      cleanup()
      await f.ctx.fiber.dispose()
    }
  })
  it('shares requests across two header consumers and cancels detail polling after the last popup closes', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const summaryFetch = vi.fn<DirectoryFetch>().mockResolvedValue(reply(summary()))
    const detailFetch = vi.fn<DirectoryFetch>().mockResolvedValue(reply(snapshot()))
    const summaryStore = __pure.createSummaryStore({
      routeUrl: () => 'https://host/dev-kit/api/directory-summary',
      fetch: summaryFetch,
    })
    const store = __pure.createDirectoryStore({
      routeUrl: () => 'https://host/dev-kit/api/directories',
      fetch: detailFetch,
    })
    try {
      render(
        <>
          <HeaderDirectoryMenu {...f} store={store} summaryStore={summaryStore} t={t} sessionId="seat" />
          <HeaderDirectoryMenu {...f} store={store} summaryStore={summaryStore} t={t} sessionId="seat" />
        </>,
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(summaryFetch).toHaveBeenCalledTimes(1)
      expect(detailFetch).not.toHaveBeenCalled()
      fireEvent.click(screen.getAllByRole('button', { name: /^Task directories/ })[0]!)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(detailFetch).toHaveBeenCalledTimes(1)
      fireEvent.keyDown(document, { key: 'Escape' })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10000)
      })
      expect(detailFetch).toHaveBeenCalledTimes(1)
      cleanup()
      store.dispose()
      summaryStore.dispose()
      await vi.advanceTimersByTimeAsync(10000)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      cleanup()
      store.dispose()
      summaryStore.dispose()
      await f.ctx.fiber.dispose()
    }
  })
  it('keeps only summary in a More item and retains details only while the independent Modal is open', async () => {
    const f = fixture(),
      surface = __pure.createMenuSurfaceState(),
      close = vi.fn()
    try {
      const menu = render(
        <SessionDirectoryMenuItem
          summaryStore={f.summaryStore}
          surfaceState={surface}
          sessionId="seat"
          displayTitle="Task"
          useMenuOpenState={() => [true, close]}
          t={t}
        />,
      )
      fireEvent.click(screen.getByRole('menuitem', { name: /^Task directories/ }))
      expect(close).toHaveBeenCalledWith(false)
      expect(surface.getSnapshot().sessionId).toBe('seat')
      expect(f.store.retain).not.toHaveBeenCalled()
      menu.unmount()
      const dialog = render(
        <HeaderDirectoryMenu
          {...f}
          t={t}
          sessionId="seat"
          surface="dialog"
          surfaceOpen
          onSurfaceClose={surface.close}
        />,
      )
      expect(screen.getByRole('dialog', { name: en.title })).not.toBeNull()
      expect(f.store.retain).toHaveBeenCalledExactlyOnceWith('seat')
      dialog.rerender(<HeaderDirectoryMenu {...f} t={t} sessionId="seat" surface="dialog" surfaceOpen={false} />)
      expect(f.detailRelease).toHaveBeenCalledTimes(1)
      expect(f.summaryStore.retain).toHaveBeenCalledTimes(1)
    } finally {
      cleanup()
      surface.dispose()
      await f.ctx.fiber.dispose()
    }
  })
})

const reply = (value: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(value) })
describe('independent summary store', () => {
  it('validates the separate summary contract without accepting a detail snapshot', () => {
    expect(__pure.validSummary(summary(), 'seat')).toBe(true)
    expect(__pure.validSummary(snapshot(), 'seat')).toBe(false)
    expect(__pure.validSummary({ ...summary(), currentCwd: 'relative' }, 'seat')).toBe(false)
    expect(__pure.validSummary({ ...summary(), checkoutRoot: undefined }, 'seat')).toBe(false)
    expect(__pure.validSummary({ ...summary(), state: 'failed' }, 'seat')).toBe(false)
  })
  it('bounds seats, evicts only released caches and safely rejects work after disposal', async () => {
    const store = __pure.createSummaryStore({
      routeUrl: () => 'https://host/dev-kit/api/directory-summary',
      fetch: async (url) => reply(summary('one', new URL(url).searchParams.get('sessionId')!)),
    })
    const leases = Array.from({ length: __pure.LIMITS.seats }, (_, index) => store.retain(`seat${index}`))
    expect(store.retain('overflow').value?.status).toBe('capacity')
    expect(store.size()).toBe(__pure.LIMITS.seats)
    leases[0]!.dispose()
    const next = store.retain('new-seat')
    expect(next.value).toBeUndefined()
    expect(store.size()).toBe(__pure.LIMITS.seats)
    store.refresh('absent')
    store.dispose()
    store.dispose()
    store.subscribe('late', vi.fn())()
    store.retain('late').dispose()
    store.refresh('late')
    expect(store.size()).toBe(0)
    for (const lease of leases) lease.dispose()
    next.dispose()
  })
  it('accepts a streamed initializing summary and publishes a later revision without claiming ready', async () => {
    const encoded = new TextEncoder().encode(JSON.stringify({ ...summary('pending'), state: 'loading' }))
    const fetch = vi.fn<DirectoryFetch>().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => '',
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(encoded)
          controller.close()
        },
      }),
    })
    const store = __pure.createSummaryStore({ routeUrl: () => 'https://host/dev-kit/api/directory-summary', fetch })
    const lease = store.retain('seat')
    try {
      await waitFor(() => expect(store.getSnapshot('seat').summary?.revision).toBe('pending'))
      expect(store.getSnapshot('seat').status).toBe('loading')
      fetch.mockResolvedValue(reply(summary('ready')))
      store.refresh('seat')
      await waitFor(() => expect(store.getSnapshot('seat').status).toBe('ready'))
      expect(store.getSnapshot('seat').summary?.revision).toBe('ready')
    } finally {
      lease.dispose()
      store.dispose()
    }
  })
  it('shares same-seat reads and preserves state identity and silence for unchanged 200/304', async () => {
    const fetch = vi.fn<DirectoryFetch>().mockResolvedValue(reply(summary()))
    const store = __pure.createSummaryStore({ routeUrl: () => 'https://host/dev-kit/api/directory-summary', fetch })
    const first = store.retain('seat'),
      second = store.retain('seat'),
      listener = vi.fn()
    const unsubscribe = store.subscribe('seat', listener)
    try {
      await waitFor(() => expect(store.getSnapshot('seat').status).toBe('ready'))
      const initial = store.getSnapshot('seat')
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(fetch.mock.calls[0]![0]).not.toContain('git=')
      store.refresh('seat')
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
      await act(async () => {
        await Promise.resolve()
      })
      expect(store.getSnapshot('seat')).toBe(initial)
      expect(listener).toHaveBeenCalledTimes(1)
      fetch.mockResolvedValue({ ok: false, status: 304, text: async () => '' })
      store.refresh('seat')
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3))
      expect(store.getSnapshot('seat')).toBe(initial)
      expect(listener).toHaveBeenCalledTimes(1)
      fetch.mockResolvedValue({ ok: false, status: 500, text: async () => '' })
      store.refresh('seat')
      await waitFor(() => expect(store.getSnapshot('seat').status).toBe('failed'))
      fetch.mockResolvedValue({ ok: false, status: 304, text: async () => '' })
      store.refresh('seat')
      await waitFor(() => expect(store.getSnapshot('seat').status).toBe('ready'))
      expect(listener).toHaveBeenCalledTimes(3)
    } finally {
      first.dispose()
      second.dispose()
      unsubscribe()
      store.dispose()
    }
  })
  it('contains wrong-seat/invalid values and discards reads after final release or hidden page', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<DirectoryFetch>>>()
    const fetch = vi.fn<DirectoryFetch>().mockReturnValue(pending.promise)
    const store = __pure.createSummaryStore({ routeUrl: () => 'https://host/dev-kit/api/directory-summary', fetch })
    const lease = store.retain('seat')
    lease.dispose()
    expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true)
    pending.resolve(reply(summary()))
    await act(async () => {
      await pending.promise
    })
    expect(store.getSnapshot('seat').status).toBe('loading')
    store.dispose()
    const invalid = __pure.createSummaryStore({
      routeUrl: () => 'https://host/dev-kit/api/directory-summary',
      fetch: async () => reply(summary('x', 'other')),
    })
    const held = invalid.retain('seat')
    await waitFor(() => expect(invalid.getSnapshot('seat').status).toBe('invalid'))
    held.dispose()
    invalid.dispose()
  })
  it('pauses shared polls while hidden, resumes once, and stops after every consumer releases', async () => {
    vi.useFakeTimers()
    const doc = new EventTarget() as EventTarget & { visibilityState: DocumentVisibilityState }
    doc.visibilityState = 'hidden'
    const fetch = vi.fn<DirectoryFetch>().mockResolvedValue(reply(summary()))
    const store = __pure.createSummaryStore({
      routeUrl: () => 'https://host/dev-kit/api/directory-summary',
      fetch,
      document: doc,
    })
    const first = store.retain('seat'),
      second = store.retain('seat')
    try {
      expect(fetch).not.toHaveBeenCalled()
      doc.visibilityState = 'visible'
      doc.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
      expect(fetch).toHaveBeenCalledTimes(1)
      const initial = store.getSnapshot('seat'),
        listener = vi.fn(),
        off = store.subscribe('seat', listener)
      await vi.advanceTimersByTimeAsync(2500)
      expect(fetch).toHaveBeenCalledTimes(2)
      expect(store.getSnapshot('seat')).toBe(initial)
      expect(listener).not.toHaveBeenCalled()
      doc.visibilityState = 'hidden'
      doc.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(10000)
      expect(fetch).toHaveBeenCalledTimes(2)
      first.dispose()
      second.dispose()
      off()
      doc.visibilityState = 'visible'
      doc.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(10000)
      expect(fetch).toHaveBeenCalledTimes(2)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      first.dispose()
      second.dispose()
      store.dispose()
    }
  })
  it.each(['invalid-json', 'oversized', 'invalid-utf8'])('rejects a bounded summary body: %s', async (kind) => {
    const body =
      kind === 'invalid-utf8'
        ? new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([0xff]))
              controller.close()
            },
          })
        : undefined
    const store = __pure.createSummaryStore({
      routeUrl: () => 'https://host/dev-kit/api/directory-summary',
      fetch: async () => ({
        ok: true,
        status: 200,
        body,
        text: async () => (kind === 'oversized' ? 'x'.repeat(256 * 1024) : '{'),
      }),
    })
    const lease = store.retain('seat')
    try {
      await waitFor(() => expect(store.getSnapshot('seat').status).toBe('invalid'))
    } finally {
      lease.dispose()
      store.dispose()
    }
  })
  it('recognizes explicit initializing details without changing the legacy schema or treating permanent 503 as loading', async () => {
    const fetch = vi.fn<DirectoryFetch>().mockResolvedValue({
      ok: false,
      status: 503,
      headers: new Headers({ 'X-DevKit-State': 'initializing' }),
      text: async () => '{}',
    })
    const store = __pure.createDirectoryStore({ routeUrl: () => 'https://host/dev-kit/api/directories', fetch })
    const held = store.retain('seat')
    try {
      await act(async () => {
        await Promise.resolve()
      })
      expect(store.getSnapshot('seat').status).toBe('loading')
      // A page load reuses the Host's cached reading instead of demanding a Git probe.
      expect(new URL(fetch.mock.calls[0]![0]).searchParams.get('git')).toBeNull()
      fetch.mockResolvedValue({ ok: false, status: 503, text: async () => '{}' })
      store.refresh('seat')
      await waitFor(() => expect(store.getSnapshot('seat').status).toBe('unavailable'))
      // An explicit refresh asks the Host to renew checkout status.
      expect(new URL(fetch.mock.calls[1]![0]).searchParams.get('git')).toBe('1')
      fetch.mockResolvedValue(reply(snapshot()))
      store.refresh('seat')
      await waitFor(() => expect(store.getSnapshot('seat').status).toBe('ready'))
      const initial = store.getSnapshot('seat'),
        listener = vi.fn(),
        off = store.subscribe('seat', listener)
      fetch.mockResolvedValue({ ok: false, status: 304, text: async () => '' })
      store.refresh('seat')
      await act(async () => {
        await Promise.resolve()
      })
      expect(store.getSnapshot('seat')).toBe(initial)
      expect(listener).not.toHaveBeenCalled()
      off()
    } finally {
      held.dispose()
      store.dispose()
    }
  })
})
