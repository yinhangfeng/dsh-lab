import * as React from 'react'

export interface RevealRowOptions {
  /** The seat is wide, active and visible: a hidden list owes the reader nothing. */
  readonly enabled: boolean
  /** The Session the main view holds, as this list sees it. */
  readonly current: string | undefined
  /** The reader's own narrower list (a search) already renders the row, so it needs no help. */
  readonly bypassed: boolean
  /** The row is rendered right now: a fold, a section or a preview that hides it means "not yet". */
  readonly armed: boolean
  /** A drag owns this seat's scroll position until it ends. */
  readonly dragging: boolean
  /** The element that scopes the lookup, never the scroller: `scrollIntoView` walks up itself. */
  readonly container: React.RefObject<HTMLElement | null>
}

/**
 * Bring the Session the main view holds into view once per Session, and never again for a
 * repaint. Both lists arrive on Sessions the reader never picked here — a reload restores one, a
 * fork swaps one in, a menu elsewhere opens one — and a list that previews and folds has no other
 * way to say where they are.
 *
 * The guards are the whole contract: `enabled` (nothing to keep in place), `bypassed` (the reader
 * is reading their own search results), `armed` (nothing rendered to scroll) and `dragging` (the
 * pointer is scrolling this seat). Each of the last three keeps the reveal owed rather than spent,
 * except `bypassed`, where the row is already shown on purpose.
 */
export function useRevealRow(options: RevealRowOptions): void {
  const { enabled, current, bypassed, armed, dragging, container } = options
  // The Session this mount already revealed. A poll, a repaint or a return to this tab must not
  // move the list again; only another Session, or a remount, owes a new scroll.
  const placed = React.useRef<string | undefined>(undefined)
  React.useEffect(() => {
    if (!enabled || current === undefined || dragging) return
    const key = `session:${current}`
    if (placed.current === key) return
    if (bypassed) {
      placed.current = key
      return
    }
    if (!armed) return
    // Compare the attribute instead of building a selector: a Session id is Host data and must
    // not have to be escaped to be found.
    const row = Array.from(container.current?.querySelectorAll('[data-row-key]') ?? []).find(
      (element) => element.getAttribute('data-row-key') === key,
    )
    if (!row) return
    row.scrollIntoView({ block: 'nearest' })
    placed.current = key
  }, [enabled, current, bypassed, armed, dragging, container])
}
