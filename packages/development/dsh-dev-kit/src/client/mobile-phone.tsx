/**
 * The one seat that holds every phone-only affordance.
 *
 * A narrow viewport puts the frame's own openers in the two corners a thumb
 * cannot reach, so this module owns the replacements: two opening swipes, the
 * widened drawer, and the side card's way out. They share one seat and one gate
 * because they are one feature — a phone either has the phone navigation or it
 * does not — and each of the three has its own switch inside it.
 *
 * The three are otherwise independent: the gestures attach and detach with their
 * switch, the width is a body attribute that gates a stylesheet, and the way-out
 * control is a portal. Nothing here reads frame layout state; the drawer's
 * open/closed is the frame's own business and the scrim it draws is the only
 * thing the gestures look at.
 */
import * as React from 'react'
import type { ReactNode } from 'react'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { Translate } from './locale.ts'
import { useMenuConfig } from './header-menu.tsx'
import type { ViewConfig } from './settings.tsx'
import { useNarrowLayout } from './viewport.ts'
import { useSurfaceDrag, type SurfaceDragSpec } from './mobile-surface-drag.ts'
import { useWideDrawer } from './mobile-drawer-width.ts'
import { SideCardClose, useSampledOpenState } from './mobile-side-card-close.tsx'

/**
 * How long the corner control stays out of the way after a drag commits. The sampled
 * open state normally reports the close well within this, so it is a safety net for a
 * refused toggle rather than the usual path.
 */
const CLOSING_GRACE_MS = 1000

/** The two service faces this seat drives, each absent on a Host that lacks it. */
export interface PhoneSeatServices {
  /** The frame's panel face; without it there is no drawer to open. */
  layout?: { toggleSidebar: () => void } | undefined
  /** The side-card face; without it there is no card to open or close. */
  sidebar?: { isExpanded?: () => boolean; toggleExpanded?: () => void } | undefined
}

/** What the seat needs: copy, the DevKit form, and the two service faces. */
export interface PhoneSeatProps extends PhoneSeatServices {
  t: Translate
  form: ConfigForm<ViewConfig> | undefined
}

/**
 * Whether the phone module and one of its options are both on.
 * @param config - the current DevKit settings value.
 * @param option - the module option to read, or nothing for the module itself.
 * @returns true unless the module or that option was switched off.
 */
export function phoneOptionOn(
  config: ViewConfig | undefined,
  option?: 'mobileDrawerWidth' | 'mobileSideCardClose',
): boolean {
  if (config?.mobileNav === false) return false
  return option === undefined || config?.[option] !== false
}

/**
 * Mount the phone affordances for as long as the narrow layout is in force.
 * @param props - Localized copy, the settings form and the service faces.
 * @returns the side card's way out while it is open; otherwise nothing.
 */
