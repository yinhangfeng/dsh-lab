/**
 * Browser view of the Host-owned Session task states. The Host is authoritative:
 * this controller only mirrors it and forwards an explicit acknowledgement, so a
 * reload, another tab or a reopened Session shows the same marker.
 */
import type { SessionTaskState, SessionTaskStateListResponse } from '../../session-organization/task-state-types.ts'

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
  /** Report a live approval/input block for one Session. */
  readonly reportWaiting: (sessionId: string, waiting: boolean) => Promise<boolean>
  readonly dispose: () => void
}
const EMPTY: TaskStateSnapshot = Object.freeze({ status: 'idle', states: new Map<string, SessionTaskState>() })
const POLL_MS = 5_000

export function createTaskStateController(options: {
  readonly url: () => string
  readonly fetch: typeof fetch
  readonly document?: Pick<Document, 'visibilityState'>
}): TaskStateController {
  let snapshot = EMPTY
  let disposed = false
  let users = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let request: AbortController | undefined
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
    clearTimeout(timer)
    timer = undefined
    if (disposed || users === 0) return
    timer = setTimeout(() => {
      timer = undefined
      if (visible()) void load()
      else schedule()
    }, POLL_MS)
  }
  const load = async (): Promise<void> => {
    if (disposed) return
    request?.abort()
    const controller = new AbortController()
    request = controller
    try {
      const response = await options.fetch(options.url(), {
        credentials: 'same-origin',
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      })
      if (disposed || controller.signal.aborted) return
      if (!response.ok) {
        publish({ status: 'failed', states: snapshot.states })
        return
      }
      const body = (await response.json()) as SessionTaskStateListResponse
      if (disposed || controller.signal.aborted || request !== controller || !Array.isArray(body?.states)) return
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
      if (!disposed && !controller.signal.aborted && request === controller)
        publish({ status: 'failed', states: snapshot.states })
    } finally {
      if (request === controller) request = undefined
      schedule()
    }
  }
  const post = async (body: Record<string, unknown>, settle?: SessionTaskState): Promise<boolean> => {
    if (disposed) return false
    try {
      const response = await options.fetch(options.url(), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
      })
      if (disposed || !response.ok) return false
      // A GET begun before this accepted mutation can still be parsing its body.
      // Retire it before publishing the acknowledgement so it cannot resurrect a dot.
      request?.abort()
      request = undefined
      if (settle !== undefined && typeof body.sessionId === 'string') {
        const states = new Map(snapshot.states)
        states.set(body.sessionId, settle)
        publish({ status: 'ready', states })
      } else void load()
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
      users++
      if (users === 1) {
        publish({ status: 'loading', states: snapshot.states })
        void load()
      }
      return {
        dispose: () => {
          users = Math.max(0, users - 1)
          if (users === 0) {
            clearTimeout(timer)
            timer = undefined
            request?.abort()
          }
        },
      }
    },
    refresh: () => void load(),
    acknowledge: (sessionId) => post({ action: 'ack', sessionId }, 'idle'),
    view: (sessionId) => post({ action: 'view', sessionId }),
    reportWaiting: (sessionId, waiting) => post({ action: 'live', sessionId, waiting }),
    dispose: () => {
      disposed = true
      users = 0
      clearTimeout(timer)
      timer = undefined
      request?.abort()
      listeners.clear()
      snapshot = EMPTY
    },
  }
}
