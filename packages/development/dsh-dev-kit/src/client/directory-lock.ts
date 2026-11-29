/**
 * The operator's pinned directory, read from the Host.
 *
 * This is user state, so it is fetched once per visible seat and refreshed only when
 * this browser writes it or the page becomes visible again. It never polls: nothing
 * but the operator can change it, and the strip already polls its own snapshot.
 */
import * as React from 'react'
import { hostUrl } from './directory-store.ts'
import { validPath } from './directory-validation.ts'
import type { DirectoryFetch, DirectoryResponse } from './directory-types.ts'

export interface DirectoryLock {
  path: string
  at: number
}
export type LockStatus = 'loading' | 'ready' | 'unavailable' | 'invalid' | 'failed' | 'capacity'
export interface LockState {
  status: LockStatus
  lock: DirectoryLock | null
}
export interface DirectoryLockStore {
  getSnapshot(sessionId: string): LockState
  subscribe(sessionId: string, listener: () => void): () => void
  retain(sessionId: string): { value?: LockState; dispose(): void }
  /** Resolves true when the Host accepted the pin (or its removal). */
  set(sessionId: string, path: string | null): Promise<boolean>
  dispose(): void
}
export interface DirectoryLockOptions {
  routeUrl(): string
  fetch: DirectoryFetch
  document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>
  seats?: number
}

const BODY_BYTES = 8 * 1024
const EMPTY: LockState = Object.freeze({ status: 'loading', lock: null })
const CAPACITY: LockState = Object.freeze({ status: 'capacity', lock: null })

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Only a validated absolute path with a safe timestamp may reach the strip. */
function validLock(value: unknown): value is DirectoryLock {
  return (
    record(value) &&
    validPath(value.path) &&
    typeof value.at === 'number' &&
    Number.isSafeInteger(value.at) &&
    value.at >= 0
  )
}

async function readBody(response: DirectoryResponse): Promise<unknown> {
  const text = await response.text()
  if (text.length * 2 > BODY_BYTES) throw new Error('invalid')
  // A body that is not JSON is an untrusted payload, not a transport failure.
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('invalid')
  }
}

interface Entry {
  sessionId: string
  value: LockState
  users: number
  listeners: Set<() => void>
  request?: AbortController | undefined
  touched: number
}

