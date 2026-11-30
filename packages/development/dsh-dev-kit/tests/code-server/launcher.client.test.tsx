// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://host.test/"}
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { createLauncher } from '../../src/client/code-server.tsx'
import type { AgentTreeView } from '../../src/client/tree/index.ts'
import { snapshot as directorySnapshot } from '../client/snapshot-fixture.ts'

function Tree(props: React.ComponentProps<typeof AgentTreeView>) {
  return (
    <button disabled={props.data.status !== 'ready'} onClick={() => props.directoryPicker?.onSelect(props.scope.cwd!)}>
      Select workspace directory
    </button>
  )
}
function treeResponse(sessionId = 'seat', workspaceRoot = '/workspace') {
  const value = directorySnapshot()
  value.sessionId = sessionId
  value.workspaceRoot = workspaceRoot
  value.agents[0]!.sessionId = sessionId
  return new Response(JSON.stringify(value))
}

beforeEach(() =>
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  ),
)
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  cleanup()
  for (const close of cleanups.splice(0)) await close()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
function fixture(treeEnabled = true) {
  const ctx = new Context(),
    releases: Array<ReturnType<typeof vi.fn>> = [],
    descriptors: any[] = [],
    bodies: React.ComponentType<any>[] = [],
    options: any[] = [],
    openTab = vi.fn()
  let mounted = 'seat',
    registered = true
  let value: ConfigFormSnapshot<unknown> = {
    status: 'ready',
    value: { codeServer: { origin: window.location.origin, port: 8080, basePath: '/' } },
    base: {},
    user: {},
    revision: 1,
    writable: true,
  }
  const listeners = new Set<() => void>(),
    mountedListeners = new Set<() => void>()
  const form = {
    getSnapshot: () => value,
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
  }
  const install = (name: string, object: unknown) => {
    ctx.provide(name)
    ctx.set(name, object)
  }
  install('locale', {
    register: () => {
      const release = vi.fn()
      releases.push(release)
      return release
    },
  })
  install('configForms', { get: () => form })
  install('sidebarRight', {
    mounted: {
      getSnapshot: () => mounted,
      subscribe: (fn: () => void) => {
        mountedListeners.add(fn)
        return () => {
          mountedListeners.delete(fn)
        }
      },
    },
    openTab,
  })
  install('sidebarRightTabs', {
    get: () => (registered ? { id: '@vuact/dsh-dev-kit/code-server' } : undefined),
    register: (descriptor: unknown) => {
      descriptors.push(descriptor)
      const release = vi.fn()
      releases.push(release)
      return release
    },
  })
  install('slots', {
    inject: (_name: string, acquire: () => () => void) => ctx.effect(acquire),
    register: (registerOptions: unknown, body: React.ComponentType<any>) => {
      options.push(registerOptions)
      bodies.push(body)
      const release = vi.fn()
      releases.push(release)
      return release
    },
  })
  const treeListeners = new Set<() => void>()
  const launcher = createLauncher(ctx, {
    tree: {
      getSnapshot: () => (treeEnabled ? Tree : undefined),
      subscribe: (fn) => {
        treeListeners.add(fn)
        return () => {
          treeListeners.delete(fn)
        }
      },
      t: (key) => key,
    },
  })
  cleanups.push(async () => {
    launcher.dispose()
    await ctx.fiber.dispose()
  })
  return {
    launcher,
    descriptors,
    bodies,
    options,
    openTab,
    listeners,
    mountedListeners,
    releases,
    treeListeners,
    setTree(enabled: boolean) {
      treeEnabled = enabled
      for (const fn of treeListeners) fn()
    },
    set(valueNext: unknown) {
      value = { ...value, value: valueNext }
      for (const fn of listeners) fn()
    },
    switchSeat(id = 'other') {
      mounted = id
      for (const fn of mountedListeners) fn()
    },
    hideType() {
      registered = false
    },
  }
}

