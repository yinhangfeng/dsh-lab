// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef, useState, useSyncExternalStore } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Menu, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { BrowserViewsFrame, type BrowserViewsFrameProps } from '../../src/client/sidebar-shell/BrowserViewsFrame.tsx'
import { createBrowserViewsModel, CLASSIFIED_VIEW, NATIVE_VIEW } from '../../src/client/sidebar-shell/view-model.ts'
import { createScrollHandoff } from '../../src/client/sidebar-shell/scroll-handoff.ts'
import { en } from '../../src/client/sidebar-shell/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  // The remembered view is browser state: clear it so one test's switch cannot
  // start the next test on the classified pane.
  globalThis.localStorage?.clear()
})

function fixture(kind: 'picker' | 'context' | 'modal') {
  const model = createBrowserViewsModel()
  model.sync(
    [{ id: CLASSIFIED_VIEW, label: 'Classified', order: 0, registration: {} }],
    [{ id: CLASSIFIED_VIEW, registration: {} }],
  )
  const closed = vi.fn()
  const mounts = vi.fn()
  function Native() {
    const [open, setOpen] = useState(false)
    const anchorRef = useRef<HTMLButtonElement>(null)
    const close = (): void => {
      closed()
      setOpen(false)
    }
    const anchor = (
      <button
        ref={anchorRef}
        type="button"
        onClick={() => {
          setOpen(true)
        }}
      >
        Open native surface
      </button>
    )
    return (
      <div>
        {anchor}
        {kind === 'modal' ? (
          <Modal open={open} onClose={close} title="Native directory picker" closeLabel="Close directory picker">
            <button type="button">Directory</button>
          </Modal>
        ) : (
          <Menu
            open={open}
            anchor={null}
            portal
            items={[{ id: 'option', label: 'Native option' }]}
            onClose={close}
            {...(kind === 'context'
              ? { contextual: true, autoFocus: true, returnFocus: () => anchorRef.current }
              : { anchorRef })}
          />
        )}
      </div>
    )
  }
  const renderSlot = ((key: string) =>
    key === 'sidebar.workspaces' ? <Native /> : null) as BrowserViewsFrameProps['renderSlot']
  const t = ((key: keyof typeof en) => en[key]) as BrowserViewsFrameProps['t']
  const scrollHandoff = createScrollHandoff()
  function Harness() {
    mounts()
    const views = useSyncExternalStore(model.subscribe, model.getSnapshot)
    return (
      <BrowserViewsFrame
        wide
        collapsed={false}
        expandSidebar={() => {}}
        views={views}
        selectView={model.select}
        faultView={model.faultView}
        faultTab={model.faultTab}
        scrollHandoff={scrollHandoff}
        renderSlot={renderSlot}
        t={t}
      />
    )
  }
  render(<Harness />)
  fireEvent.click(screen.getByRole('button', { name: 'Open native surface' }))
  return { model, closed }
}

describe('real rc.5 primitives safety with native outlet doubles', () => {
  it.each(['picker', 'context'] as const)(
    'normal outside pointer closes the %s portal before switching',
    async (kind) => {
      const f = fixture(kind)
      expect(screen.getByRole('menuitem', { name: 'Native option' })).toBeTruthy()
      const tab = screen.getByRole('tab', { name: 'Classified' })
      fireEvent.pointerDown(tab)
      expect(f.closed).toHaveBeenCalledOnce()
      fireEvent.click(tab)
      await waitFor(() => {
        expect(f.model.getSnapshot().active).toBe(CLASSIFIED_VIEW)
      })
      expect(screen.queryByRole('menuitem', { name: 'Native option' })).toBeNull()
    },
  )
  it.each(['picker', 'context'] as const)(
    'keyboard/virtual activation closes the %s portal through primitive hidden-anchor guard',
    async (kind) => {
      const f = fixture(kind)
      const tab = screen.getByRole('tab', { name: 'Classified' })
      act(() => {
        tab.focus()
      })
      // No pointerdown and detail=0: do not fabricate an outside interaction.
      fireEvent.click(tab, { detail: 0 })
      await waitFor(() => {
        expect(f.model.getSnapshot().active).toBe(CLASSIFIED_VIEW)
        expect(f.closed).toHaveBeenCalledOnce()
        expect(screen.queryByRole('menuitem', { name: 'Native option' })).toBeNull()
      })
    },
  )
  it('standard Shift+Tab closes an autofocus context menu before keyboard navigation resumes', () => {
    const f = fixture('context')
    const item = screen.getByRole('menuitem', { name: 'Native option' })
    act(() => {
      item.focus()
    })
    fireEvent.keyDown(item, { key: 'Tab', shiftKey: true })
    expect(f.closed).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open native surface' }))
    expect(f.model.getSnapshot().active).toBe(NATIVE_VIEW)
  })
  it('public modal capability refuses hidden-pane switching while directory picker owns focus', async () => {
    const f = fixture('modal')
    fireEvent.click(screen.getByRole('tab', { name: 'Classified' }))
    expect(screen.getByRole('status').textContent).toBe(en['views.interaction'])
    expect(f.model.getSnapshot().active).toBe(NATIVE_VIEW)
    expect(screen.getByRole('dialog', { name: 'Native directory picker' })).toBeTruthy()
  })
})
