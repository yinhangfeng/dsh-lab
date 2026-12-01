/**
 * Follow the finger on both phone side surfaces, opening and closing.
 *
 * The behaviour this reproduces is the one every mobile drawer has: a swipe from the
 * side the surface lives on pulls it in under the finger, and a swipe the other way on
 * an open surface pushes it out. The frame already animates both surfaces with a
 * transform, so the module only has to own that one property while a drag is live —
 * see the sibling stylesheet — and hand it back on release, which lets the frame's own
 * transition finish the motion from wherever the finger stopped.
 *
 * Arbitration follows the platform rule rather than a heuristic on the finished gesture:
 * the first movement past the slop decides the axis **once**. A press that starts
 * vertically is the page's for the rest of the gesture, so a drag that goes down and
 * then right never opens a drawer; a press that starts horizontally owns the sequence
 * from then on, which is what stops the browser from reading it as a back navigation.
 *
 * What it does not do:
 *
 * - It never claims a press before the axis is decided, so scrolling and text selection
 *   keep working.
 * - It refuses to start on a control or on horizontally scrolling content, and on the
 *   outermost strip, where the browser's and the OS's own back gestures live.
 * - It cannot follow a drag that starts inside an embedding iframe: those events never
 *   reach this document.
 * - With `prefers-reduced-motion` it does not follow and settles on release instead.
 */
import { useEffect } from 'react'
import { blocksGesture } from './mobile-gesture.ts'
import { NARROW_VIEWPORT_QUERY } from './viewport.ts'

/** Root attribute naming the surface a drag currently owns. */
export const DRAG_ATTRIBUTE = 'data-dev-kit-drag'

/** Movement that decides the axis, in px. Android's touch slop is 8dp. */
export const DRAG_SLOP_PX = 10

/** Share of the surface's travel a release must pass to change its state. */
export const DRAG_THRESHOLD = 0.5

/** Release faster than this, in px per ms, settles on the direction it was heading. */
export const DRAG_FLICK = 0.3

/** Shortest travel a flick may settle from, in px: a nudge is not a dismissal. */
export const DRAG_FLICK_MIN_PX = 40

/** The outermost strip belongs to the browser's and the OS's own back gestures. */
export const DRAG_EDGE_PX = 24

/** Total travel after which an undecided press locks to its dominant axis. */
export const DRAG_DECIDE_PX = 24

/** Frames to wait for the frame's own state change before handing the transform back. */
const HANDOVER_FRAMES = 30

/** Which side surface a drag belongs to. */
export type DragSurface = 'sessions' | 'side-card'

/** One surface as the engine needs it. */
export interface SurfaceDragSpec {
  /** The elements the frame animates; the drag writes their transform directly. */
  readonly elements: () => readonly HTMLElement[]
  /** One of those elements, used to measure the surface's travel. */
  readonly element: () => HTMLElement | undefined
  /** Whether the surface is open right now. */
  readonly open: () => boolean
  /** Flips the surface, the way its own control would. */
  readonly toggle: () => void
  /**
   * Whether the surface's state now matches the drag's intent. The engine keeps the
   * painted offset until this answers true, so handing the transform back never shows
   * the rule for the state the surface is leaving.
   */
  readonly settled: (closing: boolean) => boolean
  /**
   * The offset, in px, of the closed position relative to the open one: negative for a
   * surface that leaves to the left, positive for one that leaves to the right.
   */
  readonly closedOffset: (width: number) => number
}

/** Both surfaces, plus the guard that keeps one from starting on the other. */
export interface SurfaceDragOptions {
  readonly sessions: SurfaceDragSpec
  readonly sideCard: SurfaceDragSpec
  /** True while the other surface is open, so a press cannot start the wrong drag. */
  readonly otherSurfaceOpen: (surface: DragSurface) => boolean
  /** Runs when a drag commits, before the surface's own control would have reacted. */
  readonly onCommit?: ((surface: DragSurface, closing: boolean) => void) | undefined
  /**
   * Runs once if the frame's drawer mode and this module's breakpoint disagree, which
   * means the Host moved the breakpoint. The gestures keep working; following stops.
   */
  readonly onDrift?: (() => void) | undefined
  readonly document?: Document | undefined
  readonly window?: (Window & typeof globalThis) | undefined
}

