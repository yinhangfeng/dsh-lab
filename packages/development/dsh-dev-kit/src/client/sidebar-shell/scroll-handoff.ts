// Adapted from @deepseek-ai/dsh-client-ui-sidebar@0.2.2-rc.5.
// Copyright (c) 2026 DeepSeek. MIT; see THIRD-PARTY-NOTICES.md.
import type { RefCallback } from 'react'
import type { SectionScroller, UseSectionScroller } from './contract/slots.ts'

export interface ScrollHandoff {
  readonly bindViewportRef: RefCallback<HTMLElement>
  readonly useSectionScroller: UseSectionScroller
}
const GESTURE_GAP_MS = 100
function verticalWheelPixels(event: WheelEvent, page: number): number | undefined {
  if (event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return undefined
  if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) return event.deltaY * 16
  if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) return event.deltaY * page
  return event.deltaY
}
function scrollClamped(element: HTMLElement, delta: number): number {
  const before = element.scrollTop
  element.scrollTop = before + delta
  return element.scrollTop - before
}
function atEnd(viewport: HTMLElement): boolean {
  return viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 1
}
/** One handoff with a single binder; the adapter broker is its sole caller. */
export function createScrollHandoff(): ScrollHandoff {
  let scroller: HTMLElement | null = null
  let releaseViewport: (() => void) | undefined
  let lastSplit = Number.NEGATIVE_INFINITY
  const handle = (viewport: HTMLElement, event: WheelEvent): void => {
    if (scroller === null || event.defaultPrevented) return
    const delta = verticalWheelPixels(event, viewport.clientHeight)
    if (delta === undefined || delta === 0) return
    const continuing = event.cancelable && event.timeStamp - lastSplit < GESTURE_GAP_MS
    if (!continuing) {
      const native = atEnd(viewport) && scroller.contains(event.target as Node | null)
      if (native && (delta > 0 || scroller.scrollTop + delta >= 0)) return
      if (!event.cancelable) {
        if (native) scrollClamped(viewport, delta + scroller.scrollTop)
        return
      }
    }
    event.preventDefault()
    lastSplit = event.timeStamp
    if (delta > 0) {
      const rest = delta - scrollClamped(viewport, delta)
      if (rest > 0) scrollClamped(scroller, rest)
      return
    }
    const rest = delta - scrollClamped(scroller, delta)
    if (rest < 0) scrollClamped(viewport, rest)
  }
  const sectionScroller: SectionScroller = {
    bindScrollerRef: (element) => {
      scroller = element
    },
  }
  return {
    bindViewportRef: (element) => {
      releaseViewport?.()
      releaseViewport = undefined
      if (element === null) return
      const onWheel = (event: WheelEvent): void => {
        handle(element, event)
      }
      element.addEventListener('wheel', onWheel, { passive: false })
      releaseViewport = () => {
        element.removeEventListener('wheel', onWheel)
      }
    },
    useSectionScroller: () => sectionScroller,
  }
}
