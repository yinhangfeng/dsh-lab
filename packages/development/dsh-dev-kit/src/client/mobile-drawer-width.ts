/**
 * Widen the session drawer on a phone.
 *
 * The frame solves a drawer's width as `min(saved width, viewport - 48)` and
 * exposes no action to change it, so the only lever a plugin has is a style
 * override on the frame's own column (see the sibling stylesheet). This module
 * turns that override on and off: it sets one attribute on the body while the
 * narrow layout is in force and the module switch is on, and removes it
 * otherwise, so switching the feature off leaves the frame exactly as shipped.
 *
 * The attribute is the module's only reach into frame DOM, and the stylesheet it
 * gates states the same thing. A Host upgrade that changes the frame's structure
 * makes the rule stop matching, which costs the widened drawer and nothing else.
 */
import { useEffect } from 'react'
import './mobile-drawer-width.css'

/** Body attribute that switches the widened drawer on. */
export const WIDE_DRAWER_ATTRIBUTE = 'data-dev-kit-wide-drawer'

/**
 * Hold the widened drawer while `active`.
 * @param active - narrow layout with the module switched on.
 */
export function useWideDrawer(active: boolean): void {
  useEffect(() => {
    if (!active) return
    const body = document.body
    body.setAttribute(WIDE_DRAWER_ATTRIBUTE, '')
    return () => {
      body.removeAttribute(WIDE_DRAWER_ATTRIBUTE)
    }
  }, [active])
}
