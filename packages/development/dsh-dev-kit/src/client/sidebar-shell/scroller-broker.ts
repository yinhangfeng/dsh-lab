import type { SidebarSectionHookContext, SectionScroller, UseSectionScroller } from './contract/views.ts'

export interface ScrollerBroker {
  readonly contextFor: (id: string) => SidebarSectionHookContext
  readonly activate: (id: string) => void
  readonly dispose: () => void
}
/** Stable per-pane refs. A hidden pane's ref cleanup cannot steal the active hand-off. */
export function createScrollerBroker(
  bindActive: SectionScroller['bindScrollerRef'],
  initial = 'native',
): ScrollerBroker {
  let active = initial
  let disposed = false
  const panes = new Map<string, { element: HTMLElement | null; context: SidebarSectionHookContext }>()
  const contextFor = (id: string): SidebarSectionHookContext => {
    const existing = panes.get(id)
    if (existing) return existing.context
    const section: SectionScroller = {
      bindScrollerRef: (element) => {
        if (disposed) return
        const pane = panes.get(id)!
        pane.element = element
        if (active === id) bindActive(element)
      },
    }
    const useSectionScroller: UseSectionScroller = () => section
    const context = { useSectionScroller }
    panes.set(id, { element: null, context })
    return context
  }
  return {
    contextFor,
    activate: (id) => {
      if (disposed || id === active) return
      active = id
      bindActive(panes.get(id)?.element ?? null)
    },
    dispose: () => {
      disposed = true
      bindActive(null)
      panes.clear()
    },
  }
}
