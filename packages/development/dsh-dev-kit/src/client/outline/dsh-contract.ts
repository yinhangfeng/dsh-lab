/**
 * rc.5 host contract adapter (structural types only).
 *
 * The upstream plugin was written against DSH 0.1.x, whose ConversationSnapshot
 * carried `nodes`/`partial` directly. rc.5 keeps that data under the Chat view
 * target's `legacy` slice and publishes it through
 * `ctx.uiConversation.binding(sessionId).target('chat')`.
 *
 * Everything here is deliberately structural: this package carries no
 * @deepseek-ai type dependency, so the client half builds and unit-tests
 * without the Host's private type packages.
 */

/** One observable source as the client store exposes it. */
export interface ObservableLike<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/** A user-message content block: rc.5 tags these by `type` (`text`, `image`, ...). */
export interface ContentBlockLike {
  readonly type: string
  readonly text?: string
}

/** An assistant-message block: rc.5 tags these by `kind` (`text`, `reasoning`, ...). */
export interface TextBlockLike {
  readonly kind: string
  readonly text?: string
}

/** Message node kinds this plugin reads; everything else is ignored. */
export interface MessageNodeLike {
  readonly kind: string
  /** Durable event seq; what places the node inside the loaded window. */
  readonly seq?: number
  readonly content?: readonly ContentBlockLike[]
  readonly blocks?: readonly TextBlockLike[]
}

/** Pre-0.2 conversation slice that rc.5 still publishes under `chat.legacy`. */
export interface ChatLegacySliceLike {
  readonly nodes?: readonly MessageNodeLike[]
  readonly partial?: { readonly blocks?: readonly TextBlockLike[] } | null
}

/** The `chat` view target snapshot, narrowed to what the outline reads. */
export interface ChatSnapshotLike {
  readonly legacy?: ChatLegacySliceLike
}

/** Minimal face of `ctx.uiConversation`. */
export interface UiConversationLike {
  binding(source: unknown): { target(name: string): ObservableLike<ChatSnapshotLike | undefined> }
}

/** The lifecycle fields the history pager reads off one Session snapshot. */
export interface SessionHistorySnapshotLike {
  /** Older events remain outside the loaded window. */
  readonly hasMore: boolean
  /** A page is already loading, including a Turn jump. */
  readonly loadingOlder: boolean
}

/**
 * The Session's history window: the Chat target only ever holds the loaded
 * window, so the outline can reach older messages only through this face.
 */
export interface SessionHistoryLike extends ObservableLike<SessionHistorySnapshotLike> {
  /**
   * Extend the window by one older page.
   * @param options - `deferConsumption` keeps the page unpublished until the
   * caller consumes it; omitted publishes on completion.
   * @returns completion; failures are also reported by the snapshot.
   */
  loadOlder(options?: { deferConsumption?: boolean }): Promise<void>
  /**
   * Page the window back until it covers one event seq — the turn-jump loader.
   * Absent on an older Host, which leaves an unloaded row unlocatable.
   * @param seq - the target turn's `turn/start` seq.
   * @returns completion once covered, exhausted, superseded, or failed soft.
   */
  loadThrough?(seq: number): Promise<void>
}

/**
 * One turn of the whole-session `turnOutline` projection.
 *
 * The Host folds it over the entire log, so it names turns whose events the
 * client has never loaded; `seq` is what pages a window back to that turn.
 */
export interface TurnOutlineEntryLike {
  /** Host-assigned turn number. */
  readonly turn: number
  /** The turn's `turn/start` seq. */
  readonly seq: number
  /** Bounded first-human-prompt preview; `''` until one lands. */
  readonly prompt: string
  /** Bounded final-response preview; `''` until the turn settles. */
  readonly response: string
}

/** Projection key carrying the whole-session turn outline. */
export const TURN_OUTLINE_KEY = 'turnOutline'

/**
 * Read the `turnOutline` projection value as wire data.
 *
 * `turn` and `seq` are load-bearing — a mark cannot exist or be reached without
 * them — so a malformed entry is dropped; the previews degrade to `''`.
 * @param value - whatever `useProjection('turnOutline')` returned.
 * @returns every usable entry, in the Host's ascending turn order.
 */
export function readTurnOutline(value: unknown): readonly TurnOutlineEntryLike[] {
  if (!Array.isArray(value)) return []
  const entries: TurnOutlineEntryLike[] = []
  for (const item of value as readonly unknown[]) {
    if (item === null || typeof item !== 'object') continue
    const entry = item as { turn?: unknown; seq?: unknown; prompt?: unknown; response?: unknown }
    const { turn, seq } = entry
    if (typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 0) continue
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) continue
    entries.push({
      turn,
      seq,
      prompt: typeof entry.prompt === 'string' ? entry.prompt : '',
      response: typeof entry.response === 'string' ? entry.response : '',
    })
  }
  return entries
}

/**
 * The turn one event seq belongs to.
 * @param entries - the whole-session outline, ascending by turn.
 * @param seq - an event seq from the loaded window.
 * @returns the owning turn, or undefined when the seq predates every entry.
 */
export function turnOfSeq(entries: readonly TurnOutlineEntryLike[], seq: number): number | undefined {
  let low = 0
  let high = entries.length - 1
  let found: number | undefined
  while (low <= high) {
    const mid = (low + high) >> 1
    const entry = entries[mid]
    if (entry === undefined) break
    if (entry.seq <= seq) {
      found = entry.turn
      low = mid + 1
    } else high = mid - 1
  }
  return found
}

/** Minimal face of `ctx.sessions` (the Client Session object layer). */
export interface SessionsLike {
  /**
   * Borrow one already-retained Session.
   * @param id - Session identity.
   * @returns the live binding, or undefined without a retained generation.
   */
  binding(id: string): { readonly session: SessionHistoryLike } | undefined
}

/**
 * Resolve the live history window for one Session.
 * @param sessions - the injected Client session service.
 * @param sessionId - current Session identity.
 * @returns the Session face, or undefined while no binding is retained.
 */
export function sessionHistory(
  sessions: SessionsLike | undefined,
  sessionId: string | undefined,
): SessionHistoryLike | undefined {
  if (sessions === undefined || sessionId === undefined) return undefined
  try {
    return sessions.binding(sessionId)?.session
  } catch {
    // A retired Session generation is a normal race, not an error.
    return undefined
  }
}

/**
 * Resolve the live Chat snapshot source for one Session.
 * @param uiConversation - the injected `uiConversation` service.
 * @param sessionId - current Session identity.
 * @returns the observable source, or undefined when no binding exists yet.
 */
export function chatSource(
  uiConversation: UiConversationLike | undefined,
  sessionId: string | undefined,
): ObservableLike<ChatSnapshotLike | undefined> | undefined {
  if (uiConversation === undefined || sessionId === undefined) return undefined
  try {
    return uiConversation.binding(sessionId).target('chat')
  } catch {
    // An unknown or retired Session binding is a normal race, not an error.
    return undefined
  }
}

/** The legacy slice, or an empty one before the Chat target materializes. */
export function legacyOf(snapshot: ChatSnapshotLike | undefined): ChatLegacySliceLike {
  return snapshot?.legacy ?? {}
}
