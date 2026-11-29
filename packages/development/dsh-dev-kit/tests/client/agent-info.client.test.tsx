// @vitest-environment jsdom
import * as React from 'react'
import { Context } from '@deepseek-ai/cordis'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HeaderDirectoryMenu, __pure } from '../../src/client/index.ts'
import { formatWrittenTime } from '../../src/client/agent-info.ts'
import type { DirectoryStore, DirectoryState } from '../../src/client/directory-types.ts'
import { snapshot } from './snapshot-fixture.ts'

const en = __pure.text.en
const t = (key: keyof typeof en) => en[key]
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
async function fixture(surface: 'menu' | 'dialog' = 'menu') {
  // jsdom has no layout. Supply deterministic widths only for focus fitting;
  // browser tests independently check actual geometry and native touch retargeting.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(
      0,
      0,
      this.hasAttribute('data-agent-id') ? 80 : this.hasAttribute('data-directory-path') ? 40 : 480,
      20,
    )
  })
  const ctx = new Context(),
    openSession = vi.fn(),
    data = snapshot()
  data.agents[0]!.label = 'A full unabridged Agent name'
  data.agents[0]!.directories[0]!.written = true
  data.agents[0]!.directories[0]!.lastWrittenAt = Date.UTC(2026, 10, 21, 14, 36, 55)
  ctx.provide('uiWorkspace')
  ctx.set('uiWorkspace', { openSession })
  ctx.provide('sidebarRight')
  ctx.set('sidebarRight', { mounted: { getSnapshot: () => 'seat', subscribe: () => () => {} } })
  const state: DirectoryState = { status: 'ready', snapshot: data }
  const store: DirectoryStore = {
    getSnapshot: () => state,
    subscribe: () => () => {},
    retain: () => ({ dispose() {} }),
    refresh() {},
    dispose() {},
    size: () => 1,
  }
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0))
  vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id))
  vi.stubGlobal(
    'PointerEvent',
    class extends MouseEvent {
      pointerId: number
      pointerType: string
      isPrimary: boolean
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init)
        this.pointerId = init.pointerId ?? 1
        this.pointerType = init.pointerType ?? 'touch'
        this.isPrimary = init.isPrimary ?? true
      }
    },
  )
  const props = {
    ctx,
    store,
    t,
    sessionId: 'seat',
    surface,
    launcherState: __pure.createLauncherState(),
    onSurfaceClose: vi.fn(),
  }
  const mounted = render(<HeaderDirectoryMenu {...props} />)
  if (surface === 'menu') fireEvent.click(screen.getByRole('button', { name: /^Task directories/ }))
  const button = document.querySelector<HTMLButtonElement>('[data-agent-id="seat"] [data-dev-kit="agent-action"]')!
  expect(button).not.toBeNull()
  return { ctx, data, props, mounted, button, openSession }
}
const down = (button: HTMLElement) =>
  fireEvent.pointerDown(button, { pointerType: 'touch', pointerId: 1, isPrimary: true, clientX: 100, clientY: 100 })

