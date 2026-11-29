// @vitest-environment jsdom
import * as React from 'react'
import { Context } from '@deepseek-ai/cordis'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { DirectoryStore, DirectoryState } from '../../src/client/directory-types.ts'
import { HeaderDirectoryMenu, __pure } from '../../src/client/index.ts'
import { snapshot } from './snapshot-fixture.ts'
import { rememberRegistrar, forgetRegistrar } from '../../src/client/registrar-modules.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
const en = __pure.text.en
const t = (key: keyof typeof en): string => en[key]
function fixture(withFolders = true) {
  const ctx = new Context(),
    openTab = vi.fn()
  if (withFolders) {
    ctx.provide('betterSidebar')
    ctx.set('betterSidebar', {
      features: ['targetedOpen', 'tabMeta'],
      getTab: () => true,
      isTabEnabled: () => true,
      openTab,
    })
  }
  ctx.provide('sidebarRight')
  ctx.set('sidebarRight', { mounted: { getSnapshot: () => 'seat' as SessionId, subscribe: () => () => {} } })
  const value: DirectoryState = { status: 'ready', snapshot: snapshot() }
  const listeners = new Set<() => void>()
  const store: DirectoryStore = {
    getSnapshot: () => value,
    subscribe: (_id, listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    retain: () => ({ dispose: vi.fn() }),
    refresh: vi.fn(),
    dispose: vi.fn(),
    size: () => 1,
  }
  // jsdom does not expose a layout/render-frame clock by default.
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0))
  vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id))
  return { ctx, store, openTab, listeners, launcherState: __pure.createLauncherState() }
}

