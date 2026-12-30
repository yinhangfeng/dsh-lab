// @vitest-environment jsdom
/**
 * The surface drag engine, exercised where its decisions are observable: the axis lock
 * that stops a down-then-right press from opening anything, the progress and settle
 * rules, and the DOM effects a drag has on a fake surface.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { blocksGesture } from '../../src/client/mobile-gesture.ts'
import {
  DRAG_ATTRIBUTE,
  dragAxis,
  dragCompletes,
  dragOffset,
  dragProgress,
  installSurfaceDrag,
  type SurfaceDragSpec,
} from '../../src/client/mobile-surface-drag.ts'

/** Engines this file installed; every one of them listens on the shared document. */
const engines: Array<() => void> = []
afterEach(() => {
  // An engine left installed keeps handling the next test's touches and its handover
  // removes the shared drag attribute, which reads as "the new drag never started".
  for (const dispose of engines.splice(0)) dispose()
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute(DRAG_ATTRIBUTE)
  document.body.innerHTML = ''
})

function stubMedia(narrow: boolean, still = false): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(max-width: 767px)' ? narrow : query === '(prefers-reduced-motion: reduce)' ? still : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }))
}

function touch(type: string, x: number, y: number, remaining = 0): TouchEvent {
  const point = { clientX: x, clientY: y, identifier: 1, target: document.body } as unknown as Touch
  const event = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent
  Object.defineProperty(event, 'changedTouches', { value: [point] })
  Object.defineProperty(event, 'touches', { value: remaining > 0 ? [point] : [] })
  return event
}

/** A surface whose element reports a fixed width. */
function surface(open = false, width = 300) {
  const element = document.createElement('div')
  element.getBoundingClientRect = () => ({
    width,
    height: 800,
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: width,
    bottom: 800,
    toJSON: () => ({}),
  })
  document.body.append(element)
  const spec: SurfaceDragSpec = {
    elements: () => [element],
    element: () => element,
    open: () => state.open,
    toggle: vi.fn(() => {
      state.open = !state.open
    }),
    settled: (closing) => state.open === !closing,
    closedOffset: (value) => -value,
  }
  const state = { open }
  return { spec, state }
}

/** The frame in drawer mode: the state the drags are written for. */
function frame(): void {
  const element = document.createElement('div')
  element.setAttribute('data-sidebar-drawer', '')
  document.body.append(element)
}

function install(
  overrides: {
    sessions?: SurfaceDragSpec
    sideCard?: SurfaceDragSpec
    other?: (surface: 'sessions' | 'side-card') => boolean
  } = {},
) {
  frame()
  const sessions = overrides.sessions ?? surface().spec
  const sideCard = overrides.sideCard ?? surface().spec
  const onCommit = vi.fn()
  const dispose = installSurfaceDrag({
    sessions,
    sideCard,
    otherSurfaceOpen: overrides.other ?? (() => false),
    onCommit,
  })
  engines.push(dispose)
  return { sessions, sideCard, onCommit, dispose }
}

const frames = async (count = 3): Promise<void> => {
  for (let index = 0; index < count; index++) await new Promise((resolve) => setTimeout(resolve, 20))
}

