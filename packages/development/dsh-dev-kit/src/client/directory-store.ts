/**
 * Browser-side directory snapshot stores.
 *
 * Owns the bounded fetch/store pair and the React hooks that lease them. The plugin
 * entry only decides where the menu is mounted.
 */
import * as React from 'react'
import { createSummaryStore } from './summary-store.ts'
import { isHostRouteProtocol } from './host-origin.ts'
import { CLIENT_LIMITS, validSnapshot } from './directory-validation.ts'
import type {
  ClientSnapshot,
  DirectoryResponse,
  DirectoryState,
  DirectoryStore,
  DirectoryStoreOptions,
  DirectorySummaryState,
  DirectorySummaryStore,
  StoreEntry,
} from './directory-types.ts'

const LIMITS = CLIENT_LIMITS

export async function readSnapshotBody(response: DirectoryResponse): Promise<string> {
  if (!response.body?.getReader) {
    const text = await response.text()
    if (text.length * 2 > LIMITS.bytes) throw new Error('invalid')
    return text
  }
  const reader = response.body.getReader(),
    decoder = new TextDecoder('utf-8', { fatal: true })
  let body = '',
    bytes = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > LIMITS.bytes) {
        await reader.cancel()
        throw new Error('invalid')
      }
      body += decoder.decode(chunk.value, { stream: true })
    }
    return body + decoder.decode()
  } finally {
    reader.releaseLock()
  }
}

/**
 * How long the shared detail store waits between background refreshes.
 *
 * The ambient composer strip keeps a detail reader alive for the whole conversation, so
 * this is a background cost that applies whenever a Session is open. A poll normally
 * only re-reads cached state: checkout status is renewed on its own demand gate and
 * identity on its slow gate, so a few seconds of latency is affordable without
 * dominating the Host. Opening the shared menu retains the store, which polls
 * immediately, and every reader receives that same result.
 */
const DETAIL_POLL_INTERVAL_MS = 5_000

/**
 * How often a visible detail reader may ask the Host to renew checkout Git status.
 *
 * A page load only reuses the Host's cached reading instead of starting a probe burst,
 * and the ambient poll renews at this slower gate rather than on every tick: each probe
 * spawns a managed subprocess on the shared Host event loop. An explicit refresh (the
 * menu's refresh action, or a retry) demands a renewal at once; a cold Host cache
 * answers `unknown` and is renewed at the next scheduled poll.
 */
export const GIT_DEMAND_INTERVAL_MS = 30_000

/** Whether any checkout still lacks a usable Git reading (for example a cold Host cache). */
function hasUnknownGit(snapshot: ClientSnapshot | undefined): boolean {
  return snapshot !== undefined && Object.values(snapshot.gitStatus ?? {}).some((status) => status.state === 'unknown')
}