/**
 * The axis a press is locked to after its first decisive movement.
 * @param dx - horizontal travel since the press.
 * @param dy - vertical travel since the press.
 * @returns the locked axis, or undefined while the press is still undecided.
 */
export function dragAxis(dx: number, dy: number): 'x' | 'y' | undefined {
  const across = Math.abs(dx)
  const down = Math.abs(dy)
  // Horizontal wins as soon as it passes the slop and leads, which is what a thumb
  // swiping sideways does even when it drifts down a little.
  if (across >= DRAG_SLOP_PX && across > down) return 'x'
  // Only a press that is clearly vertical is handed to the page. Anything mixed keeps
  // waiting: the page scrolls it if it is a scroll, and a sideways swipe still gets its
  // chance a few pixels later.
  if (down >= DRAG_SLOP_PX * 2 && down > across * 2) return 'y'
  // A diagonal thumb arc can satisfy neither rule and sit here for the whole gesture,
  // which reads as "the swipe does nothing": the page does not scroll and the surface
  // does not move. Once the press has travelled far enough to be a gesture at all, lock
  // the dominant axis — an even split goes to the horizontal, because a sideways thumb
  // is what this gesture is for. Every other threshold stays where it was.
  if (across + down >= DRAG_DECIDE_PX) return across >= down ? 'x' : 'y'
  return undefined
}

/**
 * The offset a drag has reached, in px, from the surface's open position.
 *
 * Each surface has its own closed side — the drawer leaves to the left, the card to the
 * right — so the drag starts at `0` when closing and at `closedOffset` when opening,
 * and simply follows the finger from there.
 * @param dx - signed travel since the press.
 * @param closedOffset - the closed position, negative for a leftward surface.
 * @param closing - true when the drag started on an open surface.
 * @returns the offset to paint, clamped between closed and open.
 */
export function dragOffset(dx: number, closedOffset: number, closing: boolean): number {
  const start = closing ? 0 : closedOffset
  const low = Math.min(0, closedOffset)
  const high = Math.max(0, closedOffset)
  return Math.min(high, Math.max(low, start + dx))
}

/**
 * Progress from closed (0) to open (1) for an offset.
 * @param offset - the painted offset in px.
 * @param closedOffset - the closed position in px.
 * @returns progress in 0..1.
 */
export function dragProgress(offset: number, closedOffset: number): number {
  if (closedOffset === 0) return 1
  return Math.min(1, Math.max(0, 1 - offset / closedOffset))
}

/**
 * Whether a release should change the surface's state.
 * @param progress - how far the drag got, 0..1.
 * @param elapsed - press-to-release time in ms.
 * @param width - the surface's width in px.
 * @param closing - true when the drag started open.
 * @returns true when the drag should complete rather than revert.
 */
export function dragCompletes(progress: number, elapsed: number, width: number, closing: boolean): boolean {
  // A quick flick settles the way it was travelling; a drag that returned to where it
  // started has no travel left to measure and simply reverts.
  const travel = closing ? (1 - progress) * width : progress * width
  if (travel >= DRAG_FLICK_MIN_PX && elapsed > 0 && travel / elapsed >= DRAG_FLICK) return true
  return closing ? progress < 1 - DRAG_THRESHOLD : progress > DRAG_THRESHOLD
}

/**
 * Install the surface drags until the returned disposer runs.
 * @param options - both surfaces and the guard between them.
 * @returns a disposer that removes every listener and any painted offset.
 */
