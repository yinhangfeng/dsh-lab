// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useEffect, useSyncExternalStore } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { BrowserViewsFrameProps } from '../../src/client/sidebar-shell/BrowserViewsFrame.tsx'
import type { SidebarSectionHookContext } from '../../src/client/sidebar-shell/contract/views.ts'
import { BrowserViewsFrame } from '../../src/client/sidebar-shell/BrowserViewsFrame.tsx'
import {
  ACTIVE_VIEW_STORAGE_KEY,
  createBrowserViewsModel,
  CLASSIFIED_VIEW,
  NATIVE_VIEW,
} from '../../src/client/sidebar-shell/view-model.ts'
import { createScrollHandoff } from '../../src/client/sidebar-shell/scroll-handoff.ts'
import { en } from '../../src/client/sidebar-shell/locales.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({ isBehindModal: () => false }))
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  globalThis.localStorage?.clear()
})

function fixture() {
  const model = createBrowserViewsModel()
  const metadata = { id: CLASSIFIED_VIEW, label: 'Classified', order: 0, registration: {} }
  const existingBody = { id: CLASSIFIED_VIEW, registration: {} }
  const binders: {
    native?: (element: HTMLElement | null) => void
    classified?: (element: HTMLElement | null) => void
  } = {}
  const mounted = vi.fn()
  const unmounted = vi.fn()
  const expand = vi.fn()
  let nativeExpand: (() => void) | undefined
  let nativeWide: boolean | undefined
  let crash = false
  let effectSearch = false
  let iconCrash = false
  let rapidIconRecovery = false
  let cancelDrag = false
  let hideSource = false
  function Native() {
    useEffect(() => {
      mounted()
      return unmounted
    }, [])
    useEffect(() => {
      if (effectSearch) nativeExpand?.()
    }, [effectSearch])
    if (hideSource) return null
    return (
      <input
        aria-label="Native search"
        defaultValue="kept query"
        onDragStart={(event) => {
          if (cancelDrag) event.preventDefault()
        }}
        ref={(element) => {
          binders.native?.(element)
        }}
      />
    )
  }
  function Classified() {
    if (crash) throw new Error('classification assembly failed')
    return (
      <div
        ref={(element) => {
          binders.classified?.(element)
        }}
      >
        Empty classified view
      </div>
    )
  }
  const renderSlot = ((
    key: string,
    owner: { wide: boolean; expandSidebar: () => void },
    options: { hookContext: SidebarSectionHookContext },
  ) => {
    if (key === 'sidebar.workspaces') {
      nativeExpand = owner.expandSidebar
      nativeWide = owner.wide
      binders.native = options.hookContext.useSectionScroller().bindScrollerRef
      return <Native />
    }
    if (key === 'sidebar.workspaces.view') {
      binders.classified = options.hookContext.useSectionScroller().bindScrollerRef
      return <Classified />
    }
    if (key === 'sidebar.workspaces.view.tab' && iconCrash) throw new Error('tab icon assembly failed')
    return null
  }) as BrowserViewsFrameProps['renderSlot']
  const t: BrowserViewsFrameProps['t'] = ((key: keyof typeof en) => en[key]) as BrowserViewsFrameProps['t']
  const handoff = createScrollHandoff()
  function Harness({ wide = true }: { wide?: boolean }) {
    const views = useSyncExternalStore(model.subscribe, model.getSnapshot)
    return (
      <BrowserViewsFrame
        wide={wide}
        collapsed={!wide}
        expandSidebar={expand}
        views={views}
        selectView={model.select}
        faultView={model.faultView}
        faultTab={(id) => {
          model.faultTab(id)
          if (rapidIconRecovery) {
            iconCrash = false
            model.sync([{ ...metadata, registration: {} }], [existingBody])
          }
        }}
        scrollHandoff={handoff}
        renderSlot={renderSlot}
        t={t}
      />
    )
  }
  return {
    model,
    metadata,
    mounted,
    unmounted,
    expand,
    Harness,
    show: () => {
      model.sync([metadata], [existingBody])
    },
    nativeExpand: () => {
      nativeExpand!()
    },
    nativeWide: () => nativeWide,
    crashIcon: () => {
      iconCrash = true
      model.sync([{ ...metadata, label: 'Broken icon' }], [existingBody])
    },
    rapidIconRecovery: () => {
      rapidIconRecovery = true
    },
    recoverIcon: () => {
      iconCrash = false
      model.sync([{ ...metadata, registration: {} }], [existingBody])
    },
    cancelDrag: () => {
      cancelDrag = true
    },
    removeSource: () => {
      hideSource = true
      model.sync([{ ...metadata, order: 1 }], [existingBody])
    },
    crash: () => {
      crash = true
    },
    effectSearch: () => {
      effectSearch = true
      model.select(CLASSIFIED_VIEW)
    },
  }
}

