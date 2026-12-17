import * as React from 'react'
import { hostUrl, readSnapshotBody } from './directory-store.ts'
import type { ClientSnapshot } from './directory-types.ts'
import { validSnapshot } from './directory-validation.ts'

export interface PickerDirectoriesState {
  status: 'idle' | 'loading' | 'ready' | 'unavailable' | 'failed'
  snapshot: ClientSnapshot | undefined
}

interface SessionState extends PickerDirectoriesState {
  sessionId: string
}

/** A picker-owned, one-shot detail read. It never leases the shared polling/Git store. */
export function usePickerDirectories(
  sessionId: string,
  enabled: boolean,
): PickerDirectoriesState & { retry: () => void } {
  const [state, setState] = React.useState<SessionState>({ sessionId, status: 'idle', snapshot: undefined }),
    [retryVersion, setRetryVersion] = React.useState(0),
    generation = React.useRef(0),
    active = React.useRef<{ sessionId: string; controller: AbortController }>()

  // A committed close/Session change must abort before a pending body can settle after paint.
  React.useLayoutEffect(() => {
    const requestGeneration = ++generation.current
    const retained = (current: SessionState) => (current.sessionId === sessionId ? current.snapshot : undefined)
    if (!enabled) {
      setState((current) => ({ sessionId, status: 'idle', snapshot: retained(current) }))
      return
    }
    const controller = new AbortController()
    active.current = { sessionId, controller }
    const current = () => generation.current === requestGeneration && !controller.signal.aborted
    setState((previous) => ({ sessionId, status: 'loading', snapshot: retained(previous) }))
    void (async () => {
      try {
        const url = new URL(hostUrl('dev-kit/api/directories'))
        url.searchParams.set('sessionId', sessionId)
        // Opening reuses the Host's cached reading; an explicit retry demands Git.
        if (retryVersion > 0) url.searchParams.set('git', '1')
        const response = await window.fetch(url.href, {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          signal: controller.signal,
        })
        if (!current()) return
        if (!response.ok) {
          setState((previous) => ({
            sessionId,
            status: [503, 404, 403].includes(response.status) ? 'unavailable' : 'failed',
            snapshot: retained(previous),
          }))
          return
        }
        const body = await readSnapshotBody(response)
        if (!current()) return
        const snapshot: unknown = JSON.parse(body)
        if (!validSnapshot(snapshot, sessionId)) throw new Error('invalid-snapshot')
        setState((previous) => {
          const old = retained(previous)
          return {
            sessionId,
            status: 'ready',
            snapshot: old?.revision === snapshot.revision ? old : snapshot,
          }
        })
      } catch {
        if (current()) setState((previous) => ({ sessionId, status: 'failed', snapshot: retained(previous) }))
      }
    })()
    return () => {
      ++generation.current
      active.current = undefined
      controller.abort()
    }
  }, [sessionId, enabled, retryVersion])

  const retry = React.useCallback(() => {
    if (!enabled || active.current?.sessionId !== sessionId || active.current.controller.signal.aborted) return
    setRetryVersion((version) => version + 1)
  }, [sessionId, enabled])
  const snapshot = state.sessionId === sessionId ? state.snapshot : undefined
  return {
    status: !enabled ? 'idle' : state.sessionId === sessionId ? state.status : 'loading',
    snapshot,
    retry,
  }
}