describe('code-server surfaces', () => {
  it('keeps the conversation View off until its own switch is on', async () => {
    const f = fixture()
    await Promise.resolve()
    const viewOptions = () => f.options.filter((item) => item?.name === 'conversation.view')
    expect(viewOptions()).toHaveLength(0)
    f.set({ codeServer: { origin: window.location.origin, port: 8080, basePath: '/' }, codeServerView: true })
    await waitFor(() => expect(viewOptions().length).toBeGreaterThan(0))
    expect(viewOptions().at(-1)).toMatchObject({ id: 'dev-kit-code-server', order: 30 })
  })
  it('unregisters the right-panel tab when its own switch is off', async () => {
    const f = fixture()
    await Promise.resolve()
    expect(f.descriptors).toHaveLength(1)
    const release = f.releases.at(-1)
    f.set({ codeServer: { origin: window.location.origin, port: 8080, basePath: '/' }, codeServerSidebarTab: false })
    await waitFor(() => expect(release).toHaveBeenCalled())
    // The conversation View stays off, so nothing replaces the tab.
    expect(f.options.filter((item) => item?.name === 'conversation.view')).toHaveLength(0)
  })
})

describe('typed code-server launcher source', () => {
  it('offers a localized guide and renders its no-param tab using only the captured Session workspace', () => {
    const f = fixture()
    const descriptor = f.descriptors[0]
    expect(descriptor).toMatchObject({ multiple: true, keepMounted: true })
    expect(descriptor.guide).toHaveLength(1)
    expect(descriptor.guide[0].title()).toBe('code-server')
    expect(descriptor.guide[0].description()).toContain('workspace')
    const glyph = descriptor.guide[0].icon({ size: 26 })
    expect(glyph.type).toBe('span')
    expect(glyph.props.className).toBeTruthy()
    expect(glyph.props.children.props.size).toBe(26)
    const abort = new AbortController()
    const tab = {
      id: 'editor',
      kind: descriptor.kind,
      signal: abort.signal,
      visible: true,
      navigation: { params: undefined },
    }
    const sessions = { byId: { seat: { cwd: '/workspace/seat' }, other: { cwd: '/workspace/other' } } }
    const useSessions = vi.fn((selector: (value: typeof sessions) => unknown) => selector(sessions))
    const Body = f.bodies[0]!
    render(<Body sessionId="seat" useTabInfo={() => ({ tab })} useSessions={useSessions} />)
    expect((screen.getByTitle('code-server') as HTMLIFrameElement).getAttribute('src')).toContain(
      'folder=%2Fworkspace%2Fseat',
    )
    expect(useSessions).toHaveBeenCalled()
    act(() => f.switchSeat())
    expect(screen.queryByTitle('code-server')).toBeNull()
    expect(screen.getByRole('alert').textContent).toContain('no longer on screen')
    expect(f.openTab).not.toHaveBeenCalled()
  })
  it('switches a directory in the same editor tab without opening a new tab or changing another Session', async () => {
    const fetch = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(treeResponse()))
    vi.stubGlobal('fetch', fetch)
    const f = fixture()
    const abort = new AbortController()
    const tab = {
      id: 'same-editor',
      kind: 'dev-kit-code-server',
      signal: abort.signal,
      visible: true,
      navigation: { params: { root: '/chosen', mode: 'sidebar' } },
    }
    const sessions = { byId: { seat: { cwd: '/workspace' }, other: { cwd: '/other-workspace' } } }
    const Body = f.bodies[0]!
    render(
      <Body
        sessionId="seat"
        useTabInfo={() => ({ tab })}
        useSessions={(selector: (state: typeof sessions) => unknown) => selector(sessions)}
      />,
    )
    const original = screen.getByTitle('code-server')
    expect(fetch).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /^Switch directory:/ }))
    expect(fetch).toHaveBeenCalledOnce()
    expect(new URL(fetch.mock.calls[0]![0] as string).searchParams.has('git')).toBe(false)
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'Select workspace directory' }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Select workspace directory' }))
    expect(screen.getByTitle('code-server')).toBe(original)
    fireEvent.click(screen.getByRole('button', { name: 'Switch directory' }))
    expect((screen.getByTitle('code-server') as HTMLIFrameElement).getAttribute('src')).toContain('folder=%2Fworkspace')
    expect(f.openTab).not.toHaveBeenCalled()
    act(() => f.switchSeat())
    expect(screen.queryByTitle('code-server')).toBeNull()
    act(() => f.switchSeat('seat'))
    expect((screen.getByTitle('code-server') as HTMLIFrameElement).getAttribute('src')).toContain('folder=%2Fworkspace')
    expect(f.openTab).not.toHaveBeenCalled()
  })
  it('isolates two Sessions with the same tab id while retaining each local selection', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const id = new URL(url).searchParams.get('sessionId')!
        return Promise.resolve(treeResponse(id, id === 'seat' ? '/workspace/a' : '/workspace/b'))
      }),
    )
    const f = fixture()
    const tab = (root: string) => ({
      id: 'shared-tab-id',
      kind: 'dev-kit-code-server',
      signal: new AbortController().signal,
      visible: true,
      navigation: { params: { root, mode: 'sidebar' } },
    })
    const first = tab('/first-initial'),
      second = tab('/second-initial')
    const sessions = { byId: { seat: { cwd: '/workspace/a' }, other: { cwd: '/workspace/b' } } }
    const useSessions = (selector: (state: typeof sessions) => unknown) => selector(sessions)
    const Body = f.bodies[0]!
    render(
      <>
        <Body sessionId="seat" useTabInfo={() => ({ tab: first })} useSessions={useSessions} />
        <Body sessionId="other" useTabInfo={() => ({ tab: second })} useSessions={useSessions} />
      </>,
    )
    const selectWorkspace = async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Switch directory:/ }))
      await waitFor(() =>
        expect((screen.getByRole('button', { name: 'Select workspace directory' }) as HTMLButtonElement).disabled).toBe(
          false,
        ),
      )
      fireEvent.click(screen.getByRole('button', { name: 'Select workspace directory' }))
      fireEvent.click(screen.getByRole('button', { name: 'Switch directory' }))
    }
    await selectWorkspace()
    expect((screen.getByTitle('code-server') as HTMLIFrameElement).getAttribute('src')).toContain(
      'folder=%2Fworkspace%2Fa',
    )
    act(() => f.switchSeat('other'))
    expect((screen.getByTitle('code-server') as HTMLIFrameElement).getAttribute('src')).toContain(
      'folder=%2Fsecond-initial',
    )
    await selectWorkspace()
    expect((screen.getByTitle('code-server') as HTMLIFrameElement).getAttribute('src')).toContain(
      'folder=%2Fworkspace%2Fb',
    )
    act(() => f.switchSeat('seat'))
    expect((screen.getByTitle('code-server') as HTMLIFrameElement).getAttribute('src')).toContain(
      'folder=%2Fworkspace%2Fa',
    )
    expect(f.openTab).not.toHaveBeenCalled()
  })
  it('follows gated tree availability without loading a duplicate tree or fetching while unavailable', async () => {
    const fetch = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(treeResponse()))
    vi.stubGlobal('fetch', fetch)
    const f = fixture(false),
      abort = new AbortController()
    const tab = {
      id: 'editor',
      kind: 'dev-kit-code-server',
      signal: abort.signal,
      visible: true,
      navigation: { params: undefined },
    }
    const sessions = { byId: { seat: { cwd: '/workspace' } } },
      Body = f.bodies[0]!
    render(
      <Body
        sessionId="seat"
        useTabInfo={() => ({ tab })}
        useSessions={(selector: (state: typeof sessions) => unknown) => selector(sessions)}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /^Switch directory:/ }))
    expect(screen.getByRole('alert').textContent).toContain('directory tree is unavailable')
    expect(fetch).not.toHaveBeenCalled()
    act(() => f.setTree(true))
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'Select workspace directory' }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    )
    expect(fetch).toHaveBeenCalledOnce()
    act(() => f.setTree(false))
    expect(screen.queryByRole('button', { name: 'Select workspace directory' })).toBeNull()
    expect((screen.getByRole('button', { name: 'Switch directory' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTitle('code-server')).toBeDefined()
    expect(f.openTab).not.toHaveBeenCalled()
  })
  it('publishes only validated native links, opens its own registered type and releases effects once', () => {
    const f = fixture(),
      listener = vi.fn(),
      release = f.launcher.subscribe(listener),
      before = f.launcher.getSnapshot()
    expect(f.launcher.modes('seat', '/w').every((mode) => mode.enabled)).toBe(true)
    expect(f.launcher.open('seat', '/w/a', 'sidebar')).toEqual({ ok: true })
    expect(f.openTab).toHaveBeenCalledWith('dev-kit-code-server', { params: { root: '/w/a', mode: 'sidebar' } })
    expect(f.launcher.link('seat', '/w/a')).toMatchObject({ ok: true, url: expect.stringContaining('folder=%2Fw%2Fa') })
    f.set({ codeServer: { origin: window.location.origin, port: 9990, basePath: '/tools/' } })
    expect(f.launcher.getSnapshot()).toBeGreaterThan(before)
    expect(listener).toHaveBeenCalled()
    release()
    f.launcher.dispose()
    f.launcher.dispose()
    expect(f.listeners.size).toBe(0)
    expect(f.mountedListeners.size).toBe(0)
    for (const dispose of f.releases) expect(dispose).toHaveBeenCalledTimes(1)
  })
  it('preserves synchronous user gestures and reports blocked/unconfirmed popups', () => {
    const f = fixture(),
      open = vi.spyOn(window, 'open').mockReturnValue(window)
    expect(f.launcher.open('seat', '/w', 'newTab')).toEqual({ ok: true })
    expect(open).toHaveBeenCalledWith(expect.stringContaining('folder=%2Fw'), '_blank', 'noopener,noreferrer')
    open.mockReturnValue(null)
    expect(f.launcher.open('seat', '/w', 'newTab')).toMatchObject({ ok: false, reason: 'popup-unconfirmed' })
    open.mockImplementation(() => {
      throw new Error('private')
    })
    expect(f.launcher.open('seat', '/w', 'newTab')).toMatchObject({ ok: false, reason: 'popup-blocked' })
  })
  it('fails closed for invalid modes, paths, foreign sessions and absent registered type', () => {
    const f = fixture()
    expect(f.launcher.open('seat', '/w', 'invalid')).toMatchObject({ reason: 'invalid-mode' })
    expect(f.launcher.open('seat', 'javascript:alert(1)', 'sidebar')).toMatchObject({ ok: false })
    f.hideType()
    expect(f.launcher.open('seat', '/w', 'sidebar')).toMatchObject({ reason: 'sidebar-unavailable' })
    f.switchSeat()
    expect(f.launcher.open('seat', '/w', 'newTab')).toMatchObject({ reason: 'stale-session' })
    const abort = new AbortController()
    abort.abort()
    expect(f.launcher.open('other', '/w', 'newTab', abort.signal)).toMatchObject({ reason: 'cancelled' })
    f.launcher.dispose()
    expect(f.launcher.link('seat', '/w')).toMatchObject({ reason: 'cancelled' })
  })
  it('never spreads credentials or accepts hostile connection configuration', () => {
    const f = fixture()
    f.set({ codeServer: { origin: 'https://user:secret@host.test', port: 8080, basePath: '/' } })
    expect(f.launcher.link('seat', '/w')).toMatchObject({ ok: false })
    expect(f.launcher.modes('seat', '/w').every((mode) => !mode.enabled)).toBe(true)
    f.set({ codeServer: { origin: 'https://other.test', port: 8080, basePath: '/' } })
    expect(f.launcher.modes('seat', '/w').find((mode) => mode.mode === 'sidebar')?.reason).not.toBeNull()
  })
})
