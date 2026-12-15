// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDirectoryStripActions } from '../../src/client/directory-strip-actions.ts'
import { rpxSelectedProject } from '../../src/client/tree/rpx-target.ts'
import type { ViewConfig } from '../../src/client/settings.tsx'
import type { DirectoryStore, DirectoryState } from '../../src/client/directory-types.ts'
import type { DirectoryLockStore, LockState } from '../../src/client/directory-lock.ts'
import { DirectoryStrip, __pure } from '../../src/client/index.ts'
import { snapshot } from './snapshot-fixture.ts'

const en = __pure.text.en
const t = (key: keyof typeof en) => en[key]
beforeEach(() => {
  // jsdom has no ResizeObserver. The real tooltip uses it after focus restoration.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function readyStore(data = snapshot()): DirectoryStore {
  const value: DirectoryState = { status: 'ready', snapshot: data as never }
  return {
    getSnapshot: () => value,
    subscribe: () => () => {},
    retain: () => ({ dispose() {} }),
    refresh() {},
    dispose() {},
    size: () => 1,
  }
}

function pinStore(lock: LockState): DirectoryLockStore & { written: Array<string | null> } {
  const written: Array<string | null> = []
  return {
    written,
    getSnapshot: () => lock,
    subscribe: () => () => {},
    retain: () => ({ dispose() {} }),
    set: async (_sessionId, path) => {
      written.push(path)
      return true
    },
    dispose() {},
  }
}

function surface() {
  const opened: Array<{ sessionId: string }> = []
  return {
    opened,
    state: {
      subscribe: () => () => {},
      getSnapshot: () => ({ open: false, sessionId: undefined, displayTitle: '' }),
      open: (sessionId: string) => {
        opened.push({ sessionId })
      },
      close: () => {},
      dispose: () => {},
    },
  }
}

describe('ambient directory strip', () => {
  it('names the leading checkout and opens the shared view when clicked', () => {
    const data = snapshot()
    data.gitStatus = { '/workspace/a': { state: 'dirty', checkedAt: 1 } } as never
    const menu = surface()
    render(
      React.createElement(DirectoryStrip, {
        store: readyStore(data),
        lockStore: pinStore({ status: 'ready', lock: null }),
        surfaceState: menu.state as never,
        t,
        sessionId: 'seat',
      }),
    )
    const button = screen.getByRole('button')
    // repo and branch are separate text nodes; the accessible name covers both.
    expect(button.getAttribute('aria-label')).toContain('project')
    expect(button.getAttribute('aria-label')).toContain('a')
    // The path moved into the Tooltip bubble; the anchor keeps the accessible name.
    expect(button.getAttribute('aria-label')).toBe(`${en.stripAria}: project @ a`)
    fireEvent.click(button)
    expect(menu.opened).toEqual([{ sessionId: 'seat' }])
  })

  it('renders nothing until the pin has answered, so the leading row cannot jump', () => {
    const { container } = render(
      React.createElement(DirectoryStrip, {
        store: readyStore(),
        lockStore: pinStore({ status: 'loading', lock: null }),
        surfaceState: surface().state as never,
        t,
        sessionId: 'seat',
      }),
    )
    expect(container.querySelector('[data-dev-kit="directory-strip"]')).toBeNull()
  })

  it('leads with the workspace before any checkout is used, without inventing a repository', () => {
    const data = snapshot()
    data.agents = []
    const { container } = render(
      React.createElement(DirectoryStrip, {
        store: readyStore(data),
        lockStore: pinStore({ status: 'ready', lock: null }),
        surfaceState: surface().state as never,
        t,
        sessionId: 'seat',
      }),
    )
    expect(container.querySelector('[data-dev-kit="directory-strip"]')).not.toBeNull()
    // The workspace root is not a checkout here, so the label is the folder name.
    expect(screen.getByRole('button').getAttribute('aria-label')).toBe(`${en.stripAria}: workspace`)
  })

  it('renders nothing when the snapshot has neither a checkout nor a workspace root', () => {
    const data = snapshot()
    data.agents = []
    data.workspaceRoot = null
    const { container } = render(
      React.createElement(DirectoryStrip, {
        store: readyStore(data),
        lockStore: pinStore({ status: 'ready', lock: null }),
        surfaceState: surface().state as never,
        t,
        sessionId: 'seat',
      }),
    )
    expect(container.querySelector('[data-dev-kit="directory-strip"]')).toBeNull()
  })

  it('renders nothing while the snapshot is not ready', () => {
    const store = readyStore()
    // useSyncExternalStore needs a cached snapshot: a fresh object per read loops forever.
    const NOT_READY: DirectoryState = { status: 'loading', snapshot: undefined }
    const loading: DirectoryStore = { ...store, getSnapshot: () => NOT_READY }
    const { container } = render(
      React.createElement(DirectoryStrip, {
        store: loading,
        lockStore: pinStore({ status: 'ready', lock: null }),
        surfaceState: surface().state as never,
        t,
        sessionId: 'seat',
      }),
    )
    expect(container.querySelector('[data-dev-kit="directory-strip"]')).toBeNull()
  })

  it('leads with the pinned checkout even when the shell sits elsewhere', () => {
    const data = snapshot()
    const menu = surface()
    render(
      React.createElement(DirectoryStrip, {
        store: readyStore(data),
        lockStore: pinStore({ status: 'ready', lock: { path: '/workspace/b', at: 5 } }),
        surfaceState: menu.state as never,
        t,
        sessionId: 'seat',
      }),
    )
    expect(screen.getByRole('button').getAttribute('aria-label')).toBe(`${en.stripAria}: project @ b`)
  })

  it('keeps rendering the rule order when the pin could not be read', () => {
    const data = snapshot()
    render(
      React.createElement(DirectoryStrip, {
        store: readyStore(data),
        lockStore: pinStore({ status: 'failed', lock: null }),
        surfaceState: surface().state as never,
        t,
        sessionId: 'seat',
      }),
    )
    expect(screen.getByRole('button').getAttribute('aria-label')).toBe(`${en.stripAria}: project @ a`)
  })
})

function shortcuts(
  config?: ViewConfig,
  mainSession = (): string | undefined => 'main',
  prepare = vi.fn<ReturnType<typeof createDirectoryStripActions>['prepare']>(() => true),
  capabilities?: Partial<Parameters<typeof createDirectoryStripActions>[1]>,
) {
  const notify = vi.fn(),
    openTab = vi.fn()
  const terminal = vi.fn().mockResolvedValue('new-terminal'),
    codeServer = vi.fn(() => ({ ok: true }))
  const launchers = __pure.createLauncherState()
  launchers.set({ terminal: { open: terminal } as never, codeServer: { open: codeServer } as never })
  const menu = surface()
  const value = { status: 'ready', value: config }
  const props = {
    store: readyStore(),
    lockStore: pinStore({ status: 'ready', lock: { path: '/workspace/b', at: 5 } }),
    surfaceState: menu.state,
    actions: createDirectoryStripActions(
      launchers,
      {
        sidebar: () => ({ openTab, getTab: () => ({}) }),
        prepare,
        notify,
        mainSession,
        ...capabilities,
      },
      t,
    ),
    form: { getSnapshot: () => value, subscribe: () => () => {} } as never,
    sessionId: 'seat',
    t,
  }
  const view = render(<DirectoryStrip {...props} />)
  const button = () => screen.getByRole('button', { name: `${en.stripAria}: project @ b` })
  const open = () => fireEvent.contextMenu(button(), { clientX: 220, clientY: 410 })
  const choose = (name: string) => fireEvent.click(screen.getByRole('menuitem', { name }))
  return { ...view, props, button, open, choose, notify, openTab, prepare, terminal, codeServer, menu }
}

function rpxResponse(...names: string[]) {
  return new Response(
    JSON.stringify({
      schemaVersion: 1,
      state: 'ready',
      panelUrl: 'https://rpx.example.com/',
      directories: names.map((name) => ({
        path: `/workspace/${name}`,
        configPath: `/workspace/${name}/rpx.config.ts`,
      })),
    }),
  )
}

it('opens a keyboard-accessible context menu without changing the normal click', () => {
  const { button, open, menu } = shortcuts()
  button().focus()
  fireEvent.keyDown(button(), { key: 'F10', shiftKey: true })
  const popup = screen.getByRole('menu')
  expect(within(popup).getByRole('menuitem', { name: en.copyAbsolutePath })).not.toBeNull()
  expect(menu.opened).toEqual([])
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  expect(screen.queryByRole('menu')).toBeNull()
  expect(document.activeElement).toBe(button())
  const trigger = button()
  const strip = trigger.parentElement
  open()
  expect(button()).toBe(trigger)
  expect(trigger.parentElement).toBe(strip)
  expect(strip?.getAttribute('data-dev-kit')).toBe('directory-strip')
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  expect(trigger.getAttribute('aria-controls')).toBe(screen.getByRole('menu').id)
  expect(screen.getByRole('menu').parentElement).toBe(document.body)
  fireEvent.click(trigger)
  expect(screen.queryByRole('menu')).toBeNull()
  expect(menu.opened).toEqual([{ sessionId: 'seat' }])
})

it('closes on another context menu and restores focus without replacing an updated directory button', () => {
  const closeHostMenu = vi.fn()
  const unsubscribe = vi.fn()
  let hostOpened: (() => void) | undefined
  const { open, button, rerender, props } = shortcuts(undefined, undefined, undefined, {
    closeHostMenu,
    onHostMenuOpen: (close) => {
      hostOpened = close
      return unsubscribe
    },
  })
  open()
  expect(closeHostMenu).toHaveBeenCalledOnce()
  act(() => hostOpened?.())
  expect(screen.queryByRole('menu')).toBeNull()
  expect(unsubscribe).toHaveBeenCalledOnce()

  open()
  fireEvent.contextMenu(document.body)
  expect(screen.queryByRole('menu')).toBeNull()

  const trigger = button()
  open()
  const menu = screen.getByRole('menu')
  expect(menu.contains(document.activeElement)).toBe(true)
  rerender(
    <DirectoryStrip {...props} lockStore={pinStore({ status: 'ready', lock: { path: '/workspace/a', at: 10 } })} />,
  )
  expect(screen.queryByRole('menu')).toBeNull()
  expect(screen.getByRole('button', { name: `${en.stripAria}: project @ a` })).toBe(trigger)
  expect(document.activeElement).toBe(trigger)
})

it('does not read or reveal RPX when the optional tab is absent', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const { open, choose, prepare, notify } = shortcuts(undefined, undefined, undefined, { sidebar: () => undefined })
  open()
  choose(en.agentTreeRpxTitle)
  await waitFor(() => expect(notify).toHaveBeenCalledWith(en.sidebarMissing))
  expect(fetch).not.toHaveBeenCalled()
  expect(prepare).not.toHaveBeenCalled()
})

