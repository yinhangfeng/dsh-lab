// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserViewsFrame, type BrowserViewsFrameProps } from '../../src/client/sidebar-shell/BrowserViewsFrame.tsx'
import { createBrowserViewsModel, CLASSIFIED_VIEW, NATIVE_VIEW } from '../../src/client/sidebar-shell/view-model.ts'
import { ATTENTION_VIEW_ID } from '../../src/client/classified-view.tsx'
import { createScrollHandoff } from '../../src/client/sidebar-shell/scroll-handoff.ts'
import {
  reclassifyRequest,
  requestReclassify,
  clearReclassify,
} from '../../src/client/organization/reclassify-request.ts'
import { en } from '../../src/client/sidebar-shell/locales.ts'
import type { SidebarSectionHookContext } from '../../src/client/sidebar-shell/contract/views.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  isBehindModal: () => false,
}))
afterEach(() => {
  cleanup()
  localStorage.clear()
  const pending = reclassifyRequest()
  if (pending) clearReclassify(pending.serial)
  vi.restoreAllMocks()
})
function fixture() {
  const model = createBrowserViewsModel()
  const tabs = [
    { id: ATTENTION_VIEW_ID, label: 'Needs attention', order: 50, registration: {} },
    { id: CLASSIFIED_VIEW, label: 'Classified', order: 100, registration: {} },
  ]
  const bodies = tabs.map(({ id }) => ({ id, registration: {} }))
  let nativeExpand = () => {}
  const failures = new Set<string>()
  const mounted = vi.fn(),
    unmounted = vi.fn(),
    expand = vi.fn(),
    bound = vi.fn(),
    owners = vi.fn()
  const binders: Record<string, (element: HTMLElement | null) => void> = {}
  function Native({ binder }: { binder: (element: HTMLElement | null) => void }) {
    React.useEffect(() => {
      mounted()
      return unmounted
    }, [])
    return (
      <section ref={binder} data-testid="native-browser">
        <input aria-label="Original search" />
      </section>
    )
  }
  function Owned({
    id,
    active,
    wide,
    binder,
  }: {
    id: string
    active: boolean
    wide: boolean
    binder: (element: HTMLElement | null) => void
  }) {
    if (failures.has(id)) throw new Error(`owned failure: ${id}`)
    if (!wide) return null
    return <section ref={binder} data-testid={id} data-active={String(active)} />
  }
  const renderSlot = ((
    slot: string,
    owner: { wide: boolean; active: boolean; expandSidebar: () => void },
    options: { entryKey?: string; hookContext: SidebarSectionHookContext },
  ) => {
    if (slot === 'sidebar.workspaces') {
      nativeExpand = owner.expandSidebar
      const binder = options.hookContext.useSectionScroller().bindScrollerRef
      binders[NATIVE_VIEW] = binder
      return <Native binder={binder} />
    }
    if (slot === 'sidebar.workspaces.view') {
      const id = options.entryKey!
      owners(id, owner)
      const binder = options.hookContext.useSectionScroller().bindScrollerRef
      binders[id] = binder
      return <Owned {...owner} id={id} binder={binder} />
    }
    return null
  }) as BrowserViewsFrameProps['renderSlot']
  const nativeHandoff = createScrollHandoff()
  const handoff = {
    ...nativeHandoff,
    useSectionScroller: () => ({
      bindScrollerRef: (element: HTMLElement | null) => {
        bound(element)
        nativeHandoff.useSectionScroller().bindScrollerRef(element)
      },
    }),
  }
  function Harness({ wide = true }: { wide?: boolean }) {
    const views = React.useSyncExternalStore(model.subscribe, model.getSnapshot)
    return (
      <BrowserViewsFrame
        wide={wide}
        collapsed={!wide}
        expandSidebar={expand}
        views={views}
        selectView={model.select}
        faultView={model.faultView}
        faultTab={model.faultTab}
        scrollHandoff={handoff}
        renderSlot={renderSlot}
        t={((key: keyof typeof en) => en[key]) as BrowserViewsFrameProps['t']}
      />
    )
  }
  return {
    model,
    tabs,
    bodies,
    Harness,
    mounted,
    unmounted,
    expand,
    bound,
    owners,
    binders,
    nativeExpand: () => nativeExpand(),
    show: () => model.sync(tabs, bodies),
    fail: (id: string) => failures.add(id),
  }
}
function nativePane() {
  return screen.getByTestId('native-browser').closest('[data-native-sidebar-pane]')!
}

