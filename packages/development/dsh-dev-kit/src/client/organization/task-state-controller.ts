/**
 * Browser view of the Host-owned Session task states. The Host is authoritative:
 * this controller only mirrors it and forwards an explicit acknowledgement, so a
 * reload, another tab or a reopened Session shows the same marker.
 */
import {
  ENGAGED_HEADER,
  type SessionTaskState,
  type SessionTaskStateListResponse,
} from '../../session-organization/task-state-types.ts'

/** The base route has no trailing slash, so a relative URL would replace its last segment. */
export const organizationStateUrl = (base: URL | string): string => {
  const url = new URL(base)
  url.pathname = `${url.pathname.replace(/\/+$/u, '')}/states`
  return url.href
}
export interface TaskStateSnapshot {
  readonly status: 'idle' | 'loading' | 'ready' | 'failed'
  readonly states: ReadonlyMap<string, SessionTaskState>
}
export interface TaskStateController {
  readonly getSnapshot: () => TaskStateSnapshot
  readonly subscribe: (listener: () => void) => () => void
  /** Keep polling while the owning view is mounted and visible. */
  readonly retain: () => { readonly dispose: () => void }
  readonly refresh: () => void
  readonly acknowledge: (sessionId: string) => Promise<boolean>
  /** Opening a Session: `unviewed` becomes `unacknowledged` on the Host. */
  readonly view: (sessionId: string) => Promise<boolean>
  /**
   * Claims (or drops) the engagement the Host reads when a turn ends. Renewed by every
   * visible poll, so a closed or hidden page stops counting without having to say so.
   */
  readonly engage: (sessionId: string | null) => Promise<boolean>
  /** Report a live approval/input block for one Session. */
  readonly reportWaiting: (sessionId: string, waiting: boolean) => Promise<boolean>
  readonly dispose: () => void
}
const EMPTY: TaskStateSnapshot = Object.freeze({ status: 'idle', states: new Map<string, SessionTaskState>() })
const POLL_MS = 5_000
/**
 * How long a claim keeps being renewed without a fresh act. Polling alone is not evidence
 * that anyone is at the desk, so a page left in front of an empty chair stops claiming after
 * this — and a turn that ends then is reported unseen, which is the honest answer.
 */
export const ENGAGEMENT_IDLE_MS = 10 * 60 * 1000
/** Includes body parsing: a suspended mobile request must not own the poll forever. */
const REQUEST_TIMEOUT_MS = 10_000

