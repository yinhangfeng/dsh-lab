/**
 * Session UI status, read from the Host instead of imported.
 *
 * `uiSession.sessionStatus` is a live Host service on every Host line we support, but
 * newer Hosts stopped publishing its TypeScript surface: `SessionStatus`,
 * `SessionStatusSnapshot`, `UseSessionStatus` and the `useSessionStatus` standard prop
 * are gone from the shipped types while the runtime object and its own consumers (the
 * official workspace list reads `completionUnread` from it) still use it. Declaring the
 * shape here keeps one implementation serving both Host lines and keeps the read
 * anchored to the same service the official list renders with.
 *
 * Only the facts this plugin reads are declared. `completionFailed` is included because
 * the official list distinguishes it from `completionUnread` on the same object.
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'

/** Independent UI status facts for one Session identity. */
export interface SessionStatusFacts {
  /** Latest known running state; absent until a baseline or event establishes it. */
  readonly running?: boolean
  /** Highest-precedence domain request currently awaiting user interaction. */
  readonly pendingInteraction?: unknown
  /** Whether an observed stop outside the main view still needs acknowledgement. */
  readonly completionUnread?: boolean
  /** Whether the last observed stop ended in a failure the user has not seen. */
  readonly completionFailed?: boolean
}

/** Current UI status indexed by Session identity. */
export type SessionStatusSnapshot = ReadonlyMap<SessionId, SessionStatusFacts>

/** Selector hook over the status snapshot, matching the Host's former `useSessionStatus`. */
export type SessionStatusSelector = <Selected>(selector: (value: SessionStatusSnapshot) => Selected) => Selected

const EMPTY: SessionStatusSnapshot = new Map()

/** Read the live status observable; absent only when the Host exposes no such service. */
export function sessionStatusSourceOf(ctx: unknown): HostObservable<SessionStatusSnapshot> | undefined {
  // `uiSession` is declared in this bundle's `dsh.client.inject`, so the service is present.
  // The read stays guarded anyway: cordis resolves services through a proxy that throws for a
  // property it did not inject, and this source is optional — a Host without it must yield
  // "no source", never take the client store down.
  try {
    const service = (ctx as { uiSession?: { sessionStatus?: HostObservable<SessionStatusSnapshot> } }).uiSession
    return service?.sessionStatus
  } catch {
    return undefined
  }
}

/** Snapshot source that reports an empty map when the Host has no status service. */
export function sessionStatusObservable(
  source: HostObservable<SessionStatusSnapshot> | undefined,
): HostObservable<SessionStatusSnapshot> {
  if (source !== undefined) return source
  return { getSnapshot: () => EMPTY, subscribe: () => () => {} }
}