/** One immutable snapshot per seat, shared by Files/Git/Terminal. No hidden polling. */
export function createDirectoryStore(options: DirectoryStoreOptions): DirectoryStore {
  const entries = new Map<string, StoreEntry>()
  const EMPTY: DirectoryState = Object.freeze({ status: 'loading', snapshot: undefined })
  const CAPACITY: DirectoryState = Object.freeze({ status: 'capacity', snapshot: undefined })
  const doc = options.document,
    timer = options.setTimeout ?? setTimeout,
    clear = options.clearTimeout ?? clearTimeout
  let disposed = false
  const pageVisible = () => !doc || doc.visibilityState !== 'hidden'
  const emit = (entry: StoreEntry) => {
    for (const listener of entry.listeners) listener()
  }
  const active = (entry: StoreEntry) => entry.users > 0 && pageVisible() && !disposed
  const stop = (entry: StoreEntry) => {
    entry.generation++
    if (entry.timer !== undefined) clear(entry.timer)
    entry.timer = undefined
    // A Git demand that was already on the wire survives the abort: the next poll
    // asks for it again instead of waiting out the slow demand gate.
    if (entry.gitDemandInFlight) entry.pendingGitDemand = true
    entry.gitDemandInFlight = false
    entry.request?.abort()
    entry.request = undefined
  }
  const entryFor = (sessionId: string, create: boolean): StoreEntry | undefined => {
    let entry = entries.get(sessionId)
    if (entry || !create || disposed) return entry
    if (entries.size >= LIMITS.seats) {
      const victim = [...entries]
        .filter(([, candidate]) => candidate.users === 0 && candidate.listeners.size === 0)
        .sort((a, b) => a[1].touched - b[1].touched)[0]
      if (!victim) return undefined
      stop(victim[1])
      entries.delete(victim[0])
    }
    entry = {
      sessionId,
      value: EMPTY,
      users: 0,
      listeners: new Set(),
      generation: 0,
      touched: Date.now(),
      lastGitDemand: Date.now(),
      pendingGitDemand: false,
      gitDemandInFlight: false,
    }
    entries.set(sessionId, entry)
    return entry
  }
  const poll = async (entry: StoreEntry, demandGit = false): Promise<void> => {
    if (!active(entry) || entry.request) {
      // An explicit demand that arrives while a poll is in flight (or while the page
      // is hidden) is kept for the next poll instead of being dropped.
      if (demandGit) entry.pendingGitDemand = true
      return
    }
    if (entry.timer !== undefined) clear(entry.timer)
    entry.timer = undefined
    const generation = entry.generation,
      controller = new AbortController()
    entry.request = controller
    const oldValue = entry.value
    const wantsGit = demandGit || entry.pendingGitDemand || Date.now() - entry.lastGitDemand >= GIT_DEMAND_INTERVAL_MS
    entry.pendingGitDemand = false
    entry.gitDemandInFlight = wantsGit
    try {
      const url = new URL(options.routeUrl())
      url.searchParams.set('sessionId', entry.sessionId)
      if (entry.value.snapshot) url.searchParams.set('revision', entry.value.snapshot.revision)
      if (wantsGit) url.searchParams.set('git', '1')
      const response = await options.fetch(url.href, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      })
      if (!active(entry) || generation !== entry.generation) return
      if (response.status === 304) {
        if (!entry.value.snapshot) throw new Error('invalid')
        if (wantsGit) entry.lastGitDemand = Date.now()
        entry.value = { status: 'ready', snapshot: entry.value.snapshot }
      } else {
        if (!response.ok) {
          if (wantsGit) entry.lastGitDemand = -Infinity
          if (response.status === 503 && response.headers?.get('X-DevKit-State') === 'initializing')
            throw new Error('loading')
          throw new Error([403, 404, 503].includes(response.status) ? 'unavailable' : 'failed')
        }
        const body = await readSnapshotBody(response)
        if (!active(entry) || generation !== entry.generation) return
        if (body.length * 2 > LIMITS.bytes) throw new Error('invalid')
        let snapshot: unknown
        try {
          snapshot = JSON.parse(body)
        } catch {
          throw new Error('invalid')
        }
        if (!validSnapshot(snapshot, entry.sessionId)) throw new Error('invalid')
        if (wantsGit) entry.lastGitDemand = Date.now()
        const previous = entry.value.snapshot
        entry.value = {
          status: 'ready',
          snapshot: previous && previous.revision === snapshot.revision ? previous : snapshot,
        }
        // A cold Host cache answers `unknown` for every checkout. Renew at the next
        // scheduled poll instead of leaving the badge blank for a whole demand interval.
        if (!wantsGit && hasUnknownGit(entry.value.snapshot)) entry.lastGitDemand = -Infinity
      }
      if (oldValue.status === entry.value.status && oldValue.snapshot === entry.value.snapshot) entry.value = oldValue
      else emit(entry)
    } catch (error) {
      if (wantsGit) {
        if (controller.signal.aborted || generation !== entry.generation) entry.pendingGitDemand = true
        else entry.lastGitDemand = -Infinity
      }
      if (active(entry) && generation === entry.generation && !controller.signal.aborted) {
        const status =
          error instanceof Error &&
          (error.message === 'unavailable' || error.message === 'invalid' || error.message === 'loading')
            ? error.message
            : 'failed'
        if (entry.value.status !== status) {
          entry.value = { status, snapshot: entry.value.snapshot }
          emit(entry)
        }
      }
    } finally {
      entry.gitDemandInFlight = false
      if (generation === entry.generation) {
        entry.request = undefined
        if (active(entry)) {
          if (entry.pendingGitDemand) void poll(entry)
          else entry.timer = timer(() => poll(entry), options.interval ?? DETAIL_POLL_INTERVAL_MS)
        }
      }
    }
  }
  const visibility = () => {
    for (const entry of entries.values()) {
      if (pageVisible() && entry.users > 0) void poll(entry)
      else stop(entry)
    }
  }
  doc?.addEventListener('visibilitychange', visibility)
  return {
    getSnapshot: (sessionId) => entries.get(sessionId)?.value ?? EMPTY,
    subscribe(sessionId, listener) {
      const entry = entryFor(sessionId, true)
      if (!entry) return () => undefined
      entry.listeners.add(listener)
      return () => {
        entry.listeners.delete(listener)
        entry.touched = Date.now()
      }
    },
    retain(sessionId) {
      const entry = entryFor(sessionId, true)
      if (!entry) return { value: CAPACITY, dispose: () => undefined }
      entry.users++
      entry.touched = Date.now()
      void poll(entry)
      let released = false
      return {
        dispose() {
          if (released) return
          released = true
          entry.users--
          entry.touched = Date.now()
          if (entry.users === 0) stop(entry)
        },
      }
    },
    refresh(sessionId) {
      const entry = entries.get(sessionId)
      if (entry) void poll(entry, true)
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
}

export const ROUTES = new Set([
  'dev-kit/api/directories',
  'dev-kit/api/directory-summary',
  'dev-kit/api/directory-lock',
  'dev-kit/api/repositories',
  'dev-kit/api/repository-references',
  'dev-kit/api/rpx',
  'dev-kit/assets/terminal.js',
  'dev-kit/assets/code-server.js',
  'dev-kit/assets/outline.js',
  'dev-kit/assets/session-docs.js',
  'dev-kit/assets/agent-tree.js',
  'dev-kit/api/commands',
  'dev-kit/api/commands/save',
  'dev-kit/api/commands/delete',
  'dev-kit/api/commands/run',
  'dev-kit/api/commands/send',
  'dev-kit/api/maintenance',
  'dev-kit/api/maintenance/restart',
  'dev-kit/api/maintenance/restart/cancel',
  'dev-kit/api/gwm',
  'dev-kit/api/network',
  'dev-kit/api/network/fork',
  'dev-kit/api/network/fork-pull',
  'dev-kit/api/network/remote-sessions',
  'dev-kit/api/network/remote-scope',
  'dev-kit/api/network/remote-node',
  'dev-kit/api/network/workspaces',
  'dev-kit/api/network/diagnostics',
  'dev-kit/api/network/events',
  'dev-kit/api/network/gateway/members',
  'dev-kit/api/network/trust',
  'dev-kit/api/model-usage',
  'dev-kit/api/model-usage/remove',
])

export function hostUrl(
  path: string,
  doc: Pick<Document, 'baseURI'> = window.document,
  location: Pick<Location, 'href' | 'origin'> = window.location,
): string {
  if (!ROUTES.has(path)) throw new Error('invalid-route')
  const base = new URL(doc?.baseURI ?? location?.href)
  const url = new URL(path, base)
  if (
    !isHostRouteProtocol(url.protocol) ||
    url.origin !== base.origin ||
    (location?.origin && url.origin !== location.origin)
  )
    throw new Error('invalid-origin')
  return url.href
}

export const sharedStores = new Map<
  string,
  { owners: number; store: DirectoryStore; summaryStore: DirectorySummaryStore }
>()

/** Same-origin document-base URLs keep this menu independent of optional better-sidebar. */
export function acquireDirectoryStore() {
  const route = hostUrl('dev-kit/api/directories')
  let shared = sharedStores.get(route)
  if (!shared) {
    shared = {
      owners: 0,
      summaryStore: createSummaryStore({
        routeUrl: () => hostUrl('dev-kit/api/directory-summary'),
        fetch: (url, init) => window.fetch(url, init),
        document: window.document,
      }),
      store: createDirectoryStore({
        routeUrl: () => route,
        fetch: (url, init) => window.fetch(url, init),
        document: window.document,
      }),
    }
    sharedStores.set(route, shared)
  }
  shared.owners++
  let disposed = false
  return {
    store: shared.store,
    summaryStore: shared.summaryStore,
    dispose() {
      if (disposed) return
      disposed = true
      if (--shared.owners === 0) {
        shared.store.dispose()
        shared.summaryStore.dispose()
        sharedStores.delete(route)
      }
    },
  }
}

export const HIDDEN_SNAPSHOT: DirectoryState = Object.freeze({ status: 'loading', snapshot: undefined })

export function useDirectorySnapshot(
  store: DirectoryStore,
  seatSessionId: string,
  visible: boolean,
): DirectoryState & { retry(): void } {
  const [capacity, setCapacity] = React.useState(false),
    [retryVersion, setRetryVersion] = React.useState(0)
  const data = React.useSyncExternalStore(
    React.useCallback(
      (listener) => (visible ? store.subscribe(seatSessionId, listener) : () => undefined),
      [store, seatSessionId, visible, retryVersion],
    ),
    React.useCallback(
      () => (visible ? store.getSnapshot(seatSessionId) : HIDDEN_SNAPSHOT),
      [store, seatSessionId, visible],
    ),
  )
  React.useEffect(() => {
    if (!visible) return
    const retained = store.retain(seatSessionId)
    setCapacity(retained.value?.status === 'capacity')
    return () => retained.dispose()
  }, [store, seatSessionId, visible, retryVersion])
  const retry = () => {
    setRetryVersion((version) => version + 1)
    store.refresh(seatSessionId)
  }
  return {
    status: capacity && visible ? 'capacity' : data.status,
    snapshot: data.snapshot?.sessionId === seatSessionId ? data.snapshot : undefined,
    retry,
  }
}

export const HIDDEN_SUMMARY: DirectorySummaryState = Object.freeze({ status: 'loading', summary: undefined })

export function useDirectorySummary(store: DirectorySummaryStore | undefined, sessionId: string, visible: boolean) {
  const data = React.useSyncExternalStore(
    React.useCallback(
      (listener) => (visible && store ? store.subscribe(sessionId, listener) : () => undefined),
      [store, sessionId, visible],
    ),
    React.useCallback(
      () => (visible && store ? store.getSnapshot(sessionId) : HIDDEN_SUMMARY),
      [store, sessionId, visible],
    ),
  )
  React.useEffect(() => {
    if (!visible || !store) return
    const retained = store.retain(sessionId)
    return () => retained.dispose()
  }, [store, sessionId, visible])
  return !data.summary || data.summary.sessionId === sessionId ? data : HIDDEN_SUMMARY
}
