/**
 * Session handoff: shared vocabulary, byte limits and the cross-seat request.
 *
 * The composer button and the Session menu can only publish a request, so the
 * frame-wide dialog is reached through the same tiny external store the other
 * Dev Kit seats use. Everything here is host-free on purpose: the dialog is a
 * pure component over these types, and the wiring that forks a side
 * conversation lives in the entry.
 */

/** Where a generated brief goes. A fork carries the history itself, so it needs no brief. */
export type HandoffExit = 'new' | 'existing' | 'fork'

/** How the text reaches the target: its composer, or one queued turn. */
export type HandoffDelivery = 'draft' | 'send'

/** What the dialog is doing; `text` is always the generator's current output. */
export type HandoffPhase =
  | { readonly kind: 'editing' }
  | { readonly kind: 'generating'; readonly text: string }
  | { readonly kind: 'generated'; readonly text: string }
  | { readonly kind: 'failed'; readonly text: string; readonly detail?: string | undefined }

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

/** A request to open the dialog, published by a button or a menu row. */
export interface HandoffRequest {
  readonly sessionId: string
  /** Composer text captured at publish time; empty from the Session menu. */
  readonly requirement: string
  readonly serial: number
}

export const HANDOFF_LIMITS = Object.freeze({
  /** The user's own request, in characters — it is a sentence, not a document. */
  requirementChars: 2048,
  /** The generated brief, in UTF-8 bytes. */
  textBytes: 16 * 1024,
  /** One generator attempt is cancelled after this long; a brief is minutes at most. */
  generationMs: 180_000,
})

const encoder = new TextEncoder()

/** UTF-8 length, the only measure that matters for what a Session stores. */
export function byteLength(text: string): number {
  return encoder.encode(text).length
}

/** Whether a generated brief is small enough to deliver. */
export function withinBytes(text: string, limit: number = HANDOFF_LIMITS.textBytes): boolean {
  return byteLength(text) <= limit
}

/** Whether a request has something to hand off. */
export function requirementReady(text: string): boolean {
  return text.trim() !== ''
}

/**
 * The generator's first message: the user's words, verbatim.
 *
 * No template, no preamble, no skill name. Whatever the user wrote — plain
 * prose, a slash command, a skill invocation — is what the side conversation
 * receives, so the plugin never becomes a second, worse prompt author.
 */
export function generatorMessage(requirement: string): string {
  return requirement.trim()
}

let current: HandoffRequest | undefined
let serial = 0
const listeners = new Set<() => void>()

/** Publish a request for the frame-wide dialog that answers it. */
export function requestHandoff(sessionId: string, requirement: string): void {
  serial += 1
  current = { sessionId, requirement, serial }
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
