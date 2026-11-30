/**
 * The phone's "previous question" control, floating above the return-to-bottom one.
 *
 * On a narrow screen the Host's own turn rail is gone, and a long answer leaves no way
 * back to the question that produced it except dragging the whole transcript. This
 * control sits in the same right-hand column as the Host's return-to-bottom button and
 * moves one question at a time.
 *
 * It is a body portal, like the side card's way out: the conversation's own overlay
 * layer is a stacking context the chat view paints over, so a control that must stay
 * reachable above the transcript cannot live in a page slot.
 *
 * Whether the control is eligible is sampled, not subscribed: the Host publishes no
 * public reading-position observable, and the state only moves on a scroll or a content
 * change. Both are rAF-throttled, and the seat is positioned from the composer the Host
 * itself measures, so a grown draft or a swapped clearance variant keeps the stack
 * aligned.
 *
 * Sampling has to survive the conversation being replaced under it. The Host remounts
 * every session-scoped slot on a Session switch, so the flow seat this module measures is
 * a new tree after one — with a new scrollport and a new composer seat. A watcher on a
 * stable ancestor re-arms the sample when that happens; without it the snapshot would
 * freeze at the Session that just left and the control would stay greyed out until
 * something else scrolled.
 */
import * as React from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Button, IconChevronUpOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { Translate } from './locale.ts'
import { useMenuConfig } from './header-menu.tsx'
import type { ViewConfig } from './settings.tsx'
import { useNarrowLayout } from './viewport.ts'
import { collectUserRows, findChatRoot, findChatScrollContainer } from './outline/dom-anchor.ts'
import {
  FALLBACK_BOTTOM,
  FALLBACK_RIGHT,
  jumpToPreviousQuestion,
  pickPreviousQuestion,
  readJumpSeat,
} from './question-jump-model.ts'
import css from './question-jump.module.css'
// Side-effect import: dims the Host's neighbouring control so the two read as one column.
import './question-jump-host.css'

/** How long the landed question stays highlighted, in ms. */
export const JUMP_FLASH_MS = 1200
/** How long content mutations are allowed to settle before the seat is re-sampled, in ms. */
export const CONTENT_SETTLE_MS = 150

/** What the seat needs: copy and the DevKit settings form. */
export interface QuestionJumpSeatProps {
  t: Translate
  form: ConfigForm<ViewConfig> | undefined
}

/** Everything the seat draws with, re-sampled rather than subscribed. */
export interface QuestionJumpState {
  /** Right offset in px, measured from the conversation's own column. */
  right: number
  /** Bottom offset in px, stacked above the Host's return-to-bottom control. */
  bottom: number
  /** Whether a conversation with questions is on screen at all. */
  visible: boolean
  /** Whether there is a question above the reader to move to. */
  enabled: boolean
}

/** The seat before anything has been measured: hidden, at the fallback offsets. */
export const IDLE_JUMP_STATE: QuestionJumpState = {
  right: FALLBACK_RIGHT,
  bottom: FALLBACK_BOTTOM,
  visible: false,
  enabled: false,
}

/**
 * Whether the module is on for this Session.
 * @param config - the current DevKit settings value.
 * @param narrow - whether the narrow layout is in force.
 * @returns true only on a phone with the module switched on.
 */
export function questionJumpOn(config: ViewConfig | undefined, narrow: boolean): boolean {
  return narrow && config?.questionJump !== false
}

/**
 * Sample the conversation's reading position while the seat is eligible.
 *
 * Scroll is captured on the document rather than bound to one element: the chat view
 * remounts on a Session switch, and a captured listener survives that without the seat
 * having to find and re-bind the new scrollport. Content changes are throttled rather than
 * debounced, so a long streaming turn cannot postpone the sample past its own end.
 * @param active - whether the seat can appear at all.
 * @returns the current seat geometry and eligibility.
 */