export function installSurfaceDrag(options: SurfaceDragOptions): () => void {
  const document_ = options.document ?? (typeof document === 'undefined' ? undefined : document)
  const window_ = options.window ?? (typeof window === 'undefined' ? undefined : window)
  if (!document_ || !window_) return () => undefined
  const root = document_.documentElement

  /** The drag in progress, if any. */
  let active:
    | {
        readonly surface: DragSurface
        readonly spec: SurfaceDragSpec
        readonly width: number
        readonly closing: boolean
        readonly x: number
        readonly y: number
        readonly time: number
        axis: 'x' | 'y' | undefined
        readonly closedOffset: number
        /** Travel since the press, kept so a coalesced frame can recompute the offset. */
        offsetDx: number
        progress: number
        /** Whether this drag may move the surface; false when the frame disagrees. */
        readonly following: boolean
        /** The elements this drag writes; resolved once, on the first paint. */
        targets: readonly HTMLElement[]
        /** A hidden surface has to be shown while it is being pulled in. */
        readonly visibility: string | undefined
        painted: boolean
      }
    | undefined
  let frame: number | undefined
  /** Elements currently carrying this drag's inline transform. */
  let paintedTargets: readonly HTMLElement[] = []

  const narrow = (): boolean => window_.matchMedia?.(NARROW_VIEWPORT_QUERY).matches === true
  /**
   * Whether the frame is in drawer mode, which is the state the drags are written for.
   *
   * The breakpoint is duplicated in the Host (`SIDEBAR_DRAWER_BREAKPOINT`), so a Host
   * that moves it would leave this module driving a surface that is not there — toggling
   * the static sidebar column instead of a drawer. The two are compared on every press;
   * on disagreement the gesture still settles on release and only the following stops.
   */
  const drawerMode = (): boolean => document_.querySelector('[data-sidebar-drawer]') !== null
  let driftReported = false
  const drift = (): boolean => {
    const mismatch = drawerMode() !== narrow()
    if (mismatch && !driftReported) {
      driftReported = true
      options.onDrift?.()
    }
    return mismatch
  }
  const still = (): boolean => window_.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true

  /**
   * Write the drag's offset onto the surface itself.
   *
   * Inline styles, deliberately: a custom property on the root inherits to every element,
   * so writing it each frame is a document-wide style recalculation, and a stylesheet
   * rule would have to out-rank the frame's own transform rules. Inline wins that fight by
   * definition and invalidates one subtree. The first offset lands with the finger; later
   * ones coalesce into a single animation frame.
   */
  const paint = (): void => {
    const drag = active
    if (drag === undefined) return
    const write = (): void => {
      const current = active
      if (current === undefined) return
      const offset = Math.round(dragOffset(current.offsetDx, current.closedOffset, current.closing))
      for (const element of paintedTargets) {
        // `transition: none` keeps the frame's own easing out of the way. Without it every
        // frame would restart a 0.3s animation and the surface would trail the finger.
        if (element.style.transition !== 'none') element.style.transition = 'none'
        element.style.transform = `translateX(${offset}px)`
        if (current.visibility !== undefined) element.style.visibility = current.visibility
      }
    }
    if (!drag.painted) {
      drag.painted = true
      root.setAttribute(DRAG_ATTRIBUTE, drag.surface)
      // A drifted frame keeps the gesture and loses only the following.
      paintedTargets = drag.following ? [...drag.spec.elements()] : []
      write()
      return
    }
    if (frame !== undefined) return
    frame = window_.requestAnimationFrame(() => {
      frame = undefined
      write()
    })
  }

  /** Hand the transform back to the frame's own rules. */
  const clear = (): void => {
    if (frame !== undefined) {
      window_.cancelAnimationFrame(frame)
      frame = undefined
    }
    root.removeAttribute(DRAG_ATTRIBUTE)
    for (const element of paintedTargets) {
      element.style.removeProperty('transition')
      element.style.removeProperty('transform')
      element.style.removeProperty('visibility')
    }
    paintedTargets = []
  }

  /** Commit or revert, keeping the painted offset until the frame's state has moved. */
  /**
   * Bumped whenever a drag takes the surface over. A settled gesture keeps painting the
   * surface until the frame's own state has moved; if the finger comes back before that,
   * the new drag owns the paint and the old handover must not clear it.
   */
  let generation = 0
  const settle = (): void => {
    const drag = active
    active = undefined
    if (drag === undefined || drag.axis !== 'x') {
      clear()
      return
    }
    const elapsed = Date.now() - drag.time
    const completes = dragCompletes(drag.progress, elapsed, drag.width, drag.closing)
    if (!completes) {
      clear()
      return
    }
    options.onCommit?.(drag.surface, drag.closing)
    try {
      drag.spec.toggle()
    } catch {
      // A Host that renamed the toggle, or a card with no Session to open, must cost the
      // gesture only — never leave the surface painted at the finger's offset.
      clear()
      return
    }
    let waits = 0
    const mine = generation
    const handOver = (): void => {
      // A newer drag owns the surface now: its paint must survive this handover.
      if (mine !== generation) return
      if (!drag.spec.settled(drag.closing) && ++waits < HANDOVER_FRAMES) {
        window_.requestAnimationFrame(handOver)
        return
      }
      clear()
    }
    window_.requestAnimationFrame(handOver)
  }

  /** Whether this press may start a drag on `surface`, and in which direction. */
  const eligibility = (surface: DragSurface, x: number): { spec: SurfaceDragSpec; closing: boolean } | undefined => {
    const spec = surface === 'sessions' ? options.sessions : options.sideCard
    if (options.otherSurfaceOpen(surface)) return undefined
    const isOpen = spec.open()
    // Opening starts on that surface's own half; closing starts on the surface itself,
    // which the blocking check below refuses to reach through a control.
    if (!isOpen && surface === 'sessions' && x > window_.innerWidth / 2) return undefined
    if (!isOpen && surface === 'side-card' && x < window_.innerWidth / 2) return undefined
    return { spec, closing: isOpen }
  }

  const press = (x: number, y: number, time: number, target: EventTarget | null): void => {
    active = undefined
    if (!narrow()) return
    if (!(x >= DRAG_EDGE_PX)) return
    // A closing drag starts on the surface itself, so it is tried first.
    const closing = (['side-card', 'sessions'] as const).find((surface) =>
      (surface === 'side-card' ? options.sideCard : options.sessions).open(),
    )
    const chosen = closing === undefined ? undefined : eligibility(closing, x)
    const opening = chosen === undefined ? (x < window_.innerWidth / 2 ? 'sessions' : 'side-card') : undefined
    const resolved = chosen ?? (opening === undefined ? undefined : eligibility(opening, x))
    if (resolved === undefined) return
    // A closing drag starts on the surface, which is the card's panel or — for the
    // drawer — its scrim, so both are allowed to start one; nothing else changes.
    // An opening press may start on the scrim too: right after a close it is still
    // fading out over the content, and refusing that press is what "swiping again right
    // after closing does nothing" feels like.
    if (
      blocksGesture(target, {
        insideCard: resolved.closing,
        closing: resolved.closing,
        allowMask: !resolved.closing,
      })
    )
      return
    // A surface that is not mounted yet still owns its gesture: the release toggles it
    // and the frame animates. The viewport stands in for the width it will have.
    const width = resolved.spec.element()?.getBoundingClientRect().width || window_.innerWidth
    if (!(width > 0)) return
    const surface = closing ?? opening!
    generation += 1
    active = {
      surface,
      spec: resolved.spec,
      width,
      closedOffset: resolved.spec.closedOffset(width),
      closing: resolved.closing,
      x,
      y,
      time,
      axis: undefined,
      offsetDx: 0,
      progress: resolved.closing ? 1 : 0,
      following: !drift(),
      targets: [],
      // Both surfaces hide while closed (the drawer column and the card's dock items), so
      // a drag that is pulling one in has to show it before it can be seen moving.
      visibility: 'visible',
      painted: false,
    }
    document_.addEventListener('touchmove', move, { capture: true, passive: false })
    document_.addEventListener('pointermove', pointerMove, { capture: true, passive: false })
  }

  const travel = (x: number, y: number): void => {
    const drag = active
    if (drag === undefined) return
    const dx = x - drag.x
    const dy = y - drag.y
    if (drag.axis === undefined) {
      drag.axis = dragAxis(dx, dy)
      // Undecided: the page keeps the gesture.
      if (drag.axis === undefined) return
      // A vertical press is the page's for the rest of the gesture.
      if (drag.axis === 'y') {
        active = undefined
        detach()
        return
      }
    }
    drag.offsetDx = dx
    drag.progress = dragProgress(dragOffset(dx, drag.closedOffset, drag.closing), drag.closedOffset)
    if (!still()) paint()
  }

  const lift = (): void => {
    detach()
    settle()
  }

  const cancel = (): void => {
    detach()
    active = undefined
    clear()
  }

  const detach = (): void => {
    document_.removeEventListener('touchmove', move, true)
    document_.removeEventListener('pointermove', pointerMove, true)
  }

  let touchOwned = false
  const touchStart = (event: TouchEvent): void => {
    touchOwned = true
    if (event.touches.length !== 1) {
      cancel()
      return
    }
    const point = event.changedTouches[0]
    if (point === undefined) return
    press(point.clientX, point.clientY, Date.now(), event.target)
  }
  const move = (event: TouchEvent): void => {
    if (event.touches.length !== 1) return
    const point = event.changedTouches[0]
    if (point === undefined) return
    travel(point.clientX, point.clientY)
    // The drag owns the sequence once it has an axis: without this the browser reads a
    // rightward swipe as a history-back navigation and leaves the page.
    if (active?.axis === 'x' && event.cancelable) event.preventDefault()
  }
  const touchEnd = (): void => {
    touchOwned = false
    lift()
  }
  const touchCancel = (): void => {
    cancel()
    setTimeout(() => {
      touchOwned = false
    }, 0)
  }
  const pointerDown = (event: PointerEvent): void => {
    if (touchOwned || event.pointerType === 'touch') return
    if (!event.isPrimary || event.button !== 0) return
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
    press(event.clientX, event.clientY, Date.now(), event.target)
  }
  const pointerMove = (event: PointerEvent): void => {
    if (touchOwned || event.pointerType === 'touch') return
    travel(event.clientX, event.clientY)
    if (active?.axis === 'x' && event.cancelable) event.preventDefault()
  }
  const pointerUp = (event: PointerEvent): void => {
    if (touchOwned || event.pointerType === 'touch') return
    if (active === undefined) return
    lift()
  }

  // Suppress the horizontal history gesture at the document level as well. Claiming a
  // drag already consumes its own sequence, but a press this module refuses (edge strip,
  // control, wrong half) would otherwise still be free to navigate the page away.
  const previousOverscroll = root.style.getPropertyValue('overscroll-behavior-x')
  root.style.setProperty('overscroll-behavior-x', 'contain')
  document_.addEventListener('touchstart', touchStart, { capture: true, passive: true })
  document_.addEventListener('pointerdown', pointerDown, true)
  window_.addEventListener('touchend', touchEnd, { capture: true, passive: true })
  window_.addEventListener('touchcancel', touchCancel, { capture: true, passive: true })
  window_.addEventListener('pointerup', pointerUp, true)
  window_.addEventListener('pointercancel', cancel, true)
  window_.addEventListener('blur', cancel)
  return () => {
    // A handover scheduled by the last committed gesture must not clear anything after
    // the engine is gone: it would wipe a successor's paint and the shared drag marker.
    generation += 1
    document_.removeEventListener('touchstart', touchStart, true)
    document_.removeEventListener('pointerdown', pointerDown, true)
    window_.removeEventListener('touchend', touchEnd, true)
    window_.removeEventListener('touchcancel', touchCancel, true)
    window_.removeEventListener('pointerup', pointerUp, true)
    window_.removeEventListener('pointercancel', cancel, true)
    window_.removeEventListener('blur', cancel)
    detach()
    active = undefined
    clear()
    if (previousOverscroll === '') root.style.removeProperty('overscroll-behavior-x')
    else root.style.setProperty('overscroll-behavior-x', previousOverscroll)
  }
}

/**
 * Install both surface drags while `active`, and take them away when it goes false.
 * @param active - narrow layout with the phone module switched on.
 * @param options - both surfaces and the guard between them.
 */
export function useSurfaceDrag(active: boolean, options: SurfaceDragOptions): void {
  const { sessions, sideCard, otherSurfaceOpen, onCommit } = options
  useEffect(() => {
    if (!active) return
    return installSurfaceDrag({ sessions, sideCard, otherSurfaceOpen, ...(onCommit === undefined ? {} : { onCommit }) })
  }, [active, sessions, sideCard, otherSurfaceOpen, onCommit])
}
