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
import {
  networkDiagnosticsUrl,
  networkEventsUrl,
  networkForkUrl,
  networkStateUrl,
  parseForkResult,
  parseNetworkDiagnostics,
  parseNetworkState,
} from './network-model.ts'
import type { ForkResult, NetworkDiagnostics, NetworkStateResponse } from '../network/types.js'

export const NETWORK_POLL_MS = 4000
/** Slower cadence while the Host reports the peer network as disabled. */
export const NETWORK_DISABLED_POLL_MS = 15000
/** Owner diagnostics cadence while the settings page is visible and the network enabled. */
export const NETWORK_DIAGNOSTICS_POLL_MS = 3000
const MAX_SEATS = 32

export type NetworkDiagnosticsStatus = 'idle' | 'loading' | 'ready' | 'failed'

export interface NetworkDiagnosticsSnapshot {
  status: NetworkDiagnosticsStatus
  diagnostics?: NetworkDiagnostics | undefined
  error?: string | undefined
}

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
    payload: { mode: 'auto'; activeNode?: string } | { mode: 'fixed'; activeNode: string },
  ): Promise<NetworkSelectionResult>
  fork(sessionId: string, targetNode: string): Promise<NetworkForkOutcome>
  getDiagnosticsSnapshot(): NetworkDiagnosticsSnapshot
  subscribeDiagnostics(listener: () => void): () => void
  retainDiagnostics(pollEnabled: boolean): { dispose(): void }
  refreshDiagnostics(): void
  dispose(): void
  size(): number
}

/** Minimal EventSource face used for Server-Sent Events; tests can inject a fake. */
export interface NetworkEventSource {
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void
  close(): void
}

export interface NetworkStoreOptions {
  fetch: (url: string, init?: RequestInit) => Promise<Response>
  document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'> | undefined
  /** EventSource factory; defaults to the browser global when available, otherwise polling. */
  createEventSource?: ((url: string) => NetworkEventSource | undefined) | undefined
  pollMs?: number
  disabledPollMs?: number
  diagnosticsPollMs?: number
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
  events?: NetworkEventSource | undefined
  eventProbe: boolean
  pending: boolean
}

const EMPTY: NetworkSessionSnapshot = Object.freeze({ status: 'loading' })
const EMPTY_DIAGNOSTICS: NetworkDiagnosticsSnapshot = Object.freeze({ status: 'idle' })

interface DiagnosticsState {
  users: number
  pollers: number
  listeners: Set<() => void>
  value: NetworkDiagnosticsSnapshot
  generation: number
  timer?: ReturnType<typeof setTimeout> | undefined
  request?: AbortController | undefined
  pending: boolean
}

