/**
 * Host-owned per-Session task state: running, waiting for a human, finished but
 * unviewed, finished and viewed but unacknowledged, or idle. Opening a Session
 * moves `unviewed` to `unacknowledged`; only the explicit acknowledgement clears
 * the outstanding marker, so opening no longer silently drops it.
 *
 * Whether a turn that ends counts as already seen is decided once, at that moment,
 * from the browser's engagement claim: the Session is engaged when the reader has
 * acted in it while the page was in front (a click, a key, a scroll, a pointer
 * move). A browser that was hidden, blurred or closed claims nothing, so the turn
 * stays `unviewed` and the reminder is still there when the reader comes back.
 */
import { randomUUID } from 'node:crypto'
import type { KvUnit, KvUnitDescriptor } from '@deepseek-ai/dsh-storage'
import { ORGANIZATION_ROUTE, validOrganizationId } from './types.js'
import type { SessionTaskState, SessionTaskStateDTO } from './task-state-types.js'

export type { SessionTaskState, SessionTaskStateDTO, SessionTaskStateListResponse } from './task-state-types.js'
interface SessionTaskStateRecord extends SessionTaskStateDTO {
  readonly schemaVersion: 1
  readonly revision: string
}
export const ORGANIZATION_STATE_ROUTE = `${ORGANIZATION_ROUTE}/states`
export const ORGANIZATION_STATE_PATHS = Object.freeze([
  Object.freeze({ kind: 'exact' as const, path: ORGANIZATION_STATE_ROUTE }),
  Object.freeze({ kind: 'prefix' as const, path: `${ORGANIZATION_STATE_ROUTE}/` }),
])
export const ORGANIZATION_STATE_DESCRIPTOR: KvUnitDescriptor = Object.freeze({
  name: 'dev_kit_session_task_states',
  version: 1,
  tables: ['states'],
  hasGlobal: false,
  layout: 'per-record',
})
export const ORGANIZATION_STATE_LIMITS = Object.freeze({
  states: 20_000,
  recordBytes: 512,
  /** An idle marker older than this is dropped at load; every other state always survives. */
  idleRetentionMs: 30 * 24 * 60 * 60 * 1000,
  /**
   * How long an engagement claim survives without a refresh. The browser renews it on
   * every visible poll, so only a browser that stopped reporting (closed, crashed, hidden)
   * ages out — and it ages out into "nobody was reading", which keeps the reminder.
   */
  engagementTtlMs: 30_000,
})
export class SessionTaskStateError extends Error {
  constructor(readonly code: 'invalid-request' | 'capacity' | 'unavailable' | 'cancelled') {
    super(`session-task-state:${code}`)
  }
}
const STATES: readonly SessionTaskState[] = ['running', 'waiting', 'unviewed', 'unacknowledged', 'idle']
const integer = (value: unknown): value is number => Number.isSafeInteger(value)
const key = (sessionId: string): string => sessionId
function validRecord(value: unknown): value is SessionTaskStateRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    record.schemaVersion === 1 &&
    typeof record.revision === 'string' &&
    typeof record.sessionId === 'string' &&
    validOrganizationId(record.sessionId) &&
    typeof record.state === 'string' &&
    (STATES as readonly string[]).includes(record.state) &&
    integer(record.updatedAt) &&
    record.updatedAt >= 0
  )
}
/** Serialized single-writer store: one queue owns every read-modify-write. */
export class SessionTaskStateStore {
  private readonly records = new Map<string, SessionTaskStateRecord>()
  /**
   * The Session a reader is currently engaged with: the main view holds it *and* the human
   * has acted in it while the page was in front. A turn that ends here is already seen.
   */
  private engaged: string | null = null
  /** When that claim was last renewed; an unrenewed claim stops counting. */
  private engagedAt = 0
  private queue: Promise<void> = Promise.resolve()
  private ready = false
  private closed = false
  constructor(
    private readonly unit: KvUnit,
    private readonly options: { readonly now?: () => number } = {},
  ) {}
  private time(): number {
    const value = this.options.now?.() ?? Date.now()
    if (!integer(value)) throw new SessionTaskStateError('invalid-request')
    return value
  }
  private current(check: () => boolean): void {
    if (!check()) throw new SessionTaskStateError('cancelled')
  }
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new SessionTaskStateError('unavailable'))
    const run = this.queue.then(async () => {
      if (this.closed || !this.ready) throw new SessionTaskStateError('unavailable')
      return operation()
    })
    this.queue = run.then(
      () => {},
      () => {},
    )
    return run
  }
  async load(): Promise<void> {
    const loaded = await this.unit.loadAll()
    const cutoff = this.time() - ORGANIZATION_STATE_LIMITS.idleRetentionMs
    for (const value of Object.values(loaded.tables.states ?? {})) {
      if (!validRecord(value)) continue
      // Expired idle markers carry no information; other states are never dropped.
      if (value.state === 'idle' && value.updatedAt < cutoff) {
        await this.unit.deleteRecord('states', key(value.sessionId))
        continue
      }
      // No turn survives a Host restart, so a `running` record is stale by definition:
      // demote it instead of leaving a spinner on a Session that is doing nothing.
      const record = value.state === 'running' ? { ...value, state: 'idle' as const } : value
      this.records.set(value.sessionId, record)
    }
    this.ready = true
  }
  list(): readonly SessionTaskStateDTO[] {
    return Object.freeze(
      [...this.records.values()]
        .sort((left, right) => left.sessionId.localeCompare(right.sessionId))
        .map((record) =>
          Object.freeze({ sessionId: record.sessionId, state: record.state, updatedAt: record.updatedAt }),
        ),
    )
  }
  /** Set a state the Host itself observed (a turn boundary). */
  observe(sessionId: string, state: SessionTaskState, isCurrent: () => boolean = () => true): Promise<void> {
    return this.set(sessionId, () => state, isCurrent)
  }
  /**
   * A turn finished. If the reader was engaged with this Session at that moment the result
   * was on screen while they were there, so only the explicit acknowledgement is missing;
   * otherwise it stays `unviewed` and waits for them.
   */
  turnEnded(sessionId: string, isCurrent: () => boolean = () => true): Promise<void> {
    // Read the claim here, not inside the queued write: the queue may be busy behind an
    // earlier operation, and a claim that arrives while this write waits belongs to a reader
    // who was not there when the turn ended. Deciding late would record a real reminder as
    // already seen — the one direction this state must never fail in.
    const seen = this.engagedNow() === sessionId
    return this.set(sessionId, () => (seen ? 'unacknowledged' : 'unviewed'), isCurrent)
  }
  /** Opening a Session: `unviewed` becomes `unacknowledged`. Any other state is untouched. */
  view(sessionId: string, isCurrent: () => boolean = () => true): Promise<void> {
    return this.set(
      sessionId,
      (previous) => (previous === 'unviewed' ? 'unacknowledged' : (previous ?? 'idle')),
      isCurrent,
    )
  }
  /**
   * The browser's engagement claim: which Session the reader is in front of, or none.
   *
   * This only records the claim; it never changes a Session's state. Turning a reminder
   * into "seen" is the reader's own act (leaving the Session, acting in it), and doing it
   * here would clear the marker the moment the page came back to the foreground — before
   * anyone had a chance to see it.
   */
  engage(sessionId: string | null, isCurrent: () => boolean = () => true): Promise<void> {
    if (this.closed) return Promise.reject(new SessionTaskStateError('unavailable'))
    if (!isCurrent()) return Promise.reject(new SessionTaskStateError('cancelled'))
    if (sessionId !== null && !validOrganizationId(sessionId))
      return Promise.reject(new SessionTaskStateError('invalid-request'))
    this.engaged = sessionId
    this.engagedAt = this.time()
    return Promise.resolve()
  }
  /** The Session a reader is engaged with right now; an unrenewed claim has lapsed. */
  private engagedNow(): string | null {
    if (this.engaged === null) return null
    return this.time() - this.engagedAt <= ORGANIZATION_STATE_LIMITS.engagementTtlMs ? this.engaged : null
  }
  /** Live observation from the browser: blocked on approval/input, or unblocked again. */
  live(sessionId: string, waiting: boolean, isCurrent: () => boolean = () => true): Promise<void> {
    return this.set(
      sessionId,
      (previous) => {
        // Browser snapshots and their POSTs can lag a Host turn/end. A new
        // Host turn/start resets the state; live reports never demote a completion.
        if (previous === 'unviewed' || previous === 'unacknowledged') return previous
        return waiting ? 'waiting' : previous === 'waiting' ? 'running' : (previous ?? 'idle')
      },
      isCurrent,
    )
  }
  /** The explicit done action: any outstanding state becomes `idle`. */
  acknowledge(sessionId: string, isCurrent: () => boolean = () => true): Promise<SessionTaskStateDTO> {
    return this.enqueue(async () => {
      this.current(isCurrent)
      if (!validOrganizationId(sessionId)) throw new SessionTaskStateError('invalid-request')
      const previous = this.records.get(sessionId)
      if (previous?.state === 'idle') return Object.freeze({ ...previous })
      const next = {
        sessionId,
        state: 'idle' as const,
        updatedAt: this.time(),
        schemaVersion: 1 as const,
        revision: randomUUID(),
      }
      await this.write(next, isCurrent)
      return Object.freeze({ sessionId: next.sessionId, state: next.state, updatedAt: next.updatedAt })
    })
  }
  private set(
    sessionId: string,
    next: (previous: SessionTaskState | undefined) => SessionTaskState,
    isCurrent: () => boolean,
  ): Promise<void> {
    return this.enqueue(async () => {
      this.current(isCurrent)
      if (!validOrganizationId(sessionId)) throw new SessionTaskStateError('invalid-request')
      const previous = this.records.get(sessionId)?.state
      const state = next(previous)
      if (!STATES.includes(state)) throw new SessionTaskStateError('invalid-request')
      if (previous === state) return
      await this.write(
        { sessionId, state, updatedAt: this.time(), schemaVersion: 1, revision: randomUUID() },
        isCurrent,
      )
    })
  }
  private async write(record: SessionTaskStateRecord, isCurrent: () => boolean): Promise<void> {
    if (!this.records.has(record.sessionId) && this.records.size >= ORGANIZATION_STATE_LIMITS.states)
      throw new SessionTaskStateError('capacity')
    this.current(isCurrent)
    await this.unit.putRecord('states', key(record.sessionId), record)
    this.records.set(record.sessionId, record)
  }
  close(): Promise<void> {
    if (this.closed) return this.queue
    this.closed = true
    return this.queue.then(() => this.unit.close())
  }
}
