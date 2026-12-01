/**
 * The operator's recent picks for one bounded Session.
 *
 * The list is Host state shared by every browser on this Host, so it survives a reload
 * and a new Session; this store only mirrors it and keeps an optimistic copy between
 * the pick and the next read. A lost record costs ordering, never the reference itself.
 */
import * as React from 'react'
import { hostUrl } from './directory-store.ts'
import {
  REFERENCE_LIMITS,
  REPOSITORY_REFERENCES_ROUTE,
  REPOSITORY_REFERENCES_SCHEMA_VERSION,
  type RepositoryReferencesPayload,
} from '../repositories/references.js'

/** One response is a few hundred paths at most; refuse anything past this. */
const PAYLOAD_BYTES = 64 * 1024

export interface RepositoryReferencesState {
  status: 'idle' | 'loading' | 'ready' | 'failed'
  /** Newest first, so the picker can rank without re-reading the wire shape. */
  paths: readonly string[]
}

export interface RepositoryReferencesStore {
  subscribe(listener: () => void): () => void
  getSnapshot(sessionId?: string): RepositoryReferencesState
  ensure(sessionId: string): void
  /** Record one pick; the local order updates before the Host answers. */
  record(sessionId: string, path: string): void
  /** Closing or disabling the owning panel cancels its pending read. */
  cancel?(sessionId: string): void
  dispose(): void
}

export interface RepositoryReferencesStoreOptions {
  fetch?: typeof fetch
}

const EMPTY: RepositoryReferencesState = Object.freeze({ status: 'idle', paths: Object.freeze([]) })

function readPayload(value: unknown): RepositoryReferencesPayload | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  if (row.schemaVersion !== REPOSITORY_REFERENCES_SCHEMA_VERSION) return undefined
  if (typeof row.root !== 'string' || row.root.length === 0 || row.root.includes('\0')) return undefined
  if (!Array.isArray(row.paths) || row.paths.length > REFERENCE_LIMITS.entries) return undefined
  const paths: string[] = []
  for (const path of row.paths) {
    if (typeof path !== 'string' || path.length === 0 || path.length > REFERENCE_LIMITS.pathLength) return undefined
    paths.push(path)
  }
  return { schemaVersion: REPOSITORY_REFERENCES_SCHEMA_VERSION, root: row.root, paths }
}

/** Enforce the byte ceiling while receiving, not after an unbounded allocation. */
async function readBody(response: Response): Promise<string> {
  const body = await response.text()
  if (new TextEncoder().encode(body).byteLength > PAYLOAD_BYTES) throw new Error('too-large')
  return body
}

export function createRepositoryReferencesStore(
  options: RepositoryReferencesStoreOptions = {},
): RepositoryReferencesStore {
  const call = options.fetch ?? ((input, init) => fetch(input, init))
  const listeners = new Set<() => void>()
  let state = EMPTY
  let owner: string | undefined
  let request: AbortController | undefined
  let disposed = false
  const publish = (next: RepositoryReferencesState): void => {
    state = next
    for (const listener of listeners) listener()
  }
  const load = async (sessionId: string): Promise<void> => {
    const controller = new AbortController()
    request = controller
    const current = (): boolean =>
      !disposed && !controller.signal.aborted && request === controller && owner === sessionId
    try {
      const url = new URL(hostUrl(REPOSITORY_REFERENCES_ROUTE.slice(1)), window.location.href)
      url.searchParams.set('sessionId', sessionId)
      const response = await call(url.toString(), {
        signal: controller.signal,
        headers: { accept: 'application/json' },
      })
      if (!current()) return
      if (!response.ok) throw new Error(`http-${response.status}`)
      const payload = readPayload(JSON.parse(await readBody(response)) as unknown)
      if (!current()) return
      if (!payload) throw new Error('invalid')
      publish({ status: 'ready', paths: payload.paths })
    } catch {
      if (current()) publish({ status: 'failed', paths: EMPTY.paths })
    } finally {
      if (request === controller) request = undefined
    }
  }
  const post = async (sessionId: string, path: string): Promise<void> => {
    try {
      const response = await call(hostUrl(REPOSITORY_REFERENCES_ROUTE.slice(1)), {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, path }),
      })
      if (!response.ok) return
      const payload = readPayload(JSON.parse(await readBody(response)) as unknown)
      if (disposed || owner !== sessionId || !payload) return
      // The Host's answer is authoritative: it already dropped the evicted entries.
      publish({ status: 'ready', paths: payload.paths })
    } catch {
      // Offline, blocked or full storage: the optimistic order stands until reload.
    }
  }
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot: (sessionId) => (disposed || (sessionId !== undefined && sessionId !== owner) ? EMPTY : state),
    ensure(sessionId) {
      if (disposed) return
      if (owner !== sessionId) {
        request?.abort()
        request = undefined
        owner = sessionId
        state = EMPTY
      }
      if (request || state.status === 'ready') return
      publish({ status: 'loading', paths: state.paths })
      void load(sessionId)
    },
    record(sessionId, path) {
      if (disposed || owner !== sessionId || path.length === 0) return
      publish({
        status: 'ready',
        paths: [path, ...state.paths.filter((item) => item !== path)].slice(0, REFERENCE_LIMITS.entries),
      })
      void post(sessionId, path)
    },
    cancel(sessionId) {
      if (owner !== sessionId) return
      request?.abort()
      request = undefined
    },
    dispose() {
      disposed = true
      request?.abort()
      request = undefined
      state = EMPTY
      listeners.clear()
    },
  }
}

export function useRepositoryReferences(
  store: RepositoryReferencesStore | undefined,
  sessionId: string,
  visible: boolean,
): RepositoryReferencesState {
  React.useEffect(() => {
    if (!visible || !store) return
    store.ensure(sessionId)
    return () => store.cancel?.(sessionId)
  }, [store, sessionId, visible])
  const subscribe = React.useCallback((listener: () => void) => (store ? store.subscribe(listener) : () => {}), [store])
  const snapshot = React.useCallback(() => (store ? store.getSnapshot(sessionId) : EMPTY), [store, sessionId])
  return React.useSyncExternalStore(subscribe, snapshot)
}
