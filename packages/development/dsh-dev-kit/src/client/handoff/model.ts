/**
 * Session handoff: shared vocabulary, byte limits and the cross-seat request.
 *
 * The message row can only publish a request, so the frame-wide dialog is
 * reached through the same tiny external store the other Dev Kit seats use.
 * Everything here is host-free on purpose: the dialog is a pure component over
 * these types, and the wiring that delivers the text lives in the entry.
 */

/** Where the text goes. A new Session or one that already exists. */
export type HandoffExit = 'new' | 'existing'

/** How the text reaches the target: its composer, or one queued turn. */
export type HandoffDelivery = 'draft' | 'send'

/** One selectable Session, already filtered and ranked by the entry. */
export interface HandoffTarget {
  readonly id: string
  readonly title: string
  /** Display name of the Workspace that accounts for the Session. */
  readonly workspace?: string
  /** Category (task set) the Session is filed under, when it has one. */
  readonly category?: string
  /** The target is running a turn; a draft lands once that turn ends. */
  readonly running?: boolean
}

/** A request to open the dialog, published by one message row. */
export interface HandoffRequest {
  readonly sessionId: string
  /** The message the row belongs to, folded to plain text at publish time. */
  readonly text: string
  readonly serial: number
}

export const HANDOFF_LIMITS = Object.freeze({
  /** The handoff text, in UTF-8 bytes. */
  textBytes: 16 * 1024,
})

const encoder = new TextEncoder()

/** UTF-8 length, the only measure that matters for what a Session stores. */
export function byteLength(text: string): number {
  return encoder.encode(text).length
}

/** Whether the text is small enough to deliver. */
export function withinBytes(text: string, limit: number = HANDOFF_LIMITS.textBytes): boolean {
  return byteLength(text) <= limit
}

let current: HandoffRequest | undefined
let serial = 0
const listeners = new Set<() => void>()

/** Publish a request for the frame-wide dialog that answers it. */
export function requestHandoff(sessionId: string, text: string): void {
  serial += 1
  current = { sessionId, text, serial }
  for (const listener of listeners) listener()
}

/** The request waiting for the dialog, if any. */
export function handoffRequest(): HandoffRequest | undefined {
  return current
}

/** Subscribe to new requests. */
export function subscribeHandoff(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Retire one handled request without touching a newer one. */
export function clearHandoff(requestSerial: number): void {
  if (current?.serial !== requestSerial) return
  current = undefined
  for (const listener of listeners) listener()
}

/** Sessions a filter keeps: title, category or Workspace contains the query. */
export function filterTargets(targets: readonly HandoffTarget[], query: string): readonly HandoffTarget[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') return targets
  return targets.filter((row) =>
    [row.title, row.category ?? '', row.workspace ?? ''].some((field) => field.toLowerCase().includes(needle)),
  )
}

/**
 * Targets in Workspace groups, keeping the roster's own order.
 *
 * A row with no Workspace still has to land somewhere, so it becomes the `''`
 * group the caller renders under its own label.
 */
export function groupTargets(targets: readonly HandoffTarget[]): (readonly [string, readonly HandoffTarget[]])[] {
  const groups = new Map<string, HandoffTarget[]>()
  for (const row of targets) {
    const key = row.workspace ?? ''
    const rows = groups.get(key)
    if (rows === undefined) groups.set(key, [row])
    else rows.push(row)
  }
  return [...groups.entries()]
}

/** Stable empty list, so the dialog's memo comparisons do not churn. */
export const NO_TARGETS: readonly HandoffTarget[] = Object.freeze([])
