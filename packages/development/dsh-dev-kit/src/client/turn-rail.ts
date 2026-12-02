/**
 * Keep the Host's turn rail on screen when the conversation column is narrow.
 *
 * The chat view hides its rail below 900px of its own width with a container query, so
 * opening a side panel — or simply working in a narrower window — takes the only way back
 * through a long answer away. That threshold is the chat column's, not the viewport's, so
 * it is not the same rule as the phone layout: a desktop window with a sidebar open can
 * lose the rail while the phone controls stay switched off.
 *
 * This module turns one body attribute on while the rail should stay, and the sibling
 * stylesheet is what actually holds it. It deliberately stops at the phone breakpoint: a
 * 10px-per-turn rail floating over the transcript is not a touch target, and the phone
 * layout already has its own control for this. A Host upgrade that changes the rail's
 * accessible name makes the rule stop matching, which costs the override and nothing else.
 */
import { useEffect } from 'react'
import './turn-rail.css'

/** Body attribute that holds the rail through the chat view's width query. */
export const TURN_RAIL_ATTRIBUTE = 'data-dev-kit-turn-rail'

/**
 * Hold the turn rail while `active`.
 * @param active - the module switch is on and the layout is not the phone one.
 */
export function useWideTurnRail(active: boolean): void {
  useEffect(() => {
    if (!active) return
    const body = document.body
    body.setAttribute(TURN_RAIL_ATTRIBUTE, '')
    return () => {
      body.removeAttribute(TURN_RAIL_ATTRIBUTE)
    }
  }, [active])
}