export function createDirectoryLockStore(options: DirectoryLockOptions): DirectoryLockStore {
  const entries = new Map<string, Entry>()
  const doc = options.document
  const seats = options.seats ?? 8
  let disposed = false
  const visible = () => !doc || doc.visibilityState !== 'hidden'
  const active = (entry: Entry) => !disposed && entry.users > 0 && visible()

  const publish = (entry: Entry, value: LockState) => {
    if (entry.value.status === value.status && entry.value.lock === value.lock) return
    entry.value = value
    for (const listener of entry.listeners) listener()
  }

  const load = async (entry: Entry): Promise<void> => {
    if (!active(entry) || entry.request) return
    const controller = new AbortController()
    entry.request = controller
    try {
      const url = new URL(options.routeUrl(), 'http://route.invalid')
      url.searchParams.set('sessionId', entry.sessionId)
      const response = await options.fetch(url.pathname + url.search, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      })
      if (!active(entry) || controller.signal.aborted) return
      if (!response.ok) throw new Error([403, 404, 503].includes(response.status) ? 'unavailable' : 'failed')
      const body = await readBody(response)
      if (!record(body) || !('lock' in body)) throw new Error('invalid')
      const lock = body.lock === null ? null : validLock(body.lock) ? body.lock : undefined
      if (lock === undefined) throw new Error('invalid')
      publish(entry, { status: 'ready', lock })
    } catch (error) {
      if (active(entry) && !controller.signal.aborted) {
        const status =
          error instanceof Error && (error.message === 'invalid' || error.message === 'unavailable')
            ? error.message
            : 'failed'
        publish(entry, { status, lock: entry.value.lock })
      }
    } finally {
      if (entry.request === controller) entry.request = undefined
    }
  }

  const entryFor = (sessionId: string): Entry | undefined => {
    const existing = entries.get(sessionId)
    if (existing || disposed) return existing
    if (entries.size >= seats) {
      const victim = [...entries.values()]
        .filter((entry) => !entry.users && !entry.listeners.size)
        .sort((a, b) => a.touched - b.touched)[0]
      if (!victim) return undefined
      entries.delete(victim.sessionId)
    }
    const entry: Entry = { sessionId, value: EMPTY, users: 0, listeners: new Set(), touched: Date.now() }
    entries.set(sessionId, entry)
    return entry
  }

  const visibility = () => {
    for (const entry of entries.values()) if (active(entry)) void load(entry)
  }
  doc?.addEventListener('visibilitychange', visibility)

  return {
    getSnapshot: (sessionId) => entries.get(sessionId)?.value ?? EMPTY,
    subscribe(sessionId, listener) {
      const entry = entryFor(sessionId)
      if (!entry) return () => undefined
      entry.listeners.add(listener)
      return () => {
        entry.listeners.delete(listener)
        entry.touched = Date.now()
      }
    },
    retain(sessionId) {
      const entry = entryFor(sessionId)
      if (!entry) return { value: CAPACITY, dispose: () => undefined }
      entry.users++
      entry.touched = Date.now()
      void load(entry)
      let released = false
      return {
        dispose() {
          if (released) return
          released = true
          entry.users--
          entry.touched = Date.now()
        },
      }
    },
    async set(sessionId, path) {
      const entry = entryFor(sessionId)
      if (!entry) return false
      try {
        const response = await options.fetch(options.routeUrl(), {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, path }),
        })
        if (!response.ok) throw new Error('failed')
        const body = await readBody(response)
        if (!record(body) || !('lock' in body)) throw new Error('invalid')
        const lock = body.lock === null ? null : validLock(body.lock) ? body.lock : undefined
        if (lock === undefined) throw new Error('invalid')
        publish(entry, { status: 'ready', lock })
        return true
      } catch {
        // A rejected write leaves the last known value on screen; the caller reports it.
        if (active(entry)) publish(entry, { status: 'failed', lock: entry.value.lock })
        return false
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      doc?.removeEventListener('visibilitychange', visibility)
      for (const entry of entries.values()) {
        entry.request?.abort()
        entry.listeners.clear()
      }
      entries.clear()
    },
  }
}

/** One visible seat: retains the entry so a page-hidden tab stops holding it. */
export function useDirectoryLock(
  store: DirectoryLockStore,
  sessionId: string,
  visible: boolean,
): LockState & { set(path: string | null): Promise<boolean> } {
  const data = React.useSyncExternalStore(
    React.useCallback(
      (listener) => (visible ? store.subscribe(sessionId, listener) : () => undefined),
      [store, sessionId, visible],
    ),
    React.useCallback(() => (visible ? store.getSnapshot(sessionId) : EMPTY), [store, sessionId, visible]),
  )
  React.useEffect(() => {
    if (!visible) return
    const retained = store.retain(sessionId)
    return () => retained.dispose()
  }, [store, sessionId, visible])
  return {
    ...data,
    set: React.useCallback((path: string | null) => store.set(sessionId, path), [store, sessionId]),
  }
}

/** One shared store per page: the strip and the menu must read the same pin. */
const sharedLockStores = new Map<string, { owners: number; store: DirectoryLockStore }>()

export function acquireDirectoryLockStore(): { store: DirectoryLockStore; dispose(): void } {
  const route = hostUrl('dev-kit/api/directory-lock')
  let shared = sharedLockStores.get(route)
  if (!shared) {
    shared = {
      owners: 0,
      store: createDirectoryLockStore({
        routeUrl: () => route,
        fetch: (url, init) => window.fetch(url, init),
        document: window.document,
      }),
    }
    sharedLockStores.set(route, shared)
  }
  shared.owners++
  let disposed = false
  return {
    store: shared.store,
    dispose() {
      if (disposed) return
      disposed = true
      if (--shared.owners === 0) {
        shared.store.dispose()
        sharedLockStores.delete(route)
      }
    },
  }
}