describe('native Sessions plus independent attention and classified tabs', () => {
  it('keeps the official DOM and outlet stable across three tabs, disable and re-enable', () => {
    const h = fixture(),
      view = render(<h.Harness />)
    const original = screen.getByLabelText('Original search'),
      pane = nativePane()
    act(h.show)
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Sessions',
      'Needs attention',
      'Classified',
    ])
    expect(nativePane()).toBe(pane)
    expect(pane.hasAttribute('hidden')).toBe(false)
    expect(original.closest('[inert]')).toBeNull()
    expect(pane.querySelectorAll('section')).toHaveLength(1)
    for (const id of [ATTENTION_VIEW_ID, CLASSIFIED_VIEW, NATIVE_VIEW]) {
      act(() => h.model.select(id))
      expect(screen.getByLabelText('Original search')).toBe(original)
      expect(nativePane()).toBe(pane)
      expect(pane.hasAttribute('hidden')).toBe(id !== NATIVE_VIEW)
      expect(pane.hasAttribute('inert')).toBe(id !== NATIVE_VIEW)
    }
    act(() => h.model.sync([], []))
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.queryByTestId(ATTENTION_VIEW_ID)).toBeNull()
    expect(screen.getByLabelText('Original search')).toBe(original)
    act(h.show)
    expect(screen.getByLabelText('Original search')).toBe(original)
    expect(h.mounted).toHaveBeenCalledOnce()
    expect(h.unmounted).not.toHaveBeenCalled()
    expect(h.owners.mock.calls.every(([, owner]) => !('presentation' in owner) && !('searchRequest' in owner))).toBe(
      true,
    )
    view.unmount()
    expect(h.unmounted).toHaveBeenCalledOnce()
  })

  it('arbitrates three independent scrollers without inactive cleanup clearing the visible binding', () => {
    const h = fixture()
    render(<h.Harness />)
    act(h.show)
    expect(h.bound).toHaveBeenLastCalledWith(screen.getByTestId('native-browser'))
    expect(new Set(Object.values(h.binders)).size).toBe(3)
    act(() => h.model.select(ATTENTION_VIEW_ID))
    expect(screen.getByTestId(ATTENTION_VIEW_ID).dataset.active).toBe('true')
    expect(screen.getByTestId(CLASSIFIED_VIEW).dataset.active).toBe('false')
    const attention = screen.getByTestId(ATTENTION_VIEW_ID)
    expect(h.bound).toHaveBeenLastCalledWith(attention)
    act(() => h.binders[CLASSIFIED_VIEW]!(null))
    act(() => h.binders[NATIVE_VIEW]!(null))
    expect(h.bound).toHaveBeenLastCalledWith(attention)
    act(() => h.model.select(CLASSIFIED_VIEW))
    expect(screen.getByTestId(ATTENTION_VIEW_ID).dataset.active).toBe('false')
    expect(screen.getByTestId(CLASSIFIED_VIEW).dataset.active).toBe('true')
  })

  it('preserves native expand/search ownership rather than forwarding focus to attention', () => {
    const h = fixture()
    render(<h.Harness />)
    act(h.show)
    act(() => h.model.select(ATTENTION_VIEW_ID))
    act(h.nativeExpand)
    expect(h.model.getSnapshot().active).toBe(NATIVE_VIEW)
    expect(h.bound).toHaveBeenLastCalledWith(screen.getByTestId('native-browser'))
    expect(screen.getByLabelText('Original search').closest('[inert]')).toBeNull()
    act(() => h.model.select(CLASSIFIED_VIEW))
    act(h.nativeExpand)
    expect(h.model.getSnapshot().active).toBe(NATIVE_VIEW)
    expect(h.expand).toHaveBeenCalledTimes(2)
  })

  it('routes explicit reclassification from either owned tab without consuming the request', () => {
    const h = fixture()
    render(<h.Harness />)
    act(h.show)
    act(() => h.model.select(ATTENTION_VIEW_ID))
    act(() => requestReclassify('session'))
    expect(h.model.getSnapshot().active).toBe(CLASSIFIED_VIEW)
    expect(reclassifyRequest()?.sessionId).toBe('session')
    // The owning section retires the request. Until it does, an unanswered request must
    // not drag the reader back to Classified every time they select Sessions.
    act(() => h.model.select(NATIVE_VIEW))
    expect(h.model.getSnapshot().active).toBe(NATIVE_VIEW)
    act(() => h.model.select(ATTENTION_VIEW_ID))
    expect(h.model.getSnapshot().active).toBe(ATTENTION_VIEW_ID)
  })

  it.each([ATTENTION_VIEW_ID, CLASSIFIED_VIEW])(
    'isolates body and icon faults for %s and falls back to native',
    (id) => {
      const h = fixture()
      render(<h.Harness />)
      const original = screen.getByLabelText('Original search')
      act(h.show)
      act(() => h.model.select(id))
      act(() => h.model.faultView(id))
      expect(h.model.getSnapshot().active).toBe(NATIVE_VIEW)
      expect(screen.queryByTestId(id)).toBeNull()
      const sibling = id === ATTENTION_VIEW_ID ? CLASSIFIED_VIEW : ATTENTION_VIEW_ID
      expect(screen.getByTestId(sibling)).toBeTruthy()
      expect(screen.getByLabelText('Original search')).toBe(original)
      act(() =>
        h.model.sync(
          h.tabs,
          h.bodies.map((body) => (body.id === id ? { ...body, registration: {} } : body)),
        ),
      )
      expect(screen.getByTestId(id)).toBeTruthy()
      act(() => h.model.select(id))
      act(() => h.model.faultTab(id))
      expect(h.model.getSnapshot().active).toBe(NATIVE_VIEW)
      expect(screen.queryByTestId(id)).toBeNull()
      expect(screen.getByTestId(sibling)).toBeTruthy()
      expect(h.mounted).toHaveBeenCalledOnce()
    },
  )

  it('contains a real attention body assembly failure without removing classified or native content', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const h = fixture()
    render(<h.Harness />)
    const original = screen.getByLabelText('Original search')
    h.fail(ATTENTION_VIEW_ID)
    act(h.show)
    expect(h.model.getSnapshot().tabs.find((tab) => tab.id === ATTENTION_VIEW_ID)?.available).toBe(false)
    expect(screen.getByTestId(CLASSIFIED_VIEW)).toBeTruthy()
    expect(screen.getByLabelText('Original search')).toBe(original)
    expect(nativePane().hasAttribute('hidden')).toBe(false)
  })

  it('retains the native rail and restores two independent bodies when expanded again', () => {
    const h = fixture(),
      view = render(<h.Harness />)
    act(h.show)
    const original = screen.getByLabelText('Original search')
    act(() => h.model.select(ATTENTION_VIEW_ID))
    view.rerender(<h.Harness wide={false} />)
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.queryByTestId(ATTENTION_VIEW_ID)).toBeNull()
    expect(screen.queryByTestId(CLASSIFIED_VIEW)).toBeNull()
    expect(original.closest('[inert]')).toBeNull()
    act(h.nativeExpand)
    expect(h.expand).toHaveBeenCalledOnce()
    view.rerender(<h.Harness />)
    expect(screen.getByTestId(ATTENTION_VIEW_ID).dataset.active).toBe('false')
    expect(screen.getByTestId(CLASSIFIED_VIEW).dataset.active).toBe('false')
    expect(screen.getByLabelText('Original search')).toBe(original)
    expect(h.mounted).toHaveBeenCalledOnce()
  })
})