export function createNetworkStore(options: NetworkStoreOptions): NetworkStore {
  const entries = new Map<string, Entry>()
  const doc = options.document
  const timer = options.setTimeout ?? setTimeout
  const clear = options.clearTimeout ?? clearTimeout
  const pollMs = options.pollMs ?? NETWORK_POLL_MS
  const disabledPollMs = options.disabledPollMs ?? NETWORK_DISABLED_POLL_MS
  const createEventSource =
    options.createEventSource ??
    ((url: string) => {
      const ctor = (globalThis as { EventSource?: new (url: string) => NetworkEventSource }).EventSource
      if (typeof ctor !== 'function') return undefined
      try {
        return new ctor(url)
      } catch {
        return undefined
      }
    })
  let disposed = false
  const pageVisible = () => doc === undefined || doc.visibilityState !== 'hidden'
  const active = (entry: Entry) => !disposed && entry.users > 0 && pageVisible()

  const publish = (entry: Entry, value: NetworkSessionSnapshot): void => {
    if (entry.value.status === value.status && entry.value.view === value.view) return
    entry.value = value
    for (const listener of entry.listeners) listener()
  }

  const closeEvents = (entry: Entry): void => {
    const source = entry.events
    entry.events = undefined
    if (source !== undefined) {
      try {
        source.close()
      } catch {
        // A broken EventSource must not block cleanup.
      }
    }
  }

  const stop = (entry: Entry): void => {
    entry.generation += 1
    if (entry.timer !== undefined) clear(entry.timer)
    entry.timer = undefined
    entry.request?.abort()
    entry.request = undefined
    closeEvents(entry)
    entry.eventProbe = false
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
      eventProbe: false,
      pending: false,
    }
    entries.set(sessionId, entry)
    return entry
  }

  const openEvents = (entry: Entry): boolean => {
    if (!active(entry) || entry.events !== undefined) return entry.events !== undefined
    let source: NetworkEventSource | undefined
    try {
      source = createEventSource(networkEventsUrl(entry.sessionId))
    } catch {
      source = undefined
    }
    if (source === undefined) return false
    entry.events = source
    source.addEventListener('state', (event) => {
      if (!active(entry) || entry.events !== source) return
      try {
        const parsed = parseNetworkState(JSON.parse(String(event.data)))
        if (!parsed) return
        entry.eventProbe = false
        publish(entry, { status: 'ready', view: parsed })
      } catch {
        // Ignore malformed events; the next event or explicit refresh recovers.
      }
    })
    source.addEventListener('error', () => {
      if (!active(entry) || entry.events !== source) return
      // EventSource reconnects by itself; probe once via HTTP when no state has arrived yet
      // so a missing/unauthorized Session can still settle into hidden/failed.
      if (entry.value.view === undefined && !entry.eventProbe) {
        entry.eventProbe = true
        void poll(entry)
      }
    })
    return true
  }

  const activate = (entry: Entry): void => {
    if (!active(entry)) return
    if (openEvents(entry)) return
    void poll(entry)
  }

  const schedule = (entry: Entry): void => {
    if (!active(entry) || entry.events !== undefined || entry.timer !== undefined) return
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
        closeEvents(entry)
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
        } else if (entry.events === undefined) schedule(entry)
      }
    }
  }

  const visibility = (): void => {
    for (const entry of entries.values()) {
      if (active(entry)) activate(entry)
      else if (!pageVisible()) stop(entry)
    }
    if (!pageVisible()) stopDiag()
    else activateDiag()
  }
  doc?.addEventListener('visibilitychange', visibility)

  const diagPollMs = options.diagnosticsPollMs ?? NETWORK_DIAGNOSTICS_POLL_MS
  const diag: DiagnosticsState = {
    users: 0,
    pollers: 0,
    listeners: new Set(),
    value: EMPTY_DIAGNOSTICS,
    generation: 0,
    pending: false,
  }
  const diagActive = (): boolean => !disposed && diag.users > 0 && diag.pollers > 0 && pageVisible()

  const publishDiag = (value: NetworkDiagnosticsSnapshot): void => {
    if (
      diag.value.status === value.status &&
      diag.value.diagnostics === value.diagnostics &&
      diag.value.error === value.error
    )
      return
    diag.value = value
    for (const listener of diag.listeners) listener()
  }

  const stopDiag = (): void => {
    diag.generation += 1
    if (diag.timer !== undefined) clear(diag.timer)
    diag.timer = undefined
    diag.request?.abort()
    diag.request = undefined
    diag.pending = false
  }

  const scheduleDiag = (): void => {
    if (!diagActive() || diag.pollers === 0 || diag.request !== undefined || diag.timer !== undefined) return
    diag.timer = timer(() => {
      diag.timer = undefined
      void pollDiag()
    }, diagPollMs)
  }

  const pollDiag = async (explicit = false): Promise<void> => {
    if (!diagActive()) return
    if (diag.request !== undefined) {
      if (explicit) diag.pending = true
      return
    }
    if (diag.timer !== undefined) clear(diag.timer)
    diag.timer = undefined
    const generation = diag.generation
    if (diag.value.status === 'idle') publishDiag({ status: 'loading' })
    const controller = new AbortController()
    diag.request = controller
    let errorCode = 'unavailable'
    try {
      const response = await options.fetch(networkDiagnosticsUrl(), {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      })
      if (!diagActive() || generation !== diag.generation) return
      if (!response.ok) {
        errorCode = response.status === 404 ? 'unavailable' : `HTTP ${response.status}`
        throw new Error(errorCode)
      }
      const parsed = parseNetworkDiagnostics(await response.json())
      if (!parsed) {
        errorCode = 'invalid-response'
        throw new Error(errorCode)
      }
      if (!diagActive() || generation !== diag.generation) return
      publishDiag({ status: 'ready', diagnostics: parsed })
    } catch {
      if (!diagActive() || generation !== diag.generation || controller.signal.aborted) return
      publishDiag({
        status: 'failed',
        ...(diag.value.diagnostics === undefined ? {} : { diagnostics: diag.value.diagnostics }),
        error: errorCode,
      })
    } finally {
      if (diag.request === controller) diag.request = undefined
      if (diagActive() && generation === diag.generation) {
        if (diag.pending) {
          diag.pending = false
          void pollDiag()
        } else scheduleDiag()
      }
    }
  }

  const activateDiag = (): void => {
    if (!diagActive()) return
    if (diag.request === undefined) void pollDiag()
  }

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
      activate(entry)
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
    getDiagnosticsSnapshot: () => diag.value,
    subscribeDiagnostics(listener) {
      diag.listeners.add(listener)
      return () => {
        diag.listeners.delete(listener)
      }
    },
    retainDiagnostics(pollEnabled) {
      diag.users += 1
      if (pollEnabled) diag.pollers += 1
      let released = false
      if (pollEnabled) {
        if (diag.pollers === 1 && pageVisible()) void pollDiag()
        else scheduleDiag()
      }
      return {
        dispose() {
          if (released) return
          released = true
          diag.users -= 1
          if (pollEnabled && diag.pollers > 0) diag.pollers -= 1
          if (diag.users === 0 || diag.pollers === 0) stopDiag()
          else scheduleDiag()
        },
      }
    },
    refreshDiagnostics() {
      if (!diagActive()) return
      void pollDiag(true)
    },
    dispose() {
      if (disposed) return
      disposed = true
      doc?.removeEventListener('visibilitychange', visibility)
      stopDiag()
      for (const entry of entries.values()) {
        stop(entry)
        entry.listeners.clear()
      }
      entries.clear()
      diag.listeners.clear()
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

/** Subscribe to shared owner diagnostics; retain the lease while `poll` is true for 3s polling. */
export function useNetworkDiagnostics(store: NetworkStore, poll: boolean): NetworkDiagnosticsSnapshot {
  const snapshot = React.useSyncExternalStore(
    React.useCallback((listener) => store.subscribeDiagnostics(listener), [store]),
    React.useCallback(() => store.getDiagnosticsSnapshot(), [store]),
  )
  React.useEffect(() => {
    const retained = store.retainDiagnostics(poll)
    return () => retained.dispose()
  }, [store, poll])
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