describe('surface drag decisions', () => {
  it('locks the axis once, so a vertical press can never become a horizontal drag', () => {
    expect(dragAxis(3, 2)).toBeUndefined()
    expect(dragAxis(40, 4)).toBe('x')
    // A sideways swipe that drifts down still belongs to the surface.
    expect(dragAxis(40, 20)).toBe('x')
    // Mixed and short of every threshold: still undecided, not abandoned.
    expect(dragAxis(6, 6)).toBeUndefined()
    expect(dragAxis(10, 12)).toBeUndefined()
    // Past the decide distance the dominant axis wins, so a diagonal press never leaves
    // the gesture dead: down-dominant scrolls the page...
    expect(dragAxis(12, 16)).toBe('y')
    expect(dragAxis(11, 13)).toBe('y')
    // ...and an even split belongs to the sideways surface.
    expect(dragAxis(12, 12)).toBe('x')
    expect(dragAxis(4, 40)).toBe('y')
    // The rule the finished-gesture heuristic got wrong: down first, right later.
    expect(dragAxis(6, 60)).toBe('y')
  })

  it('follows the finger from whichever end the drag started at', () => {
    // The drawer leaves to the left: opening drags right from -width, closing drags left.
    expect(dragOffset(150, -300, false)).toBe(-150)
    expect(dragOffset(-150, -300, true)).toBe(-150)
    // The card leaves to the right: opening drags left from +width.
    expect(dragOffset(-150, 300, false)).toBe(150)
    expect(dragOffset(150, 300, true)).toBe(150)
    // Neither surface can be dragged past its ends.
    expect(dragOffset(900, -300, false)).toBe(0)
    expect(dragOffset(-900, -300, true)).toBe(-300)
    expect(dragProgress(-150, -300)).toBe(0.5)
    expect(dragProgress(150, 300)).toBe(0.5)
    expect(dragProgress(0, -300)).toBe(1)
  })

  it('settles past half the travel, or on a flick, and reverts otherwise', () => {
    expect(dragCompletes(0.8, 800, 300, false)).toBe(true)
    expect(dragCompletes(0.3, 800, 300, false)).toBe(false)
    expect(dragCompletes(0.3, 60, 300, false)).toBe(true)
    expect(dragCompletes(0.2, 800, 300, true)).toBe(true)
    // A short nudge is never a flick, however fast it arrives.
    expect(dragCompletes(0.9, 1, 390, true)).toBe(false)
    // A fast travel settles the way it was going, past the half-way rule or not.
    expect(dragCompletes(0.7, 60, 300, true)).toBe(true)
  })
})

