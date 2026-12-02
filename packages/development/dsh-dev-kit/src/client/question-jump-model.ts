/**
 * Which question the phone's "previous question" control jumps to.
 *
 * The Host already answers "which turn is the reader in" for its desktop turn rail:
 * a reading line `min(96px, 20% of the scrollport)` below the scrollport top, and a
 * near-bottom test that pins the reading position to the newest turn. This module
 * reads the conversation with those same two rules, so a phone and a desktop never
 * disagree about where the reader is standing.
 *
 * What it adds is the step. The rail is click-to-turn and idempotent; a "previous
 * question" control has to move, so a question still on screen is the one being read
 * and is stepped over, while a question that has scrolled off the top is exactly what
 * the reader asked to get back.
 *
 * The row set is the outline's: `user` plus `steering`, i.e. everything the reader
 * typed, in document order. Both modules read the same Host DOM contract through
 * {@link ./outline/dom-anchor.ts}, so a Host upgrade has one place to fix.
 */
import { collectUserRows, findChatRoot, findChatScrollContainer } from './outline/dom-anchor.ts'
import { scrollElementInContainer } from './outline/model/scroll-utils.ts'

/** The Host's turn rail reads a turn as current up to this far below the scrollport top. */
export const READING_LINE_MAX = 96
/** …or this share of the scrollport height, whichever is smaller. */
export const READING_LINE_RATIO = 0.2
/** Within this distance of the floor counts as "at the bottom", as the Host counts it. */
export const NEAR_BOTTOM_SLACK = 24
/** A row this close to the scrollport top is still on screen, and is stepped over. */
export const ON_SCREEN_EPSILON = 1
/** Where a landed question sits below the scrollport top; the Host aligns turns at 24. */
export const JUMP_OFFSET = 24
/** The Host's own return-to-bottom control: a 34px circle inset 16px from the clearance. */
export const HOST_BUTTON_SIZE = 34
export const HOST_BUTTON_INSET = 16
/** The Host's column inset when its clearance variable cannot be read: 16px clearance + 16px. */
export const HOST_COLUMN_INSET = 32
/** The gap between that control and this one. */
export const SEAT_GAP = 8
/** Fallback seat when the composer cannot be measured: the Host's own 152px + the stack above it. */
export const FALLBACK_RIGHT = HOST_COLUMN_INSET
export const FALLBACK_BOTTOM = 152 + HOST_BUTTON_INSET + HOST_BUTTON_SIZE + SEAT_GAP

/**
 * The line the Host treats as "the reader is here".
 * @param container - the conversation scrollport.
 * @returns a viewport-relative y coordinate.
 */
export function readingLine(container: HTMLElement): number {
  return container.getBoundingClientRect().top + Math.min(READING_LINE_MAX, container.clientHeight * READING_LINE_RATIO)
}

/**
 * Whether the reader is at the floor, in the Host's sense of it.
 *
 * A conversation shorter than its scrollport is not "at the bottom" — it has nowhere
 * to be. Without that guard every short Session would pin the reading position to its
 * last question and the control could never step back.
 * @param container - the conversation scrollport.
 * @returns true only when there is room to scroll and the floor is reached.
 */
export function nearBottom(container: HTMLElement): boolean {
  const floor = container.scrollHeight - container.clientHeight
  if (floor <= NEAR_BOTTOM_SLACK) return false
  return Math.abs(floor - container.scrollTop) <= NEAR_BOTTOM_SLACK
}

/**
 * The question row the control should move to.
 * @param rows - question rows in document order, as {@link collectUserRows} returns them.
 * @param container - the conversation scrollport the rows live in.
 * @returns the row to scroll to, or null when the reader is already at the first question.
 */
export function pickPreviousQuestion(rows: readonly HTMLElement[], container: HTMLElement): HTMLElement | null {
  const last = rows.at(-1)
  if (last === undefined) return null
  const containerTop = container.getBoundingClientRect().top
  // A question this close to the scrollport top is still on screen, so the reader can
  // already see it and the step is what they are asking for.
  const onScreen = (row: HTMLElement): boolean => row.getBoundingClientRect().top >= containerTop - ON_SCREEN_EPSILON
  // At the floor the reader is on the newest turn: its question is the one above them —
  // unless a short answer left that question on screen, where stepping past it is right.
  if (nearBottom(container)) return onScreen(last) ? (rows.at(-2) ?? null) : last
  const line = readingLine(container)
  // Binary search for the last question at or above the reading line — the same walk
  // the Host does over flow rows, done over question rows only.
  let low = 0
  let high = rows.length
  let current = -1
  while (low < high) {
    const middle = (low + high) >>> 1
    const row = rows[middle]
    if (row === undefined) break
    if (row.getBoundingClientRect().top > line) high = middle
    else {
      current = middle
      low = middle + 1
    }
  }
  const row = current < 0 ? undefined : rows[current]
  if (row === undefined) return null
  // On screen: the reader can already see it, so step past it. Off the top: bring it back.
  return onScreen(row) ? (rows[current - 1] ?? null) : row
}