it('copies and launches from the displayed pin, not the cwd or the first recent row', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  const { open, choose, notify, terminal, codeServer } = shortcuts()
  try {
    for (const [label, value] of [
      [en.copyAbsolutePath, '/workspace/b'],
      [en.copyRelativePath, 'b'],
      [en.copyBranch, 'b'],
    ] as const) {
      open()
      choose(label)
      expect(writeText).toHaveBeenLastCalledWith(value)
    }
    await waitFor(() => expect(notify).toHaveBeenCalledWith(en.copiedBranch))
  } finally {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
    else Reflect.deleteProperty(navigator, 'clipboard')
  }
  open()
  choose(en.terminal)
  await waitFor(() =>
    expect(terminal).toHaveBeenCalledWith('seat', '/workspace/b', expect.any(Function), expect.any(AbortSignal)),
  )
  for (const [label, mode] of [
    [en.sidebarMode, 'sidebar'],
    [en.newTabMode, 'newTab'],
  ] as const) {
    open()
    choose(en.codeServer)
    choose(label)
    await waitFor(() =>
      expect(codeServer).toHaveBeenLastCalledWith(
        'seat',
        '/workspace/b',
        mode,
        expect.any(AbortSignal),
        mode === 'newTab',
      ),
    )
  }
})

it('hides disabled actions and does not invent a branch for a workspace root', () => {
  const { open, rerender, props } = shortcuts({
    showTerminalAction: false,
    showCodeServerAction: false,
    rpx: { enabled: false },
  })
  open()
  for (const name of [en.terminal, en.codeServer, en.agentTreeRpxTitle]) {
    expect(screen.queryByRole('menuitem', { name })).toBeNull()
  }
  const root = snapshot()
  root.agents = []
  rerender(<DirectoryStrip {...props} store={readyStore(root)} />)
  expect(screen.queryByRole('menu')).toBeNull()
  fireEvent.contextMenu(screen.getByRole('button', { name: `${en.stripAria}: workspace` }))
  expect(screen.queryByRole('menuitem', { name: en.copyBranch })).toBeNull()
})