export function PhoneSeat({ t, form, layout, sidebar }: PhoneSeatProps): ReactNode {
  const narrow = useNarrowLayout()
  const config = useMenuConfig(form)
  const gestures = narrow && phoneOptionOn(config.value)
  const wideDrawer = narrow && phoneOptionOn(config.value, 'mobileDrawerWidth')
  const sideCardClose = narrow && phoneOptionOn(config.value, 'mobileSideCardClose')

  useWideDrawer(wideDrawer)
  // These are effect dependencies. Built inline they would be new references on every
  // render, so the drag listeners would be torn down and re-attached constantly — and a
  // re-attach between `touchstart` and `touchend` drops that gesture on the floor.
  const blocked = React.useCallback(() => sidebar?.isExpanded?.() === true, [sidebar])
  /** The frame's own drawer state, or `undefined` when this Host does not expose it. */
  const drawerState = React.useCallback((): boolean | undefined => {
    const frame = document.querySelector('[data-sidebar-drawer]')
    return frame === null ? undefined : !frame.hasAttribute('data-sidebar-collapsed')
  }, [])
  const drawerOpen = React.useCallback(() => drawerState() === true, [drawerState])
  const toggleSessions = React.useCallback(() => layout?.toggleSidebar?.(), [layout])
  const toggleCard = React.useCallback(() => sidebar?.toggleExpanded?.(), [sidebar])
  /**
   * The card's open state: the service when it answers, otherwise the panel's own marker.
   * A Host that renames the service method would otherwise make both card swipes silent
   * no-ops, which is the one outcome the module must never produce.
   */
  const cardOpen = React.useCallback((): boolean => {
    const service = sidebar?.isExpanded?.()
    if (typeof service === 'boolean') return service
    return document.querySelector('[data-sidebar-right-panel]')?.hasAttribute('data-sidebar-right-open') === true
  }, [sidebar])
  const sessions = React.useMemo<SurfaceDragSpec>(
    () => ({
      elements: () => {
        const column = document.querySelector<HTMLElement>('[data-sidebar-mask] + div')
        return column === null ? [] : [column]
      },
      element: () => document.querySelector<HTMLElement>('[data-sidebar-mask] + div') ?? undefined,
      open: drawerOpen,
      toggle: toggleSessions,
      settled: (closing) => {
        const state = drawerState()
        // No state hook: hand the transform back at once instead of holding it.
        return state === undefined || state === !closing
      },
      // The drawer leaves to the left, so its closed offset is negative.
      closedOffset: (width) => -width,
    }),
    [drawerOpen, toggleSessions],
  )
  const sideCard = React.useMemo<SurfaceDragSpec>(
    () => ({
      // The panel is mounted on its first open; until then the drag measures the
      // viewport, which is exactly the width a fullscreen card has.
      elements: () => [
        ...document.querySelectorAll<HTMLElement>(
          "[data-sidebar-right-panel] [data-dockkit-host='dock'], [data-sidebar-right-panel] [data-dockkit-empty], [data-sidebar-right-panel] [data-dockkit-divider]",
        ),
      ],
      element: () =>
        document.querySelector<HTMLElement>('[data-sidebar-right-panel]') ??
        document.querySelector<HTMLElement>("[data-sidebar-right-panel] [data-dockkit-host='dock']") ??
        undefined,
      open: cardOpen,
      toggle: toggleCard,
      settled: (closing) => cardOpen() === !closing,
      closedOffset: (width) => width,
    }),
    [sidebar, toggleCard],
  )
  const otherSurfaceOpen = React.useCallback(
    (surface: 'sessions' | 'side-card') => (surface === 'sessions' ? blocked() : drawerOpen()),
    [blocked, drawerOpen],
  )
  // The sampled open state lags a close by up to one tick, so the corner control has to
  // leave the moment a drag commits or it would reopen the card on the next tap.
  const onCommit = React.useCallback((surface: 'sessions' | 'side-card', closing: boolean) => {
    if (surface === 'side-card' && closing) setClosing(true)
  }, [])
  // The drags assume the frame's drawer breakpoint matches this module's. If a Host moves
  // it, say so once and keep the gestures release-triggered instead of driving a surface
  // that is not there.
  const onDrift = React.useCallback(() => {
    console.warn('dev-kit: phone drag following disabled; the frame drawer breakpoint moved')
  }, [])
  useSurfaceDrag(gestures, { sessions, sideCard, otherSurfaceOpen, onCommit, onDrift })
  const expanded = useSampledOpenState(() => sidebar?.isExpanded?.() === true, sideCardClose && sidebar !== undefined)
  // The sampled open state lags a close by up to one tick, and the corner control
  // would otherwise float over the conversation and reopen the card on the next tap.
  const [closing, setClosing] = React.useState(false)
  const closeCard = React.useCallback(() => sidebar?.toggleExpanded?.(), [sidebar])
  const startClosing = React.useCallback(() => setClosing(true), [])
  React.useEffect(() => {
    if (!closing) return
    const timer = setTimeout(() => setClosing(false), CLOSING_GRACE_MS)
    return () => clearTimeout(timer)
  }, [closing])
  React.useEffect(() => {
    if (!expanded) setClosing(false)
  }, [expanded])

  if (!sideCardClose || sidebar === undefined) return null
  return <SideCardClose t={t} expanded={expanded && !closing} onClose={closeCard} />
}