/**
 * Where the seat floats, read from the Host's own numbers rather than assumed.
 *
 * The Host draws its return-to-bottom control in a slot that spans the chat column and
 * pads its right edge by `max(clearance + 16px, centring)`. The clearance is a custom
 * property the conversation sets for exactly this purpose, so it is read rather than
 * copied — it changes with the embedded variant — and the column's right edge is the
 * composer seat's, which is the element the Host itself measures against. Measuring the
 * scrollport instead lands the seat a few pixels off, because the chat frame is inset
 * inside it.
 *
 * The vertical offset is measured from the composer's top edge, so a draft that grows
 * the composer carries the stack up with it.
 * @param scroller - the conversation scrollport.
 * @returns the right and bottom offsets, in pixels, for a fixed-position seat.
 */
export function readJumpSeat(scroller: HTMLElement): { right: number; bottom: number } {
  const seat = scroller.querySelector<HTMLElement>('[data-composer-seat]')
  const seatRect = seat?.getBoundingClientRect()
  const clearance = Number.parseFloat(getComputedStyle(scroller).getPropertyValue('--dsh-composer-side-clearance'))
  const inset = Number.isFinite(clearance) && clearance >= 0 ? clearance + HOST_BUTTON_INSET : HOST_COLUMN_INSET
  // `clientWidth` excludes a classic scrollbar, which `position: fixed` also excludes.
  const viewportRight = document.documentElement.clientWidth || window.innerWidth
  // Without a composer to measure against, the column is the viewport itself.
  const columnRight = seatRect !== undefined && seatRect.width > 0 ? seatRect.right : viewportRight
  const right = Math.round(viewportRight - columnRight) + inset
  if (seatRect === undefined || seatRect.height <= 0) return { right, bottom: FALLBACK_BOTTOM }
  const bottom = Math.round(window.innerHeight - seatRect.top) + HOST_BUTTON_INSET + HOST_BUTTON_SIZE + SEAT_GAP
  return { right, bottom }
}

/**
 * Hand the scrollport back to the reader before a jump writes a new position.
 *
 * The Host owns the conversation's scroll position and defends it. While a history page
 * is landing it retains a paging anchor, and for as long as that anchor is held its scroll
 * handler ignores the scrollport — it only re-measures — so the retained position is
 * written back over anything else. The release path is the reading-intent listener the
 * Host puts on the scroller (`wheel`, `touchstart`, `pointerdown`, `keydown`): a reader
 * gesture means the reader is taking over, and the anchor is dropped. A jump is exactly
 * that — the reader asking to be somewhere else — but a `scrollTop` write produces no
 * gesture, so the Host never learns about it and puts its position back a frame later.
 *
 * The announced event carries no delta, so nothing scrolls twice; it only states the
 * intent. If upstream stops treating a wheel as reading intent, the jump degrades to the
 * previous behaviour (undone while paging) rather than doing anything unexpected.
 * @param container - the conversation scrollport the Host owns.
 */
export function claimReaderScroll(container: HTMLElement): void {
  const init: EventInit = { bubbles: true, cancelable: true }
  const intent =
    typeof WheelEvent === 'function' ? new WheelEvent('wheel', { ...init, deltaY: 0 }) : new Event('wheel', init)
  container.dispatchEvent(intent)
}

/**
 * Move to the previous question in the document, if there is one.
 * @param flash - called with the row that landed, for the caller's confirmation highlight.
 * @returns whether a row was found and scrolled to.
 */
export function jumpToPreviousQuestion(flash?: (row: HTMLElement) => void): boolean {
  const root = findChatRoot()
  if (root === null) return false
  const container = findChatScrollContainer(root)
  if (container === null) return false
  const target = pickPreviousQuestion(collectUserRows(root), container)
  if (target === null) return false
  // Claim the scrollport first: a jump made while the Host still holds a paging anchor is
  // ignored and reverted, which reads as "the button did nothing".
  claimReaderScroll(container)
  // The Host aligns a landed turn 24px below the scrollport top; matching it keeps a
  // phone jump indistinguishable from a desktop rail click.
  scrollElementInContainer(target, container, JUMP_OFFSET)
  flash?.(target)
  return true
}