// These tests throw on purpose to prove the shell contains a faulty extension view.
// React reports an uncaught render error as a window `error` event, which jsdom would
// print as `Error: ...`; the CI check treats that line as a failed run. Cancelling the
// event's default keeps the diagnostic out of the log without weakening the assertion.
beforeAll(() => {
  window.addEventListener('error', (event) => event.preventDefault())
})

describe('remembered view selection', () => {
  it('restores the remembered view once its tab registers and stores every later choice', () => {
    globalThis.localStorage.setItem(ACTIVE_VIEW_STORAGE_KEY, CLASSIFIED_VIEW)
    const f = fixture()
    render(<f.Harness />)
    // Nothing is registered yet: the native pane stays visible without losing the memory.
    expect(f.model.getSnapshot().active).toBe(NATIVE_VIEW)
    act(() => {
      f.show()
    })
    expect(f.model.getSnapshot().active).toBe(CLASSIFIED_VIEW)
    act(() => {
      f.model.select(NATIVE_VIEW)
    })
    expect(globalThis.localStorage.getItem(ACTIVE_VIEW_STORAGE_KEY)).toBe(NATIVE_VIEW)
    act(() => {
      f.model.select(CLASSIFIED_VIEW)
    })
    expect(globalThis.localStorage.getItem(ACTIVE_VIEW_STORAGE_KEY)).toBe(CLASSIFIED_VIEW)
  })
  it('keeps an unknown remembered id until it registers and forgets a view that disappeared', () => {
    globalThis.localStorage.setItem(ACTIVE_VIEW_STORAGE_KEY, 'dev-kit:removed')
    const f = fixture()
    render(<f.Harness />)
    act(() => {
      f.show()
    })
    expect(f.model.getSnapshot().active).toBe(NATIVE_VIEW)
    // Never registered here, so it may still be a late registration: the value
    // stays inert instead of being discarded before it could be applied.
    expect(globalThis.localStorage.getItem(ACTIVE_VIEW_STORAGE_KEY)).toBe('dev-kit:removed')
    act(() => {
      f.model.select(CLASSIFIED_VIEW)
    })
    expect(globalThis.localStorage.getItem(ACTIVE_VIEW_STORAGE_KEY)).toBe(CLASSIFIED_VIEW)
    // The view had registered and is now gone: forget it so a reload stays native.
    act(() => {
      f.model.sync([], [])
    })
    expect(f.model.getSnapshot().active).toBe(NATIVE_VIEW)
    expect(globalThis.localStorage.getItem(ACTIVE_VIEW_STORAGE_KEY)).toBe(NATIVE_VIEW)
  })
  it('ignores unreadable or unavailable storage instead of failing to switch views', () => {
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    const f = fixture()
    render(<f.Harness />)
    act(() => {
      f.show()
      f.model.select(CLASSIFIED_VIEW)
    })
    expect(f.model.getSnapshot().active).toBe(CLASSIFIED_VIEW)
    read.mockRestore()
    write.mockRestore()
  })
})