it('reads RPX only on selection and selects the exact worktree without a warmed tree', async () => {
  const fetch = vi.fn().mockResolvedValue(rpxResponse('a', 'b'))
  vi.stubGlobal('fetch', fetch)
  const ready = Promise.withResolvers<boolean>()
  const prepare = vi.fn(() => ready.promise)
  const { open, choose, openTab } = shortcuts(undefined, undefined, prepare)
  open()
  expect(fetch).not.toHaveBeenCalled()
  choose(en.agentTreeRpxTitle)
  await waitFor(() => expect(prepare).toHaveBeenCalledWith('seat', expect.any(AbortSignal)))
  expect(openTab).not.toHaveBeenCalled()
  ready.resolve(true)
  await waitFor(() =>
    expect(openTab).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: 'dev-kit:rpx', path: '/workspace/b/rpx.config.ts' }),
      { sessionId: 'seat' },
    ),
  )
  expect(new URL(fetch.mock.calls[0]![0]).searchParams.toString()).toBe('sessionId=seat')
  expect(rpxSelectedProject('seat')).toBe('/workspace/b/rpx.config.ts')
})

it('reports a missing RPX target without falling back to another project', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(rpxResponse('a')))
  const { open, choose, openTab, notify } = shortcuts()
  open()
  choose(en.agentTreeRpxTitle)
  await waitFor(() => expect(notify).toHaveBeenCalledWith(en.stripRpxMissing))
  expect(openTab).not.toHaveBeenCalled()
})

