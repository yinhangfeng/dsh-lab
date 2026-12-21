/**
 * Shared client store for the Session execution-node state.
 *
 * Mirrors the snapshot + listener + seat pattern of `directory-store.ts`: one
 * polled snapshot per Session is shared by every reader, the generation counter
 * drops stale responses, and a single in-flight request per Session prevents
 * overlapping polls. `invalidateAll()` lets write paths (such as saving a
 * workspace share) refresh readers instead of waiting for the next poll.
 */
import * as React from 'react'
import { hostUrl } from './directory-store.ts'
import { networkForkUrl, networkStateUrl, parseForkResult, parseNetworkState } from './network-model.ts'
import type { ForkResult, NetworkStateResponse } from '../network/types.js'

export const NETWORK_POLL_MS = 4000
/** Slower cadence while the Host reports the peer network as disabled. */
export const NETWORK_DISABLED_POLL_MS = 15000
const MAX_SEATS = 32

export type NetworkSnapshotStatus = 'loading' | 'ready' | 'hidden' | 'failed'

export interface NetworkSessionSnapshot {
  status: NetworkSnapshotStatus
  /** Last successful view; kept across a transient refresh failure. */
  view?: NetworkStateResponse | undefined
}

export interface NetworkSelectionResult {
  ok: boolean
  view?: NetworkStateResponse
  error?: string
}

export interface NetworkForkOutcome {
  ok: boolean
  result?: ForkResult
  error?: string
}

export interface NetworkStore {
  getSnapshot(sessionId: string): NetworkSessionSnapshot
  subscribe(sessionId: string, listener: () => void): () => void
  retain(sessionId: string): { value: NetworkSessionSnapshot; dispose(): void }
  refresh(sessionId: string): void
  invalidateAll(): void
  select(
    sessionId: string,
    payload: { mode: 'auto' } | { mode: 'fixed'; activeNode: string },
  ): Promise<NetworkSelectionResult>
  fork(sessionId: string, targetNode: string): Promise<NetworkForkOutcome>
  dispose(): void
  size(): number
}

export interface NetworkStoreOptions {
  fetch: (url: string, init?: RequestInit) => Promise<Response>
  document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'> | undefined
  pollMs?: number
  disabledPollMs?: number
  setTimeout?: typeof setTimeout
  clearTimeout?: typeof clearTimeout
  now?: () => number
}

interface Entry {
  sessionId: string
  value: NetworkSessionSnapshot
  users: number
  listeners: Set<() => void>
  generation: number
  touched: number
  timer?: ReturnType<typeof setTimeout> | undefined
  request?: AbortController | undefined
  pending: boolean
}

const EMPTY: NetworkSessionSnapshot = Object.freeze({ status: 'loading' })