export function createTaskStateController(options: {
  readonly url: () => string
  readonly fetch: typeof fetch
  readonly document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>
}): TaskStateController {
  let snapshot = EMPTY
  let disposed = false
  let users = 0
  /** The engagement claim this browser currently makes; renewed on every visible poll. */
  let engaged: string | null = null
  /** When the reader last acted in that Session; an old act stops counting as presence. */
  let engagedAt = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let request: { readonly controller: AbortController; readonly deadline: ReturnType<typeof setTimeout> } | undefined
  const claimHeader = (): Record<string, string> =>
    engaged !== null && Date.now() - engagedAt <= ENGAGEMENT_IDLE_MS ? { [ENGAGED_HEADER]: engaged } : {}
  const stopTimer = (): void => {
    clearTimeout(timer)
    timer = undefined
  }
  const stopRequest = (): void => {
    const previous = request
    request = undefined
    if (!previous) return
    clearTimeout(previous.deadline)
    previous.controller.abort()
  }
  const listeners = new Set<() => void>()
  const publish = (next: TaskStateSnapshot): void => {
    if (
      snapshot.status === next.status &&
      snapshot.states.size === next.states.size &&
      [...next.states].every(([id, state]) => snapshot.states.get(id) === state)
    )
      return
    snapshot = Object.freeze(next)
    for (const listener of listeners) listener()
  }
  const visible = () => !options.document || options.document.visibilityState === 'visible'
  const schedule = (): void => {
    stopTimer()
    if (disposed || users === 0 || !visible()) return
    timer = setTimeout(() => {
      timer = undefined
      void load()
    }, POLL_MS)
  }
  const load = async (): Promise<void> => {
    if (disposed || !visible()) return
    stopTimer()
    stopRequest()
    const controller = new AbortController()
    const current = {
      controller,
      deadline: setTimeout(() => {
        if (request !== current) return
        stopRequest()
        publish({ status: 'failed', states: snapshot.states })
        // Schedule independently of fetch's settlement: abort is not a promise deadline.
        schedule()
      }, REQUEST_TIMEOUT_MS),
    }
    request = current
    const valid = () => !disposed && !controller.signal.aborted && request === current
    try {
      const response = await options.fetch(options.url(), {
        credentials: 'same-origin',
        signal: controller.signal,
        // Only a positive claim is sent: an idle tab must not cancel another tab's claim.
        headers: { Accept: 'application/json', ...claimHeader() },
      })
      if (!valid()) return
      if (!response.ok) {
        publish({ status: 'failed', states: snapshot.states })
        return
      }
      const body = (await response.json()) as SessionTaskStateListResponse
      if (!valid() || !Array.isArray(body?.states)) return
      const states = new Map<string, SessionTaskState>()
      for (const entry of body.states)
        if (
          entry &&
          typeof entry.sessionId === 'string' &&
          (entry.state === 'running' ||
            entry.state === 'waiting' ||
            entry.state === 'unviewed' ||
            entry.state === 'unacknowledged' ||
            entry.state === 'idle')
        )
          states.set(entry.sessionId, entry.state)
      publish({ status: 'ready', states })
    } catch {
      if (valid()) publish({ status: 'failed', states: snapshot.states })
    } finally {
      if (request === current) {
        clearTimeout(current.deadline)
        request = undefined
        schedule()
      }
    }
  }
  const visibility = (): void => {
    if (visible()) {
      if (users > 0) void load()
    } else {
      stopTimer()
      stopRequest()
    }
  }
  const post = async (body: Record<string, unknown>, settle?: SessionTaskState): Promise<boolean> => {
    if (disposed) return false
    try {
      const response = await options.fetch(options.url(), {
        method: 'POST',
        credentials: 'same-origin',
        // A claim dropped from `pagehide` is the one write that has to survive the page
        // going away; without `keepalive` the browser routinely cancels it.
        keepalive: true,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
      })
      if (disposed || !response.ok) return false
      // A GET begun before this accepted mutation can still be parsing its body.
      // Retire it before publishing the acknowledgement so it cannot resurrect a dot.
      stopRequest()
      if (settle !== undefined && typeof body.sessionId === 'string') {
        const states = new Map(snapshot.states)
        states.set(body.sessionId, settle)
        publish({ status: 'ready', states })
        schedule()
      } else if (users > 0) void load()
      return true
    } catch {
      return false
    }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    retain: () => {
      if (disposed) return { dispose: () => {} }
      let released = false
      users++
      if (users === 1) {
        options.document?.addEventListener('visibilitychange', visibility)
        publish({ status: 'loading', states: snapshot.states })
        void load()
      }
      return {
        dispose: () => {
          if (released || disposed) return
          released = true
          users--
          if (users === 0) {
            options.document?.removeEventListener('visibilitychange', visibility)
            stopTimer()
            stopRequest()
          }
        },
      }
    },
    refresh: () => void load(),
    acknowledge: (sessionId) => post({ action: 'ack', sessionId }, 'idle'),
    view: (sessionId) => post({ action: 'view', sessionId }),
    engage: (sessionId) => {
      // Remembered first, so a poll that lands mid-flight already carries the new claim.
      // Every act refreshes the claim's age; only a change of Session is worth a request.
      const changed = engaged !== sessionId
      engaged = sessionId
      engagedAt = Date.now()
      return changed ? post({ action: 'engage', sessionId }) : Promise.resolve(true)
    },
    reportWaiting: (sessionId, waiting) => post({ action: 'live', sessionId, waiting }),
    dispose: () => {
      disposed = true
      engaged = null
      engagedAt = 0
      if (users > 0) options.document?.removeEventListener('visibilitychange', visibility)
      users = 0
      stopTimer()
      stopRequest()
      listeners.clear()
      snapshot = EMPTY
    },
  }
}