it('closes a stale menu and cancels an in-flight RPX open on Session change', async () => {
  const request = Promise.withResolvers<Response>()
  const fetch = vi.fn((_url: string, _options: RequestInit) => request.promise)
  vi.stubGlobal('fetch', fetch)
  const { open, choose, openTab, notify, rerender, props } = shortcuts()
  open()
  rerender(
    <DirectoryStrip {...props} sessionId="changed" store={readyStore({ ...snapshot(), sessionId: 'changed' })} />,
  )
  expect(screen.queryByRole('menu')).toBeNull()
  open()
  choose(en.agentTreeRpxTitle)
  const signal = fetch.mock.calls[0]?.[1].signal
  expect(signal?.aborted).toBe(false)
  rerender(<DirectoryStrip {...props} sessionId="again" />)
  expect(signal?.aborted).toBe(true)
  await act(async () => request.resolve(rpxResponse('b')))
  expect(openTab).not.toHaveBeenCalled()
  expect(notify).not.toHaveBeenCalled()
})

it('does not open a late RPX result when the Host changes Session before React renders', async () => {
  const request = Promise.withResolvers<Response>()
  vi.stubGlobal(
    'fetch',
    vi.fn(() => request.promise),
  )
  let current = 'main'
  const { open, choose, openTab, prepare } = shortcuts(undefined, () => current)
  open()
  choose(en.agentTreeRpxTitle)
  current = 'elsewhere'
  await act(async () => request.resolve(rpxResponse('b')))
  expect(openTab).not.toHaveBeenCalled()
  expect(prepare).not.toHaveBeenCalled()
})
