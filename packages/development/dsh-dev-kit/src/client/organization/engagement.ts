/**
 * Whether a human is actually reading the Session on screen.
 *
 * "The main view holds this Session" is a fact about a view, not about a person: it stays
 * true while the page is in a background tab, while the window is behind another
 * application, and while nobody is at the desk. Treating it as "seen" is what dropped the
 * completion reminder for a Session whose turn ended while the reader was elsewhere.
 *
 * The evidence used here is the opposite kind: an input the browser can only receive from
 * a person. A key press, a click, a wheel or touch scroll, or a pointer that moved inside
 * the Session's own conversation all mean someone is in front of it *now*. Nothing is
 * inferred from becoming visible again, so returning to the tab changes no state — the
 * solid "finished, not viewed" marker is still there, and it is the reader's next act that
 * settles it.
 *
 * The claim lapses when the page hides, the window loses focus, or the page unloads, and the
 * Host also stops honouring it when the browser stops renewing it.
 */
import * as React from 'react'
import type { SessionTaskState } from '../../session-organization/task-state-types.ts'

/** The official conversation wrapper, which names the Session it is showing. */
const CONVERSATION = '[data-conversation-session]'
const CONVERSATION_SESSION = 'data-conversation-session'
/**
 * Fallback for a Host that does not name its conversation: everything these regions own is
 * somewhere else, so input that is not inside one of them counts as reading the Session.
 */
const OUTSIDE =
  '[data-dev-kit-sidebar-shell], [data-dev-kit], [data-shell-overlay], [data-shell-bottom], [data-sidebar-mask]'
/** Inputs that can only come from a person. `focusin` is deliberately absent: focus can be
 *  granted programmatically, and an autofocused composer would clear the marker on its own. */
const ENGAGING_EVENTS = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchmove'] as const

export interface EngagementWatchOptions {
  readonly document: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>
  readonly window: Pick<Window, 'addEventListener' | 'removeEventListener'>
  /** The Session the page is showing; input has to land inside that Session's conversation. */
  readonly currentSession: () => string | undefined
  readonly onEngage: (sessionId: string) => void
  /** The page or window stopped being the place the reader is looking at. */
  readonly onDisengage: () => void
}
export interface EngagementWatch {
  dispose(): void
}

/**
 * Watch one page for evidence of reading. Pure DOM: no Host call, so the caller decides
 * what an engagement means.
 * @param options - the page to watch, the Session it shows, and the transitions to report.
 * @returns the subscription to release on unmount.
 */
export function watchEngagement(options: EngagementWatchOptions): EngagementWatch {
  const { document: page, window: view, currentSession, onEngage, onDisengage } = options
  const ElementType = typeof Element === 'undefined' ? undefined : Element
  const acting = (event: Event): void => {
    if (page.visibilityState !== 'visible') return
    const target = event.target
    if (ElementType === undefined || !(target instanceof ElementType)) return
    const sessionId = currentSession()
    if (sessionId === undefined) return
    const conversation = target.closest(CONVERSATION)
    if (conversation !== null) {
      // The page can show more than one conversation-shaped surface; only the one naming the
      // Session in the main view is the Session being read.
      if (conversation.getAttribute(CONVERSATION_SESSION) === sessionId) onEngage(sessionId)
      return
    }
    // A Host that names its conversation still renders plenty outside it — the header, the
    // right panel, a terminal, an official dialog. None of those is this Session.
    if (target.closest(OUTSIDE) !== null) return
    onEngage(sessionId)
  }
  const leaving = (): void => onDisengage()
  const visibility = (): void => {
    if (page.visibilityState !== 'visible') onDisengage()
  }
  for (const type of ENGAGING_EVENTS) page.addEventListener(type, acting, { capture: true, passive: true })
  page.addEventListener('visibilitychange', visibility)
  page.addEventListener('pagehide', leaving)
  view.addEventListener('blur', leaving)
  return {
    dispose: () => {
      for (const type of ENGAGING_EVENTS) page.removeEventListener(type, acting, { capture: true })
      page.removeEventListener('visibilitychange', visibility)
      page.removeEventListener('pagehide', leaving)
      view.removeEventListener('blur', leaving)
    },
  }
}