describe('surface drag installer', () => {
  it('follows the finger opening a drawer and settles it open on a long release', async () => {
    stubMedia(true)
    const sessions = surface(false, 300)
    const { onCommit, dispose } = install({ sessions: sessions.spec })
    document.body.dispatchEvent(touch('touchstart', 100, 400, 1))
    document.body.dispatchEvent(touch('touchmove', 160, 402, 1))
    expect(document.documentElement.getAttribute(DRAG_ATTRIBUTE)).toBe('sessions')
    // The offset is written on the surface itself, never on the root: a root custom
    // property would inherit to every element and cost a document-wide recalc per frame.
    const moved = sessions.spec.elements()[0]!
    expect(moved.style.transform).toBe('translateX(-240px)')
    expect(moved.style.transition).toBe('none')
    // Past half the travel, so the release does not depend on how fast the test ran.
    document.body.dispatchEvent(touch('touchmove', 260, 402, 1))
    // Later offsets coalesce into one frame, so read them after it.
    await frames()
    expect(moved.style.transform).toBe('translateX(-140px)')
    window.dispatchEvent(touch('touchend', 260, 402))
    await frames()
    expect(onCommit).toHaveBeenCalledWith('sessions', false)
    expect(sessions.state.open).toBe(true)
    expect(document.documentElement.hasAttribute(DRAG_ATTRIBUTE)).toBe(false)
    dispose()
  })

  it('never claims a press that started vertically, even if it turns right afterwards', async () => {
    stubMedia(true)
    const sessions = surface(false, 300)
    const { dispose } = install({ sessions: sessions.spec })
    document.body.dispatchEvent(touch('touchstart', 100, 400, 1))
    document.body.dispatchEvent(touch('touchmove', 104, 460, 1))
    document.body.dispatchEvent(touch('touchmove', 300, 470, 1))
    await frames()
    expect(document.documentElement.hasAttribute(DRAG_ATTRIBUTE)).toBe(false)
    expect(sessions.state.open).toBe(false)
    dispose()
  })

  it('closes an open card on a rightward drag and reverts a short one', async () => {
    stubMedia(true)
    const sideCard = surface(true, 390)
    const { dispose } = install({ sideCard: sideCard.spec, other: () => false })
    document.body.dispatchEvent(touch('touchstart', 100, 400, 1))
    document.body.dispatchEvent(touch('touchmove', 120, 400, 1))
    window.dispatchEvent(touch('touchend', 120, 400))
    await frames()
    expect(sideCard.state.open).toBe(true)
    expect(document.documentElement.hasAttribute(DRAG_ATTRIBUTE)).toBe(false)
    dispose()
  })

  it('consumes a claimed horizontal sequence so the browser cannot navigate back', () => {
    stubMedia(true)
    const sessions = surface(false, 300)
    const { dispose } = install({ sessions: sessions.spec })
    document.body.dispatchEvent(touch('touchstart', 100, 400, 1))
    const vertical = touch('touchmove', 102, 440, 1)
    document.body.dispatchEvent(vertical)
    expect(vertical.defaultPrevented).toBe(false)
    window.dispatchEvent(touch('touchend', 102, 440))
    document.body.dispatchEvent(touch('touchstart', 100, 400, 1))
    const claimed = touch('touchmove', 160, 402, 1)
    document.body.dispatchEvent(claimed)
    expect(claimed.defaultPrevented).toBe(true)
    dispose()
  })

  it('refuses a press on a control, on a wide page, and while the other surface is open', async () => {
    stubMedia(true)
    const input = document.createElement('input')
    document.body.append(input)
    const sessions = surface(false, 300)
    const { dispose } = install({ sessions: sessions.spec, other: (surfaceName) => surfaceName === 'side-card' })
    input.dispatchEvent(touch('touchstart', 100, 400, 1))
    input.dispatchEvent(touch('touchmove', 200, 400, 1))
    await frames()
    expect(document.documentElement.hasAttribute(DRAG_ATTRIBUTE)).toBe(false)
    dispose()

    stubMedia(false)
    const wide = surface(false, 300)
    const second = install({ sessions: wide.spec })
    document.body.dispatchEvent(touch('touchstart', 100, 400, 1))
    document.body.dispatchEvent(touch('touchmove', 200, 400, 1))
    expect(wide.state.open).toBe(false)
    second.dispose()
  })

  it('does not follow under reduced motion but still settles on release', async () => {
    stubMedia(true, true)
    const sessions = surface(false, 300)
    const { dispose } = install({ sessions: sessions.spec })
    document.body.dispatchEvent(touch('touchstart', 100, 400, 1))
    document.body.dispatchEvent(touch('touchmove', 260, 400, 1))
    expect(document.documentElement.hasAttribute(DRAG_ATTRIBUTE)).toBe(false)
    window.dispatchEvent(touch('touchend', 260, 400))
    await frames()
    expect(sessions.state.open).toBe(true)
    dispose()
  })

  it('restores the surface when the Host toggle throws, instead of leaving it painted', async () => {
    stubMedia(true)
    const sessions = surface(false, 300)
    const throwing: SurfaceDragSpec = {
      ...sessions.spec,
      toggle: () => {
        throw new Error('no session surface is mounted')
      },
    }
    const { dispose } = install({ sessions: throwing })
    document.body.dispatchEvent(touch('touchstart', 100, 400, 1))
    document.body.dispatchEvent(touch('touchmove', 260, 402, 1))
    const moved = sessions.spec.elements()[0]!
    expect(moved.style.transform).not.toBe('')
    window.dispatchEvent(touch('touchend', 260, 402))
    await frames()
    expect(document.documentElement.hasAttribute(DRAG_ATTRIBUTE)).toBe(false)
    expect(moved.style.transform).toBe('')
    expect(moved.style.transition).toBe('')
    dispose()
  })

  it('keeps the browser out of the horizontal gesture for the whole module lifetime', () => {
    stubMedia(true)
    const { dispose } = install()
    expect(document.documentElement.style.getPropertyValue('overscroll-behavior-x')).toBe('contain')
    dispose()
    expect(document.documentElement.style.getPropertyValue('overscroll-behavior-x')).toBe('')
  })

  it('keeps the gesture but stops following when the frame breakpoint disagrees', () => {
    stubMedia(true)
    // Narrow by this module's gate, but the frame is not in drawer mode: the Host moved
    // the breakpoint. Following must stop; the release must still toggle.
    const sessions = surface(false, 300)
    const onDrift = vi.fn()
    const dispose = installSurfaceDrag({
      sessions: sessions.spec,
      sideCard: surface().spec,
      otherSurfaceOpen: () => false,
      onDrift,
    })
    document.body.dispatchEvent(touch('touchstart', 100, 400, 1))
    const move = touch('touchmove', 260, 402, 1)
    document.body.dispatchEvent(move)
    expect(onDrift).toHaveBeenCalledTimes(1)
    // No element is written, but the sequence is still ours.
    expect(sessions.spec.elements()[0]!.style.transform).toBe('')
    expect(move.defaultPrevented).toBe(true)
    window.dispatchEvent(touch('touchend', 260, 402))
    expect(sessions.state.open).toBe(true)
    // A second gesture does not report the same drift again.
    document.body.dispatchEvent(touch('touchstart', 100, 400, 1))
    document.body.dispatchEvent(touch('touchmove', 260, 402, 1))
    window.dispatchEvent(touch('touchend', 260, 402))
    expect(onDrift).toHaveBeenCalledTimes(1)
    dispose()
  })

  it('still settles the gesture when the Host offers no element to move', async () => {
    // A renamed DOM hook must cost the following, never the gesture: the release still
    // toggles the surface, and the sequence is still consumed so the page cannot leave.
    stubMedia(true)
    const sessions = surface(false, 300)
    const blind: SurfaceDragSpec = {
      ...sessions.spec,
      elements: () => [],
      element: () => undefined,
    }
    const { onCommit, dispose } = install({ sessions: blind })
    document.body.dispatchEvent(touch('touchstart', 100, 400, 1))
    const move = touch('touchmove', 300, 402, 1)
    document.body.dispatchEvent(move)
    expect(move.defaultPrevented).toBe(true)
    expect(document.documentElement.getAttribute(DRAG_ATTRIBUTE)).toBe('sessions')
    // With no element to measure, width falls back to the viewport and the 200px travel is
    // past the flick threshold only if time actually passes; wait a frame so the settle
    // does not depend on how fast the test machine is.
    await frames()
    window.dispatchEvent(touch('touchend', 300, 402))
    expect(onCommit).toHaveBeenCalledWith('sessions', false)
    expect(sessions.state.open).toBe(true)
    dispose()
  })

  it('clears the painted offset when the module goes away mid-drag', () => {
    stubMedia(true)
    const sessions = surface(false, 300)
    const { dispose } = install({ sessions: sessions.spec })
    document.body.dispatchEvent(touch('touchstart', 100, 400, 1))
    document.body.dispatchEvent(touch('touchmove', 200, 400, 1))
    expect(document.documentElement.hasAttribute(DRAG_ATTRIBUTE)).toBe(true)
    dispose()
    expect(document.documentElement.hasAttribute(DRAG_ATTRIBUTE)).toBe(false)
    expect(sessions.spec.elements()[0]!.style.transform).toBe('')
  })
})

