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
  // On DSH 0.3.0-rc.x the status service is the dotted Cordis sub-service
  // `uiSession.sessionStatus`. Reading it off `ctx.uiSession` throws
  // "cannot get property ... without inject" unless the plugin injects that exact
  // dotted name, so resolve it through `ctx.get()` first: that reaches the same
  // service without adding a dependency on a Host that does not provide it.
  // Older Hosts exposed it as an own property on `uiSession`, kept as a fallback.
  const holder = ctx as {
    get?: (name: string) => unknown
    uiSession?: { sessionStatus?: HostObservable<SessionStatusSnapshot> }
  }
  try {
    const direct = holder.get?.('uiSession.sessionStatus')
    if (
      typeof direct === 'object' &&
      direct !== null &&
      typeof (direct as HostObservable<SessionStatusSnapshot>).getSnapshot === 'function' &&
      typeof (direct as HostObservable<SessionStatusSnapshot>).subscribe === 'function'
    )
      return direct as HostObservable<SessionStatusSnapshot>
  } catch {
    // A context without `ctx.get` or a Host without the dotted service falls back below.
  }
  try {
    const service = holder.uiSession?.sessionStatus
    return typeof service?.getSnapshot === 'function' && typeof service?.subscribe === 'function' ? service : undefined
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