describe('Agent time tooltip and touch information dialog', () => {
  it('shows absolute confirmed time in hover/ARIA without creating a visible text badge', async () => {
    const f = await fixture()
    try {
      const expected = formatWrittenTime(f.data.agents[0]!.directories[0]!.lastWrittenAt)!
      const icon = f.button.querySelector('[data-agent-written]')!
      // The explanation is a Tooltip bubble, not a native title, so the same text now
      // lives on the anchor's accessible description.
      expect(icon.getAttribute('aria-label')).toContain(`${en.lastWritten}: ${expected}`)
      expect(f.button.getAttribute('aria-label')).toContain(expected)
      expect(f.button.textContent).not.toContain('2026-11-21')
      expect(f.openSession).not.toHaveBeenCalled()
    } finally {
      cleanup()
      await f.ctx.fiber.dispose()
    }
  })
  it.each(['menu'] as const)(
    'long-presses %s labels to read details, not navigate; close restores the original surface',
    async (surface) => {
      const f = await fixture(surface)
      try {
        vi.useFakeTimers()
        down(f.button)
        act(() => {
          vi.advanceTimersByTime(500)
        })
        const dialog = screen.getByRole('dialog', { name: en.agentInfo })
        expect(dialog.textContent).toContain('A full unabridged Agent name')
        expect(dialog.textContent).toContain('/workspace/a/src')
        expect(dialog.textContent).toContain(formatWrittenTime(f.data.agents[0]!.directories[0]!.lastWrittenAt))
        fireEvent.pointerUp(window, { pointerId: 1 })
        fireEvent.click(f.button)
        expect(f.openSession).not.toHaveBeenCalled()
        expect(document.querySelector('button button,button a')).toBeNull()
        fireEvent.click(within(dialog).getByRole('button', { name: en.close }))
        expect(screen.queryByRole('dialog', { name: en.agentInfo })).toBeNull()
        expect(document.querySelectorAll('[data-dev-kit="launch-row"]').length).toBeGreaterThan(0)
        expect(f.props.onSurfaceClose).not.toHaveBeenCalled()
        act(() => {
          vi.advanceTimersByTime(20)
        })
        expect(document.activeElement?.closest('[data-agent-id]')?.getAttribute('data-agent-id')).toBe('seat')
      } finally {
        cleanup()
        vi.useRealTimers()
        await f.ctx.fiber.dispose()
      }
    },
  )
  it.each(['move', 'cancel', 'scroll', 'seat-change', 'unmount'])(
    'does not open or navigate after %s while holding',
    async (mode) => {
      const f = await fixture()
      try {
        vi.useFakeTimers()
        down(f.button)
        act(() => {
          vi.advanceTimersByTime(200)
        })
        if (mode === 'move') fireEvent.pointerMove(f.button, { pointerId: 1, clientX: 100, clientY: 120 })
        else if (mode === 'cancel') fireEvent.pointerCancel(window, { pointerId: 1 })
        else if (mode === 'scroll') fireEvent.scroll(window)
        else if (mode === 'seat-change') f.mounted.rerender(<HeaderDirectoryMenu {...f.props} sessionId="other" />)
        else f.mounted.unmount()
        act(() => {
          vi.advanceTimersByTime(600)
        })
        expect(screen.queryByRole('dialog', { name: en.agentInfo })).toBeNull()
        expect(f.openSession).not.toHaveBeenCalled()
      } finally {
        cleanup()
        vi.useRealTimers()
        await f.ctx.fiber.dispose()
      }
    },
  )
  it('short tap still opens the Agent conversation; keyboard detail action does not', async () => {
    const f = await fixture()
    try {
      vi.useFakeTimers()
      down(f.button)
      act(() => {
        vi.advanceTimersByTime(100)
      })
      fireEvent.pointerUp(window, { pointerId: 1 })
      fireEvent.click(f.button)
      expect(f.openSession).toHaveBeenCalledExactlyOnceWith('seat')
    } finally {
      cleanup()
      vi.useRealTimers()
      await f.ctx.fiber.dispose()
    }
    const g = await fixture()
    try {
      fireEvent.keyDown(g.button, { key: 'F10', shiftKey: true })
      const dialog = screen.getByRole('dialog', { name: en.agentInfo })
      expect(g.openSession).not.toHaveBeenCalled()
      fireEvent.click(within(dialog).getByRole('button', { name: en.openAgent }))
      expect(g.openSession).toHaveBeenCalledExactlyOnceWith('seat')
    } finally {
      cleanup()
      await g.ctx.fiber.dispose()
    }
  })
  it('shows navigation failure inside the information dialog instead of hiding it behind the parent menu', async () => {
    const f = await fixture()
    try {
      fireEvent.keyDown(f.button, { key: 'F10', shiftKey: true })
      f.openSession.mockImplementation(() => {
        throw new Error('private transport')
      })
      const dialog = screen.getByRole('dialog', { name: en.agentInfo })
      fireEvent.click(within(dialog).getByRole('button', { name: en.openAgent }))
      expect(within(dialog).getByRole('alert').textContent).toBe(en.navigationFailed)
    } finally {
      cleanup()
      await f.ctx.fiber.dispose()
    }
  })
  it('does not manufacture time for old flags or claim read-only for missing write evidence', async () => {
    const f = await fixture()
    try {
      delete f.data.agents[0]!.directories[0]!.lastWrittenAt
      fireEvent.keyDown(f.button, { key: 'F10', shiftKey: true })
      expect(screen.getByRole('dialog', { name: en.agentInfo }).textContent).not.toContain(en.lastWritten)
      expect(screen.getByRole('dialog', { name: en.agentInfo }).textContent).not.toContain('read-only')
    } finally {
      cleanup()
      await f.ctx.fiber.dispose()
    }
  })
})