describe('taking the surface back immediately', () => {
  it('lets a new drag survive the previous close handover', async () => {
    stubMedia(true)
    const sessions = surface(true)
    const installed = install({ sessions: sessions.spec })
    // Close it: the commit hands the paint over to the frame until its state settles.
    document.body.dispatchEvent(touch('touchstart', 320, 400, 1))
    document.body.dispatchEvent(touch('touchmove', 100, 400, 1))
    document.body.dispatchEvent(touch('touchend', 100, 400, 0))
    expect(sessions.state.open).toBe(false)
    // Swipe open again before that handover has run.
    document.body.dispatchEvent(touch('touchstart', 32, 400, 1))
    document.body.dispatchEvent(touch('touchmove', 200, 400, 1))
    await frames(4)
    // The old handover must not clear the drag that is now following the finger.
    expect(document.documentElement.getAttribute(DRAG_ATTRIBUTE)).toBe('sessions')
    expect(sessions.spec.elements()[0]?.style.transform).not.toBe('')
    document.body.dispatchEvent(touch('touchend', 200, 400, 0))
    installed.dispose()
  })

  it('lets an opening press start on the scrim a closed drawer leaves behind', () => {
    const mask = document.createElement('div')
    mask.setAttribute('data-sidebar-mask', '')
    document.body.append(mask)
    // A closing surface owns the scrim...
    expect(blocksGesture(mask, { closing: true })).toBe(false)
    // ...and an opening press may still start on it, because a closed drawer's scrim is
    // only the tail of its own exit animation.
    expect(blocksGesture(mask, { allowMask: true })).toBe(false)
    // Anything else on the page still owns its own presses.
    const input = document.createElement('input')
    document.body.append(input)
    expect(blocksGesture(input, { allowMask: true })).toBe(true)
  })
})