describe('stable BrowserViewsFrame (outlet doubles, not official Browser UI evidence)', () => {
  it('never remounts native during tab registration, switching, Locale metadata, unloading and body HMR', () => {
    const f = fixture()
    render(<f.Harness />)
    const search = screen.getByLabelText('Native search') as HTMLInputElement
    search.value = 'persistent query'
    search.scrollTop = 89
    expect(f.mounted).toHaveBeenCalledOnce()
    act(() => {
      f.show()
      f.model.select(CLASSIFIED_VIEW)
    })
    expect(search.closest('[data-native-sidebar-pane]')?.hasAttribute('hidden')).toBe(true)
    expect(search.closest('[data-native-sidebar-pane]')?.hasAttribute('inert')).toBe(true)
    expect(f.nativeWide()).toBe(true)
    act(() => {
      f.model.sync([{ ...f.metadata, label: '分类' }], [{ id: CLASSIFIED_VIEW, registration: {} }])
    })
    act(() => {
      f.model.select(NATIVE_VIEW)
    })
    expect(screen.getByLabelText('Native search')).toBe(search)
    expect(search.value).toBe('persistent query')
    expect(search.scrollTop).toBe(89)
    act(() => {
      f.model.select(CLASSIFIED_VIEW)
      f.model.sync([], [])
    })
    expect(f.model.getSnapshot().active).toBe(NATIVE_VIEW)
    act(() => {
      f.show()
      f.model.select(CLASSIFIED_VIEW)
      f.model.sync([f.metadata], [])
    })
    expect(f.model.getSnapshot().active).toBe(NATIVE_VIEW)
    expect(f.mounted).toHaveBeenCalledOnce()
    expect(f.unmounted).not.toHaveBeenCalled()
  })
  it('native expand selects native before asking shell to expand and commits visible/inert-free', () => {
    const f = fixture()
    render(<f.Harness />)
    act(() => {
      f.show()
      f.model.select(CLASSIFIED_VIEW)
    })
    f.expand.mockImplementation(() => {
      expect(f.model.getSnapshot().active).toBe(NATIVE_VIEW)
    })
    act(() => {
      f.nativeExpand()
    })
    const pane = screen.getByLabelText('Native search').closest('[data-native-sidebar-pane]')!
    expect(pane.hasAttribute('hidden')).toBe(false)
    expect(pane.hasAttribute('inert')).toBe(false)
    expect(f.model.getSnapshot().active).toBe(NATIVE_VIEW)
    expect(f.expand).toHaveBeenCalledOnce()
    expect(f.mounted).toHaveBeenCalledOnce()
  })
  it('accepts native search expansion from an effect without lifecycle flushSync warnings', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const f = fixture()
    render(<f.Harness />)
    act(() => {
      f.show()
    })
    f.expand.mockImplementation(() => {
      expect(f.model.getSnapshot().active).toBe(NATIVE_VIEW)
    })
    act(() => {
      f.effectSearch()
    })
    expect(f.model.getSnapshot().active).toBe(NATIVE_VIEW)
    expect(screen.getByLabelText('Native search').closest('[data-native-sidebar-pane]')?.hasAttribute('inert')).toBe(
      false,
    )
    expect(f.expand).toHaveBeenCalledOnce()
    expect(errors.mock.calls.some((args) => args.some((arg) => String(arg).includes('flushSync')))).toBe(false)
    expect(f.mounted).toHaveBeenCalledOnce()
  })
  it('isolates a body assembly throw, returns native, and does not remount native', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const f = fixture()
    render(<f.Harness />)
    const search = screen.getByLabelText('Native search')
    f.crash()
    act(() => {
      f.show()
    })
    expect(f.model.getSnapshot().active).toBe(NATIVE_VIEW)
    expect(f.model.getSnapshot().tabs[0]?.available).toBe(false)
    expect(screen.getByLabelText('Native search')).toBe(search)
    expect(f.mounted).toHaveBeenCalledOnce()
    expect(f.unmounted).not.toHaveBeenCalled()
  })
  it('isolates a tab icon assembly throw outside the renderer, falls back and preserves native through recovery', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const f = fixture()
    render(<f.Harness />)
    const search = screen.getByLabelText('Native search')
    act(() => {
      f.show()
      f.model.select(CLASSIFIED_VIEW)
    })
    act(() => {
      f.crashIcon()
    })
    expect(f.model.getSnapshot()).toEqual({ active: NATIVE_VIEW, hideNative: false, tabs: [] })
    expect(screen.getByLabelText('Native search')).toBe(search)
    expect(search.closest('[data-native-sidebar-pane]')?.hasAttribute('hidden')).toBe(false)
    act(() => {
      f.recoverIcon()
    })
    expect(f.model.getSnapshot().tabs[0]?.available).toBe(true)
    expect(screen.getByRole('tab', { name: 'Classified' })).toBeTruthy()
    expect(f.mounted).toHaveBeenCalledOnce()
    expect(f.unmounted).not.toHaveBeenCalled()
  })
  it('rapid same-id icon re-registration resets the local boundary without an intermediate unmount commit', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const f = fixture()
    render(<f.Harness />)
    const search = screen.getByLabelText('Native search')
    act(() => {
      f.show()
      f.model.select(CLASSIFIED_VIEW)
    })
    f.rapidIconRecovery()
    act(() => {
      f.crashIcon()
    })
    expect(f.model.getSnapshot().active).toBe(NATIVE_VIEW)
    expect(f.model.getSnapshot().tabs[0]?.available).toBe(true)
    expect(screen.getByRole('tab', { name: 'Classified' })).toBeTruthy()
    expect(screen.getByLabelText('Native search')).toBe(search)
    expect(f.mounted).toHaveBeenCalledOnce()
    expect(f.unmounted).not.toHaveBeenCalled()
  })
  it('a cancelled descendant dragstart does not leave a permanent capture latch', async () => {
    vi.useFakeTimers()
    const f = fixture()
    render(<f.Harness />)
    act(() => {
      f.show()
    })
    f.cancelDrag()
    await act(async () => {
      fireEvent.dragStart(screen.getByLabelText('Native search'))
    })
    fireEvent.click(screen.getByRole('tab', { name: 'Classified' }))
    act(() => {
      vi.runAllTimers()
    })
    expect(f.model.getSnapshot().active).toBe(CLASSIFIED_VIEW)
  })
  it.each(['dragend', 'drop', 'blur'])('standard window %s releases a drag ended outside the frame', (event) => {
    vi.useFakeTimers()
    const f = fixture()
    render(<f.Harness />)
    act(() => {
      f.show()
    })
    fireEvent.dragStart(screen.getByLabelText('Native search'))
    fireEvent(window, new Event(event))
    fireEvent.click(screen.getByRole('tab', { name: 'Classified' }))
    act(() => {
      vi.runAllTimers()
    })
    expect(f.model.getSnapshot().active).toBe(CLASSIFIED_VIEW)
  })
  it('a known source removed without dragend releases the latch without DOM scanning', () => {
    vi.useFakeTimers()
    const f = fixture()
    render(<f.Harness />)
    act(() => {
      f.show()
    })
    const source = screen.getByLabelText('Native search')
    fireEvent.dragStart(source)
    act(() => {
      f.removeSource()
    })
    expect(source.isConnected).toBe(false)
    fireEvent.click(screen.getByRole('tab', { name: 'Classified' }))
    act(() => {
      vi.runAllTimers()
    })
    expect(f.model.getSnapshot().active).toBe(CLASSIFIED_VIEW)
  })
  it('unmount removes standard drag listeners, fences late microtasks and clears pending switch timers', async () => {
    vi.useFakeTimers()
    const added = vi.spyOn(window, 'addEventListener')
    const removed = vi.spyOn(window, 'removeEventListener')
    const f = fixture()
    const view = render(<f.Harness />)
    act(() => {
      f.show()
    })
    fireEvent.click(screen.getByRole('tab', { name: 'Classified' }))
    fireEvent.dragStart(screen.getByLabelText('Native search'))
    view.unmount()
    await act(async () => {})
    expect(vi.getTimerCount()).toBe(0)
    expect(f.model.getSnapshot().active).toBe(NATIVE_VIEW)
    for (const type of ['dragend', 'drop', 'blur']) {
      const registration = added.mock.calls.find(([event]) => event === type)!
      expect(removed.mock.calls.some((args) => args[0] === type && args[1] === registration[1])).toBe(true)
    }
  })
  it('refuses switching during a native drag and lets outside events finish before a normal switch', () => {
    vi.useFakeTimers()
    const f = fixture()
    render(<f.Harness />)
    act(() => {
      f.show()
    })
    const search = screen.getByLabelText('Native search')
    fireEvent.dragStart(search)
    fireEvent.pointerDown(screen.getByRole('tab', { name: 'Classified' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Classified' }))
    act(() => {
      vi.runAllTimers()
    })
    expect(f.model.getSnapshot().active).toBe(NATIVE_VIEW)
    fireEvent.dragEnd(search)
    const outside = vi.fn()
    document.addEventListener('click', outside)
    fireEvent.pointerDown(screen.getByRole('tab', { name: 'Classified' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Classified' }))
    expect(outside).toHaveBeenCalledOnce()
    expect(f.model.getSnapshot().active).toBe(NATIVE_VIEW)
    act(() => {
      vi.runAllTimers()
    })
    expect(f.model.getSnapshot().active).toBe(CLASSIFIED_VIEW)
    document.removeEventListener('click', outside)
  })
  it('native search cancels a still-pending extra-tab switch before committing visibility', () => {
    vi.useFakeTimers()
    const f = fixture()
    render(<f.Harness />)
    act(() => {
      f.show()
    })
    const classified = screen.getByRole('tab', { name: 'Classified' })
    fireEvent.pointerDown(classified)
    fireEvent.click(classified)
    act(() => {
      f.nativeExpand()
      vi.runAllTimers()
    })
    expect(f.model.getSnapshot().active).toBe(NATIVE_VIEW)
    expect(f.expand).toHaveBeenCalledOnce()
  })
  it('retains the native pane when the real shell goes to rail, not by disguising inactive wide state', () => {
    const f = fixture()
    const view = render(<f.Harness />)
    act(() => {
      f.show()
      f.model.select(CLASSIFIED_VIEW)
    })
    view.rerender(<f.Harness wide={false} />)
    expect(f.nativeWide()).toBe(false)
    expect(screen.getByLabelText('Native search').closest('[data-native-sidebar-pane]')?.hasAttribute('hidden')).toBe(
      false,
    )
    expect(f.mounted).toHaveBeenCalledOnce()
  })
})

describe('native Sessions tab hidden by the settings switch', () => {
  it('leaves the tab out, opens the first view that can render and keeps the official list mounted', () => {
    const f = fixture()
    render(<f.Harness />)
    act(() => {
      f.show()
      f.model.setHideNative(true)
    })
    expect(screen.queryByRole('tab', { name: 'Sessions' })).toBeNull()
    expect(screen.getByRole('tab', { name: 'Classified' }).getAttribute('aria-selected')).toBe('true')
    // Display only: the official browser keeps its pane, hidden and out of the tablist.
    const pane = screen.getByLabelText('Native search').closest('[data-native-sidebar-pane]')
    expect(pane?.hasAttribute('hidden')).toBe(true)
    expect(pane?.hasAttribute('inert')).toBe(true)
    expect(pane?.getAttribute('role')).toBeNull()
    expect(f.mounted).toHaveBeenCalledOnce()
    expect(f.unmounted).not.toHaveBeenCalled()
  })
  it('keeps the Sessions tab when no other view can render, and drops it once one can', () => {
    const f = fixture()
    render(<f.Harness />)
    act(() => {
      // A registered tab without a live body cannot render, so the column keeps its list.
      f.model.sync([f.metadata], [])
      f.model.setHideNative(true)
    })
    expect(screen.getByRole('tab', { name: 'Sessions' })).toBeTruthy()
    expect(screen.getByLabelText('Native search').closest('[data-native-sidebar-pane]')?.hasAttribute('hidden')).toBe(
      false,
    )
    act(() => {
      f.show()
    })
    expect(screen.queryByRole('tab', { name: 'Sessions' })).toBeNull()
    act(() => {
      f.model.setHideNative(false)
    })
    expect(screen.getByRole('tab', { name: 'Sessions' })).toBeTruthy()
  })
})
