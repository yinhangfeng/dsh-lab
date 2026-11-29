/**
 * The way out of an expanded side card, at the card's bottom-left corner.
 *
 * On a narrow screen the side card covers the whole frame, and its own collapse
 * control sits in the tab strip at the panel's top-right — the far corner from a
 * thumb. This control floats at the card's bottom-left instead and points right,
 * the direction the card leaves in.
 *
 * The card renders above the frame's overlay layer (`shell.overlay` is z-index 20
 * inside its own stacking context, the card's dock layer 40), so a control that
 * merely sat in a page slot would be covered by the card and could never receive
 * a tap. This one portals to the document body — the posture the slot guide
 * prescribes for fixed overlays — and takes a stacking order above the card.
 *
 * Whether the card is open is the side-card service's public `isExpanded()`. That
 * service exposes no observable for it (the adopted surface store is private), so
 * the value is sampled: a slow tick while the control is eligible and the page is
 * visible, re-rendering only when the answer changes.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { Translate } from './locale.ts'
import { CornerClose } from './mobile-corner-close.tsx'
import css from './mobile-side-card-close.module.css'

/**
 * How often the sampled open state is re-read, in ms. The state only moves on a
 * user action, so this is deliberately slow; it is a resident cost for the whole
 * session and the performance guide counts resident polling as real cost.
 */
export const OPEN_STATE_SAMPLE_MS = 500

/** What the control needs: copy, the open state and the action that closes it. */
export interface SideCardCloseProps {
  t: Translate
  /** Whether the side card is expanded right now. */
  expanded: boolean
  /** Collapses the side card. */
  onClose: () => void
}

/**
 * The card's bottom-left way out, drawn above the card.
 * @param props - Localized copy, the sampled open state and the close action.
 * @returns the portalled control, or nothing while the card is closed.
 */
export function SideCardClose({ t, expanded, onClose }: SideCardCloseProps): ReactNode {
  if (!expanded) return null
  return createPortal(
    <div className={css.seat} data-dev-kit="side-card-close">
      <CornerClose label={t('sideCardClose')} ariaLabel={t('sideCardCloseAria')} onClose={onClose} />
    </div>,
    document.body,
  )
}

/**
 * Sample an open-state getter while eligible, re-rendering only when it changes.
 *
 * The tick is suspended while the page is hidden: a backgrounded tab has no one to
 * show the control to, and resuming re-reads immediately.
 * @param read - the getter, stable across renders.
 * @param active - whether the control can appear at all.
 * @returns the sampled state, false whenever the control is not eligible.
 */
export function useSampledOpenState(read: () => boolean, active: boolean): boolean {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!active) {
      setOpen(false)
      return
    }
    setOpen(read())
    let timer: ReturnType<typeof setInterval> | undefined
    const start = (): void => {
      if (timer !== undefined) return
      timer = setInterval(() => {
        setOpen(read())
      }, OPEN_STATE_SAMPLE_MS)
    }
    const stop = (): void => {
      if (timer === undefined) return
      clearInterval(timer)
      timer = undefined
    }
    const follow = (): void => {
      if (document.visibilityState === 'visible') {
        setOpen(read())
        start()
      } else stop()
    }
    follow()
    document.addEventListener('visibilitychange', follow)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', follow)
    }
  }, [active, read])
  return active && open
}