export function createNetworkStore(options: NetworkStoreOptions): NetworkStore {
  const entries = new Map<string, Entry>()
  const doc = options.document
  const timer = options.setTimeout ?? setTimeout
  const clear = options.clearTimeout ?? clearTimeout
  const pollMs = options.pollMs ?? NETWORK_POLL_MS
  const disabledPollMs = options.disabledPollMs ?? NETWORK_DISABLED_POLL_MS
  let disposed = false
  const pageVisible = () => doc === undefined || doc.visibilityState !== 'hidden'
  const active = (entry: Entry) => !disposed && entry.users > 0 && pageVisible()

  const publish = (entry: Entry, value: NetworkSessionSnapshot): void => {
    if (entry.value.status === value.status && entry.value.view === value.view) return
    entry.value = value
    for (const listener of entry.listeners) listener()
  }

  const stop = (entry: Entry): void => {
    entry.generation += 1
    if (entry.timer !== undefined) clear(entry.timer)
    entry.timer = undefined
    entry.request?.abort()
    entry.request = undefined
    entry.pending = false
  }

  const entryFor = (sessionId: string, create: boolean): Entry | undefined => {
    let entry = entries.get(sessionId)
    if (entry || !create || disposed) return entry
    if (entries.size >= MAX_SEATS) {
      const victim = [...entries.values()]
        .filter((candidate) => candidate.users === 0 && candidate.listeners.size === 0)
        .sort((left, right) => left.touched - right.touched)[0]
      if (!victim) return undefined
      stop(victim)
      entries.delete(victim.sessionId)
    }
    entry = {
      sessionId,
      value: EMPTY,
      users: 0,
      listeners: new Set(),
      generation: 0,
      touched: options.now?.() ?? Date.now(),
      pending: false,
    }
    entries.set(sessionId, entry)
    return entry
  }

  const schedule = (entry: Entry): void => {
    if (!active(entry) || entry.timer !== undefined) return
    const delay = entry.value.view?.enabled === false ? disabledPollMs : pollMs
    entry.timer = timer(() => {
      entry.timer = undefined
      void poll(entry)
    }, delay)
  }

  const poll = async (entry: Entry, explicit = false): Promise<void> => {
    if (!active(entry)) return
    if (entry.request !== undefined) {
      // An explicit invalidation that arrives mid-flight runs right after this request;
      // a mere extra seat or a scheduled tick does not queue a redundant poll.
      if (explicit) entry.pending = true
      return
    }
    if (entry.timer !== undefined) clear(entry.timer)
    entry.timer = undefined
    const generation = entry.generation
    const controller = new AbortController()
    entry.request = controller
    try {
      const response = await options.fetch(networkStateUrl(entry.sessionId), {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      })
      if (!active(entry) || generation !== entry.generation) return
      if (response.status === 404) {
        publish(entry, { status: 'hidden', view: undefined })
        return
      }
      if (!response.ok) throw new Error('failed')
      const parsed = parseNetworkState(await response.json())
      if (!parsed) throw new Error('failed')
      if (!active(entry) || generation !== entry.generation) return
      publish(entry, { status: 'ready', view: parsed })
    } catch {
      if (!active(entry) || generation !== entry.generation || controller.signal.aborted) return
      publish(entry, { status: 'failed', view: entry.value.view })
    } finally {
      if (entry.request === controller) entry.request = undefined
      if (active(entry) && generation === entry.generation) {
        if (entry.pending) {
          entry.pending = false
          void poll(entry)
        } else schedule(entry)
      }
    }
  }

  const visibility = (): void => {
    for (const entry of entries.values()) {
      if (active(entry)) void poll(entry)
      else if (!pageVisible()) stop(entry)
    }
  }
  doc?.addEventListener('visibilitychange', visibility)

  const store: NetworkStore = {
    getSnapshot: (sessionId) => entries.get(sessionId)?.value ?? EMPTY,
    subscribe(sessionId, listener) {
      const entry = entryFor(sessionId, true)
      if (!entry) return () => undefined
      entry.listeners.add(listener)
      return () => {
        entry.listeners.delete(listener)
        entry.touched = options.now?.() ?? Date.now()
      }
    },
    retain(sessionId) {
      const entry = entryFor(sessionId, true)
      if (entry === undefined) return { value: EMPTY, dispose: () => undefined }
      entry.users += 1
      entry.touched = options.now?.() ?? Date.now()
      void poll(entry)
      let released = false
      return {
        value: entry.value,
        dispose() {
          if (released) return
          released = true
          entry.users -= 1
          entry.touched = options.now?.() ?? Date.now()
          if (entry.users === 0) stop(entry)
        },
      }
    },
    refresh(sessionId) {
      const entry = entries.get(sessionId)
      if (entry !== undefined && active(entry)) void poll(entry, true)
    },
    invalidateAll() {
      for (const entry of entries.values()) {
        if (active(entry)) void poll(entry, true)
      }
    },
    async select(sessionId, payload) {
      try {
        const response = await options.fetch(hostUrl('dev-kit/api/network'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ sessionId, ...payload }),
        })
        const body: unknown = await response.json().catch(() => undefined)
        if (!response.ok) return { ok: false, error: errorCodeOf(body, 'unavailable') }
        const parsed = parseNetworkState(body)
        if (!parsed) return { ok: false, error: 'invalid-response' }
        const entry = entries.get(sessionId)
        if (entry !== undefined) publish(entry, { status: 'ready', view: parsed })
        return { ok: true, view: parsed }
      } catch {
        return { ok: false, error: 'unavailable' }
      }
    },
    async fork(sessionId, targetNode) {
      try {
        const response = await options.fetch(networkForkUrl(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ sessionId, targetNode }),
        })
        const body: unknown = await response.json().catch(() => undefined)
        if (!response.ok) return { ok: false, error: errorCodeOf(body, 'unavailable') }
        const parsed = parseForkResult(body)
        if (!parsed) return { ok: false, error: 'invalid-response' }
        return { ok: true, result: parsed }
      } catch {
        return { ok: false, error: 'unavailable' }
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      doc?.removeEventListener('visibilitychange', visibility)
      for (const entry of entries.values()) {
        stop(entry)
        entry.listeners.clear()
      }
      entries.clear()
    },
    size: () => entries.size,
  }
  return store
}

function errorCodeOf(body: unknown, fallback: string): string {
  if (typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string') {
    return String((body as { error: string }).error)
  }
  return fallback
}

/** Subscribe a component to one Session's shared node state and lease its poll loop. */
export function useNetworkSession(store: NetworkStore, sessionId: string): NetworkSessionSnapshot {
  const snapshot = React.useSyncExternalStore(
    React.useCallback((listener) => store.subscribe(sessionId, listener), [store, sessionId]),
    React.useCallback(() => store.getSnapshot(sessionId), [store, sessionId]),
  )
  React.useEffect(() => {
    const retained = store.retain(sessionId)
    return () => retained.dispose()
  }, [store, sessionId])
  return snapshot
}

let sharedStore: NetworkStore | undefined

/** Lazily created browser-wide store shared by every network-aware component. */
export function sharedNetworkStore(): NetworkStore {
  sharedStore ??= createNetworkStore({ fetch: (url, init) => window.fetch(url, init), document: window.document })
  return sharedStore
}

/** Refresh every active network reader after a write that changes node/workspace mapping. */
export function invalidateNetworkState(): void {
  sharedStore?.invalidateAll()
}