describe('typed DevKit directory menu source DOM', () => {
  it('suppresses late async navigation fallback after close, and surfaces current navigation failure in the existing dialog', async () => {
    let finish!: (handled: boolean) => void
    const cancel = vi.fn()
    const surface = __pure.createMenuSurfaceState(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve
        }),
      cancel,
    )
    surface.open('one')
    surface.close()
    finish(false)
    await Promise.resolve()
    expect(surface.getSnapshot().open).toBe(false)
    expect(cancel).toHaveBeenCalledOnce()
    surface.open('two')
    finish(false)
    await Promise.resolve()
    expect(surface.getSnapshot()).toMatchObject({ sessionId: 'two', open: true, navigationFailed: true })
    surface.dispose()
  })
  it('routes the production header seat through the shared surface, never its old dropdown', async () => {
    const f = fixture()
    const onOpenSurface = vi.fn()
    try {
      render(<HeaderDirectoryMenu {...f} t={t} sessionId="seat" onOpenSurface={onOpenSurface} />)
      fireEvent.click(screen.getByRole('button', { name: 'Task directories' }))
      expect(onOpenSurface).toHaveBeenCalledWith('seat')
      expect(screen.queryByRole('menu')).toBeNull()
      fireEvent.keyDown(screen.getByRole('button', { name: 'Task directories' }), { key: 'ArrowDown' })
      expect(onOpenSurface).toHaveBeenCalledTimes(2)
    } finally {
      cleanup()
      await f.ctx.fiber.dispose()
    }
    expect(f.listeners.size).toBe(0)
  })
  it('reuses the Modal for the loaded tree while retaining recent metadata and sidebar targeting', async () => {
    const f = fixture(),
      close = vi.fn()
    const module = {
      AgentTreeView: (props: { scope: { sessionId: string; cwd: string } }) => (
        <div data-testid="tree">
          {props.scope.sessionId}:{props.scope.cwd}
        </div>
      ),
    }
    rememberRegistrar('agentTree', module)
    try {
      render(<HeaderDirectoryMenu {...f} t={t} sessionId="seat" surface="dialog" surfaceOpen onSurfaceClose={close} />)
      expect((await screen.findByTestId('tree')).textContent).toBe('seat:/workspace')
      expect(document.querySelectorAll('[data-dev-kit="directory-dialog-tree"]')).toHaveLength(1)
      expect(document.querySelector('[data-dev-kit="directory-dialog-auxiliary"]')).toBeNull()
      expect(document.querySelector('[data-dev-kit="launch-row"]')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Open in the sidebar' }))
      expect(f.openTab).toHaveBeenCalledWith(expect.objectContaining({ type: 'dev-kit:agent-tree' }), {
        sessionId: 'seat',
      })
      expect(close).toHaveBeenCalledOnce()
    } finally {
      cleanup()
      forgetRegistrar('agentTree', module)
      await f.ctx.fiber.dispose()
    }
  })
  it('docks through shared navigation and waits for target confirmation before closing the Modal', async () => {
    const f = fixture(),
      close = vi.fn()
    let resolve!: (handled: boolean) => void
    const onOpenSidebar = vi.fn(
      () =>
        new Promise<boolean>((done) => {
          resolve = done
        }),
    )
    const module = { AgentTreeView: () => <div>Tree</div> }
    rememberRegistrar('agentTree', module)
    try {
      render(
        <HeaderDirectoryMenu
          {...f}
          t={t}
          sessionId="seat"
          surface="dialog"
          surfaceOpen
          onSurfaceClose={close}
          onOpenSidebar={onOpenSidebar}
        />,
      )
      const button = screen.getByRole('button', { name: 'Open in the sidebar' })
      fireEvent.click(button)
      expect(onOpenSidebar).toHaveBeenCalledExactlyOnceWith('seat')
      expect(button.hasAttribute('disabled')).toBe(true)
      expect(close).not.toHaveBeenCalled()
      expect(f.openTab).not.toHaveBeenCalled()
      await act(async () => resolve(true))
      expect(close).toHaveBeenCalledOnce()
    } finally {
      cleanup()
      forgetRegistrar('agentTree', module)
      await f.ctx.fiber.dispose()
    }
  })
  it('does not treat a handled cancellation as a successful dock into another Session', async () => {
    const f = fixture(),
      close = vi.fn()
    let mounted = 'seat'
    f.ctx.set('sidebarRight', { mounted: { getSnapshot: () => mounted, subscribe: () => () => {} } })
    let resolve!: (handled: boolean) => void
    const onOpenSidebar = vi.fn(
      () =>
        new Promise<boolean>((done) => {
          resolve = done
        }),
    )
    const module = { AgentTreeView: () => <div>Tree</div> }
    rememberRegistrar('agentTree', module)
    try {
      render(
        <HeaderDirectoryMenu
          {...f}
          t={t}
          sessionId="seat"
          surface="dialog"
          surfaceOpen
          onSurfaceClose={close}
          onOpenSidebar={onOpenSidebar}
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: 'Open in the sidebar' }))
      mounted = 'other-seat'
      await act(async () => resolve(true))
      expect(close).not.toHaveBeenCalled()
      expect(screen.getByRole('dialog')).not.toBeNull()
      expect(screen.getByRole('button', { name: 'Open in the sidebar' }).hasAttribute('disabled')).toBe(false)
    } finally {
      cleanup()
      forgetRegistrar('agentTree', module)
      await f.ctx.fiber.dispose()
    }
  })
  it('keeps refused or throwing dock requests in the original Modal with an explicit failure', async () => {
    const module = { AgentTreeView: () => <div>Tree</div> }
    rememberRegistrar('agentTree', module)
    try {
      for (const throwing of [false, true]) {
        const f = fixture(),
          close = vi.fn()
        const onOpenSidebar = vi.fn(() => {
          if (throwing) throw new Error('refused')
          return false
        })
        try {
          render(
            <HeaderDirectoryMenu
              {...f}
              t={t}
              sessionId="seat"
              surface="dialog"
              surfaceOpen
              onSurfaceClose={close}
              onOpenSidebar={onOpenSidebar}
            />,
          )
          fireEvent.click(screen.getByRole('button', { name: 'Open in the sidebar' }))
          await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(en.sidebarMissing))
          expect(close).not.toHaveBeenCalled()
          expect(screen.getByRole('dialog')).not.toBeNull()
        } finally {
          cleanup()
          await f.ctx.fiber.dispose()
        }
      }
    } finally {
      forgetRegistrar('agentTree', module)
    }
  })
  it('ignores a late dock confirmation after the original Modal has unmounted', async () => {
    const f = fixture(),
      close = vi.fn()
    let resolve!: (handled: boolean) => void
    const onOpenSidebar = vi.fn(
      () =>
        new Promise<boolean>((done) => {
          resolve = done
        }),
    )
    const module = { AgentTreeView: () => <div>Tree</div> }
    rememberRegistrar('agentTree', module)
    try {
      const first = render(
        <HeaderDirectoryMenu
          {...f}
          t={t}
          sessionId="seat"
          surface="dialog"
          surfaceOpen
          onSurfaceClose={close}
          onOpenSidebar={onOpenSidebar}
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: 'Open in the sidebar' }))
      first.unmount()
      render(<HeaderDirectoryMenu {...f} t={t} sessionId="seat" surface="dialog" surfaceOpen onSurfaceClose={close} />)
      await act(async () => resolve(true))
      expect(close).not.toHaveBeenCalled()
      expect(screen.getByRole('dialog')).not.toBeNull()
    } finally {
      cleanup()
      forgetRegistrar('agentTree', module)
      await f.ctx.fiber.dispose()
    }
  })
  it('opens the original directory view and targets only the checked folder without creating a terminal', async () => {
    const f = fixture()
    try {
      render(<HeaderDirectoryMenu {...f} t={t} sessionId="seat" />)
      fireEvent.click(screen.getByRole('button', { name: /^Task directories/ }))
      const folders = await screen.findAllByRole('menuitem', { name: /^Open folder: project/ })
      fireEvent.click(folders[0]!)
      expect(f.openTab).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'editor',
          path: expect.stringMatching(/^\/workspace\/[ab]$/),
          meta: { dir: true },
        }),
        { sessionId: 'seat' },
      )
    } finally {
      cleanup()
      await f.ctx.fiber.dispose()
    }
    expect(f.listeners.size).toBe(0)
  })
  it('keeps optional folder failure explicit rather than claiming a successful open', async () => {
    const f = fixture(false)
    try {
      render(<HeaderDirectoryMenu {...f} t={t} sessionId="seat" />)
      fireEvent.click(screen.getByRole('button', { name: /^Task directories/ }))
      fireEvent.click((await screen.findAllByRole('menuitem', { name: /^Open folder: project/ }))[0]!)
      expect(await screen.findByRole('alert')).not.toBeNull()
      expect(screen.getByRole('alert').textContent).toContain(en.folderMissing)
      expect(f.openTab).not.toHaveBeenCalled()
    } finally {
      cleanup()
      await f.ctx.fiber.dispose()
    }
  })
  it('hides configured shortcuts without modifying shared tabs or terminal state', async () => {
    const f = fixture()
    const value = { showTerminalAction: false, showCodeServerAction: false }
    const state: ConfigFormSnapshot<typeof value> = {
      status: 'ready',
      value,
      writable: true,
      base: {},
      user: {},
      revision: 1,
    }
    const form: ConfigForm<typeof value> = {
      getSnapshot: () => state,
      subscribe: () => () => {},
      mutate: vi.fn(async () => true),
      set: vi.fn(async () => true),
      unset: vi.fn(async () => true),
    }
    try {
      render(<HeaderDirectoryMenu {...f} form={form} t={t} sessionId="seat" />)
      fireEvent.click(screen.getByRole('button', { name: /^Task directories/ }))
      await screen.findAllByRole('menuitem', { name: /^Open folder: project/ })
      expect(screen.queryByRole('menuitem', { name: /^Terminal:/ })).toBeNull()
      expect(screen.queryByRole('menuitem', { name: /^code-server:/ })).toBeNull()
      expect(form.set).not.toHaveBeenCalled()
      expect(f.openTab).not.toHaveBeenCalled()
    } finally {
      cleanup()
      await f.ctx.fiber.dispose()
    }
  })
  it('copies the path in place, reporting the outcome without a dialog or a directory change', async () => {
    const f = fixture()
    try {
      render(<HeaderDirectoryMenu {...f} t={t} sessionId="seat" />)
      fireEvent.click(screen.getByRole('button', { name: /^Task directories/ }))
      const paths = await screen.findAllByRole('menuitem', { name: /^Copy path:/ })
      fireEvent.click(paths[0]!)
      // The path is its own control: no intermediate dialog asks which spelling to use.
      expect(screen.queryByRole('dialog', { name: en.copyPath })).toBeNull()
      // The old dialog's two buttons are gone with it.
      expect(screen.queryByRole('button', { name: /Copy (absolute|workspace-relative) path/ })).toBeNull()
      expect(await screen.findByRole('status')).not.toBeNull()
      expect(f.openTab).not.toHaveBeenCalled()
    } finally {
      cleanup()
      await f.ctx.fiber.dispose()
    }
  })
})

describe('row height does not depend on status words', () => {
  it('keeps start-only and presence inside the details line', () => {
    const f = fixture()
    const data = f.store.getSnapshot('seat' as SessionId).snapshot!
    data.agents[0]!.directories[0]!.presence = 'unresolved'
    data.agents[0]!.coverage = { ...data.agents[0]!.coverage, status: 'start-only' }
    try {
      render(<HeaderDirectoryMenu {...f} t={t} sessionId="seat" />)
      fireEvent.click(screen.getByRole('button', { name: /^Task directories/ }))
      // The column that stacks heading over details must keep exactly two children:
      // a third status line is what changed the row height and made the list jump.
      const columns = [...document.querySelectorAll<HTMLElement>('[style*="flex-direction: column"]')]
      const label = columns.find((node) => node.textContent?.includes('project'))
      expect(label).toBeDefined()
      expect(label!.children.length).toBe(2)
      // Both status words still render, on the details line.
      expect(label!.textContent).toContain('Unresolved')
      expect(label!.textContent).toContain('Start only')
    } finally {
      cleanup()
    }
  })
})