export function useQuestionJump(active: boolean): QuestionJumpState {
  const [state, setState] = React.useState<QuestionJumpState>(IDLE_JUMP_STATE)
  React.useEffect(() => {
    if (!active) {
      setState((previous) => (sameState(previous, IDLE_JUMP_STATE) ? previous : IDLE_JUMP_STATE))
      return
    }
    let frame: number | null = null
    let timer: number | null = null
    let observed: HTMLElement | null = null
    let sized: HTMLElement | null = null
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => scheduleFrame())
    const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(() => scheduleSettled())
    // The conversation this seat measured can be replaced under it. The Host remounts every
    // session-scoped slot on a Session switch, so `conversation.chat.flow` is a new tree
    // afterwards — new rows, new scrollport, new composer seat — and `observer` above, bound
    // to the tree that left, never fires again. Without a watcher on a stable ancestor the
    // snapshot would freeze at the previous Session: the control stays drawn, stays greyed
    // out, and swallows taps until something else re-samples it. `isConnected` is a property
    // read, so the whole document's mutations cost nothing here; the query only runs while
    // no root has been bound yet.
    const reattach =
      typeof MutationObserver === 'undefined'
        ? null
        : new MutationObserver(() => {
            if (observed === null ? findChatRoot() !== null : !observed.isConnected) scheduleFrame()
          })
    const publish = (next: QuestionJumpState): void => {
      setState((previous) => (sameState(previous, next) ? previous : next))
    }
    const sample = (): void => {
      frame = null
      const root = findChatRoot()
      if (root === null) {
        // No conversation to measure: a blank Session, or the gap between the old tree
        // leaving and the new one arriving. Forget both bindings so the next sample starts
        // from scratch instead of trusting observers on detached nodes.
        observed = null
        sized = null
        publish(IDLE_JUMP_STATE)
        return
      }
      if (observed !== root) {
        // A different tree: every measurement taken against the old one — rows, scrollport,
        // composer seat — belongs to the Session that just left. Re-bind before reading it.
        observer?.disconnect()
        observer?.observe(root, { childList: true, subtree: true })
        observed = root
        sized = null
      }
      const container = findChatScrollContainer(root)
      if (container === null) {
        publish(IDLE_JUMP_STATE)
        return
      }
      // The seat is placed against the chat column, so a column that changes width without
      // a window resize — a drawer, a side pane, a rotation — has to re-place it.
      if (sized !== container) {
        resize?.disconnect()
        resize?.observe(container)
        sized = container
      }
      const rows = collectUserRows(root)
      const target = pickPreviousQuestion(rows, container)
      const { right, bottom } = readJumpSeat(container)
      publish({ right, bottom, visible: rows.length > 0, enabled: target !== null })
    }
    function scheduleFrame(): void {
      if (frame !== null) return
      if (typeof requestAnimationFrame !== 'function') {
        sample()
        return
      }
      frame = requestAnimationFrame(sample)
    }
    function scheduleSettled(): void {
      // A throttle, not a debounce: a streaming answer rewrites text far more often than the
      // settle window, so a timer restarted by every mutation would never fire and the seat
      // would stay frozen for the whole turn. One sample per window still coalesces bursts,
      // and the sample reads the DOM when it runs, so the last mutation is always included.
      if (timer !== null) return
      timer = window.setTimeout(() => {
        timer = null
        scheduleFrame()
      }, CONTENT_SETTLE_MS)
    }
    const onScroll = (): void => scheduleFrame()
    const onResize = (): void => scheduleFrame()
    // A phone suspends frames and timers in the background, so whatever moved meanwhile was
    // never sampled. Coming back is a cheap moment to look again.
    const onResume = (): void => scheduleFrame()
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    window.addEventListener('pageshow', onResume)
    document.addEventListener('visibilitychange', onResume)
    reattach?.observe(document.body, { childList: true, subtree: true })
    scheduleFrame()
    return () => {
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('pageshow', onResume)
      document.removeEventListener('visibilitychange', onResume)
      observer?.disconnect()
      resize?.disconnect()
      reattach?.disconnect()
      if (frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [active])
  return state
}

/**
 * Two samples that describe the same seat.
 * @param left - the published state.
 * @param right - the fresh sample.
 * @returns whether drawing again would change anything.
 */
function sameState(left: QuestionJumpState, right: QuestionJumpState): boolean {
  return (
    left.right === right.right &&
    left.bottom === right.bottom &&
    left.visible === right.visible &&
    left.enabled === right.enabled
  )
}

/**
 * The floating control.
 * @param props - Localized copy and the settings form.
 * @returns the portalled control, or nothing while it cannot appear.
 */
export function QuestionJumpSeat({ t, form }: QuestionJumpSeatProps): ReactNode {
  const narrow = useNarrowLayout()
  const config = useMenuConfig(form)
  const active = questionJumpOn(config.value, narrow)
  const state = useQuestionJump(active)
  const jump = React.useCallback(() => {
    jumpToPreviousQuestion((row) => flashRow(row))
  }, [])
  if (!active || !state.visible) return null
  return createPortal(
    <div
      className={css.seat}
      data-dev-kit="question-jump"
      style={{ right: `${state.right}px`, bottom: `${state.bottom}px` }}
    >
      <Tooltip label={t('questionJumpHint')} side="left" portal delayMs={300}>
        <Button
          variant="ghost"
          size="sm"
          className={css.button}
          disabled={!state.enabled}
          icon={<IconChevronUpOutlineRegular size={16} />}
          aria-label={t('questionJumpAria')}
          onClick={jump}
        />
      </Tooltip>
    </div>,
    document.body,
  )
}

/**
 * Mark the landed question, so a jump that moved only a little is still visible.
 * @param row - the question that was scrolled to.
 */
export function flashRow(row: HTMLElement): void {
  row.classList.add(css.flash)
  window.setTimeout(() => {
    row.classList.remove(css.flash)
  }, JUMP_FLASH_MS)
}