/**
 * Whether one Session is the one the main view holds. The row-level twin of `watchedSessionOf`,
 * so a row's selected mark and a list's reveal cannot disagree about what "in front" means.
 */
export function mainViewHolds(summary: {
  readonly retainedBy?: Readonly<Partial<Record<string, number>>> | undefined
}): boolean {
  return (summary.retainedBy?.mainView ?? 0) > 0
}

/** The Session the main view is showing, as one list sees it. */
export function watchedSessionOf(
  rows: Iterable<{
    readonly summary: {
      readonly id: string
      readonly retainedBy?: Readonly<Partial<Record<string, number>>> | undefined
    }
  }>,
): string | undefined {
  for (const row of rows) if (mainViewHolds(row.summary)) return row.summary.id
  return undefined
}

export interface SessionEngagementOptions {
  /** Hidden sibling lists observe the same catalog but must not settle or claim anything. */
  readonly enabled: boolean
  /** The Session the main view is showing, as this list sees it. */
  readonly watched: string | undefined
  /** The Host's own record, so a reminder is settled against the Host's answer. */
  readonly states: ReadonlyMap<string, SessionTaskState>
  readonly onViewSession: (sessionId: string) => void
  readonly onEngageSession: (sessionId: string | null) => void
}
export interface SessionEngagement {
  /** Claim a Session from an explicit act this list owns, such as opening its row. */
  readonly engage: (sessionId: string) => void
}

/**
 * Keep the browser's engagement claim and the Host's reminders in step.
 * @param options - the Session on screen, the Host record, and the two reports.
 * @returns the claim trigger for acts the list itself handles.
 */
export function useSessionEngagement(options: SessionEngagementOptions): SessionEngagement {
  const { enabled, watched } = options
  // Reports change identity every render; keeping them behind a ref stops the page
  // listeners from being torn down and rebuilt on every paint.
  const latest = React.useRef(options)
  latest.current = options
  const watchedRef = React.useRef(watched)
  const engagedRef = React.useRef<string | null>(null)
  /** The Session whose already-present reminder this act settled, so one act reports once. */
  const settledRef = React.useRef<string | null>(null)

  const claim = React.useCallback((sessionId: string | null): void => {
    // Every act refreshes the claim's age; the controller decides whether that is a write.
    latest.current.onEngageSession(sessionId)
    if (engagedRef.current === sessionId) return
    engagedRef.current = sessionId
    settledRef.current = null
  }, [])

  const act = React.useCallback(
    (sessionId: string): void => {
      claim(sessionId)
      // Acting in a Session settles a reminder that was already there. This is checked once,
      // at the act: re-checking it on every poll would let a claim that outlived a sleeping
      // laptop settle a turn that ended while nobody was there — exactly the case a reminder
      // exists for.
      if (settledRef.current === sessionId) return
      if (latest.current.states.get(sessionId) !== 'unviewed') return
      settledRef.current = sessionId
      latest.current.onViewSession(sessionId)
    },
    [claim],
  )

  // Leaving a Session settles it: the reader was there, and the durable record follows so
  // the row does not turn solid green the moment they switch away.
  React.useEffect(() => {
    const previous = watchedRef.current
    watchedRef.current = watched
    if (!enabled || previous === undefined || previous === watched) return
    latest.current.onViewSession(previous)
    if (engagedRef.current === previous) claim(null)
  }, [watched, enabled, claim])

  React.useEffect(() => {
    // Only the list that is actually showing a Session watches the page. Every Workspace
    // section mounts this hook, and a document-wide pointer listener per section would turn
    // one pointer move into one walk per section — the cost of a resident view is not free
    // just because it is invisible.
    if (!enabled || watched === undefined || typeof document === 'undefined' || typeof window === 'undefined') return
    const watch = watchEngagement({
      document,
      window,
      currentSession: () => watchedRef.current,
      onEngage: act,
      onDisengage: () => claim(null),
    })
    return () => {
      watch.dispose()
      // A claim must not outlive the view that made it: a collapsed sidebar or an unmounted
      // list is no longer anywhere a reader can be.
      if (engagedRef.current === null) return
      engagedRef.current = null
      settledRef.current = null
      latest.current.onEngageSession(null)
    }
  }, [enabled, watched, act, claim])

  return { engage: act }
}
