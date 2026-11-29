// @vitest-environment jsdom
import * as React from 'react'
import { Context } from '@deepseek-ai/cordis'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import {
  HeaderDirectoryMenu,
  SessionMenuOverlay,
  createMenuSurfaceState,
  createLauncherState,
  registerTreeFileActions,
} from '../../src/client/header-menu.tsx'
import { rememberRegistrar, forgetRegistrar } from '../../src/client/registrar-modules.ts'
import type { TreeActionNavigation, TreeActionRow } from '../../src/client/tree-action-navigation.ts'
import { snapshot } from './snapshot-fixture.ts'

const disposers: Array<() => Promise<void>> = []
afterEach(async () => {
  cleanup()
  for (const dispose of disposers.splice(0)) await dispose()
})
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
function fixture() {
  const ctx = new Context(),
    actions = new Map<string, { run: (row: TreeActionRow) => unknown }>(),
    openTab = vi.fn()
  let mounted = 'seat'
  const listeners = new Set<() => void>()
  ctx.provide('sidebarRight')
  ctx.set('sidebarRight', {
    mounted: {
      getSnapshot: () => mounted,
      subscribe: (fn: () => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    },
  })
  ctx.provide('betterSidebar')
  ctx.set('betterSidebar', {
    features: ['targetedOpen', 'tabMeta'],
    getTab: () => true,
    openTab,
    registerFileAction: (value: { id: string; run: (row: TreeActionRow) => unknown }) => {
      actions.set(value.id, value)
      return () => actions.delete(value.id)
    },
  })
  const value = { status: 'ready' as const, snapshot: snapshot() }
  const store = {
    getSnapshot: () => value,
    subscribe: () => () => {},
    retain: () => ({ dispose: () => {} }),
    refresh: vi.fn(),
    dispose: () => {},
    size: () => 1,
  }
  const launchers = createLauncherState(),
    t = (key: any) => key
  const release = registerTreeFileActions(ctx, launchers, t, (_sessionId, path) =>
    path.startsWith('/workspace/a') ? 'a' : null,
  )!
  let props: any
  const module = {
    AgentTreeView: (value: any) => {
      props = value
      return <div>Tree</div>
    },
  }
  rememberRegistrar('agentTree', module)
  const close = vi.fn(),
    prepare = vi.fn(() => true as boolean | Promise<boolean>)
  disposers.push(async () => {
    forgetRegistrar('agentTree', module)
    release()
    await ctx.fiber.dispose()
  })
  const view = render(
    <HeaderDirectoryMenu
      ctx={ctx}
      store={store}
      launcherState={launchers}
      t={t}
      sessionId="seat"
      surface="dialog"
      surfaceOpen
      onSurfaceClose={close}
      onPrepareSidebar={prepare}
    />,
  )
  return {
    ctx,
    store,
    launchers,
    actions,
    close,
    prepare,
    view,
    get props() {
      return props
    },
    openTab,
    t,
    mount(id: string) {
      mounted = id
      act(() => {
        for (const fn of listeners) fn()
      })
    },
    run(kind: string, child?: string) {
      return actions.get(`dev-kit:tree-${kind}`)!.run({
        path: '/workspace/a',
        isDir: true,
        sessionId: 'seat',
        navigation: props.navigation,
        ...(child ? { child } : {}),
      })
    },
  }
}
it('closes only after the real terminal promise has an id, never at dispatch or on void completion', async () => {
  const f = fixture(),
    result = deferred<string>(),
    open = vi.fn(() => result.promise)
  f.launchers.set({ terminal: { open } as never })
  const pending = f.run('terminal')
  await act(async () => {})
  expect(open).toHaveBeenCalledOnce()
  expect(f.close).not.toHaveBeenCalled()
  await act(async () => result.resolve('owned-id'))
  await pending
  expect(f.close).toHaveBeenCalledOnce()
  const g = fixture()
  g.launchers.set({ terminal: { open: async () => undefined } as never })
  await expect(g.run('terminal')).rejects.toThrow('terminalCreation')
  expect(g.close).not.toHaveBeenCalled()
})
it.each(['creation', 'timeout'])(
  'keeps terminal %s failures open and rejects with explicit translated errors',
  async (reason) => {
    const f = fixture()
    f.launchers.set({
      terminal: {
        open: async () => {
          throw new Error(reason)
        },
      } as never,
    })
    await expect(f.run('terminal')).rejects.toThrow(reason === 'timeout' ? 'terminalTimeout' : 'terminalCreation')
    expect(f.close).not.toHaveBeenCalled()
  },
)
it('checks code-server Result.ok and only accepts the sidebar leaf; newTab stays synchronous and never prepares or closes', async () => {
  const f = fixture(),
    open = vi.fn(() => ({ ok: false, reason: 'sidebar-unavailable' }))
  f.launchers.set({ codeServer: { open } as never })
  expect(f.run('code-server')).toBeUndefined()
  expect(open).not.toHaveBeenCalled()
  expect(() => f.run('code-server', 'sidebar')).toThrow('sidebarMissing')
  expect(f.close).not.toHaveBeenCalled()
  open.mockReturnValue({ ok: true } as never)
  f.prepare.mockClear()
  const result = f.run('code-server', 'newTab')
  expect(result).toEqual({ ok: true })
  expect(f.prepare).not.toHaveBeenCalled()
  expect(f.close).not.toHaveBeenCalled()
  expect(open.mock.calls.at(-1)).toEqual(['seat', '/workspace/a', 'newTab', f.props.navigation.signal, true])
  f.run('code-server', 'sidebar')
  expect(f.close).toHaveBeenCalledOnce()
})
it('file and search share one accepted open wrapper, wait for preparation and retain failures', async () => {
  const f = fixture(),
    ready = deferred<boolean>()
  f.prepare.mockReturnValue(ready.promise)
  const pending = f.props.onOpenFile('/workspace/a/file')
  expect(f.openTab).not.toHaveBeenCalled()
  expect(f.close).not.toHaveBeenCalled()
  await act(async () => ready.resolve(true))
  await pending
  expect(f.openTab).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'editor', path: '/workspace/a/file', meta: { dir: false } }),
    { sessionId: 'seat' },
  )
  expect(f.close).toHaveBeenCalledOnce()
  const g = fixture()
  g.openTab.mockImplementation(() => {
    throw new Error('refused')
  })
  await act(async () => g.props.onOpenFile('/workspace/a/file'))
  expect(g.close).not.toHaveBeenCalled()
  expect(screen.getByRole('alert').textContent).toContain('actionFailed')
})
it.each(['unmount', 'scope', 'closed'])(
  'suppresses late terminal acceptance after %s without cancelling an accepted launcher',
  async (change) => {
    const f = fixture(),
      result = deferred<string>()
    f.launchers.set({ terminal: { open: () => result.promise } as never })
    const navigation: TreeActionNavigation = f.props.navigation,
      pending = f.run('terminal')
    await act(async () => {})
    if (change === 'unmount') f.view.unmount()
    else if (change === 'scope') f.mount('other')
    else
      f.view.rerender(
        <HeaderDirectoryMenu
          ctx={f.ctx}
          store={f.store}
          launcherState={f.launchers}
          t={f.t}
          sessionId="seat"
          surface="dialog"
          surfaceOpen={false}
          onSurfaceClose={f.close}
        />,
      )
    await act(async () => result.resolve('owned-id'))
    await pending
    expect(f.close).not.toHaveBeenCalled()
    expect(navigation.current()).toBe(false)
  },
)
it('fences the public overlay close callback by the exact still-open session and value.key before React rerenders', async () => {
  const f = fixture()
  f.view.unmount()
  const surface = createMenuSurfaceState()
  surface.open('seat')
  render(
    <SessionMenuOverlay
      ctx={f.ctx}
      store={f.store}
      launcherState={f.launchers}
      t={f.t}
      surfaceState={surface}
      onPrepareSidebar={f.prepare}
    />,
  )
  const old: TreeActionNavigation = f.props.navigation
  act(() => {
    surface.close()
    surface.open('seat')
    old.accepted('file')
  })
  expect(surface.getSnapshot().open).toBe(true)
  const current: TreeActionNavigation = f.props.navigation
  current.accepted('newTab' as never)
  expect(surface.getSnapshot().open).toBe(true)
  act(() => current.accepted('file'))
  expect(surface.getSnapshot().open).toBe(false)
  surface.dispose()
})
it('keeps a same-key Modal handoff stable across parent slot rerenders while target preparation is pending', async () => {
  const f = fixture()
  f.view.unmount()
  const surface = createMenuSurfaceState()
  surface.open('seat')
  const ready = deferred<boolean>(),
    open = vi.fn(async () => 'owned-id')
  f.prepare.mockReturnValue(ready.promise)
  f.launchers.set({ terminal: { open } as never })
  const props = {
    ctx: f.ctx,
    store: f.store,
    launcherState: f.launchers,
    t: f.t,
    surfaceState: surface,
    onPrepareSidebar: f.prepare,
  }
  const view = render(<SessionMenuOverlay {...props} />)
  const original: TreeActionNavigation = f.props.navigation
  const pending = f.run('terminal')
  view.rerender(<SessionMenuOverlay {...props} onPrepareSidebar={() => f.prepare()} />)
  expect(f.props.navigation).toBe(original)
  expect(original.signal.aborted).toBe(false)
  expect(open).not.toHaveBeenCalled()
  await act(async () => ready.resolve(true))
  await pending
  expect(open).toHaveBeenCalledOnce()
  expect(surface.getSnapshot().open).toBe(false)
  surface.dispose()
})
it('cancels an unstarted preparation and never dispatches into another target', async () => {
  const f = fixture(),
    ready = deferred<boolean>(),
    open = vi.fn()
  f.prepare.mockReturnValue(ready.promise)
  f.launchers.set({ terminal: { open } as never })
  const pending = expect(f.run('terminal')).rejects.toThrow('cancelled')
  f.mount('other')
  await act(async () => ready.resolve(true))
  await pending
  expect(open).not.toHaveBeenCalled()
  expect(f.close).not.toHaveBeenCalled()
})
it('copies the containing checkout branch and refuses when there is none', async () => {
  const f = fixture(),
    writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const action = f.actions.get('dev-kit:tree-copy-branch')!
  await action.run({
    path: '/workspace/a/src',
    isDir: true,
    sessionId: 'seat',
    navigation: f.props.navigation,
  } as never)
  expect(writeText).toHaveBeenCalledWith('a')
  const g = fixture()
  await expect(
    g.actions.get('dev-kit:tree-copy-branch')!.run({
      path: '/outside',
      isDir: true,
      sessionId: 'seat',
      navigation: g.props.navigation,
    } as never),
  ).rejects.toThrow('noBranch')
  vi.unstubAllGlobals()
})
