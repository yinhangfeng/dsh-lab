/**
 * One bounded active Session's repository catalog. Session identity gates both the
 * cache and every in-flight response: different workspaces must never borrow paths or
 * relative-path bases from each other. Host-side caching shares the actual scan.
 */
import * as React from 'react'
import { hostUrl } from './directory-store.ts'
import { validPath } from './directory-validation.ts'
import {
  REPOSITORIES_ROUTE,
  REPOSITORY_SCHEMA_VERSION,
  type RepositoryCheckout,
  type RepositoryEntry,
  type RepositoryIndex,
} from '../repositories/types.js'

const INDEX_BYTES = 512 * 1024
const MAX_REPOS = 400
const MAX_CHECKOUTS = 400
const MAX_TEXT = 4096

export interface RepositoryIndexState {
  status: 'loading' | 'ready' | 'failed'
  index: RepositoryIndex | undefined
}

export interface RepositoryIndexStore {
  subscribe(listener: () => void): () => void
  getSnapshot(sessionId?: string): RepositoryIndexState
  ensure(sessionId: string, force?: boolean): void
  /** Closing or disabling the owning panel cancels its catalog request. */
  cancel?(sessionId: string): void
  dispose(): void
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_TEXT &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f]/u.test(value)
    ? value
    : undefined
}
function nullableText(value: unknown): value is string | null {
  return value === null || text(value) !== undefined
}

function checkoutOf(value: unknown): RepositoryCheckout | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  if (!validPath(row.path) || !nullableText(row.branch)) return undefined
  const kind = row.kind === 'primary' || row.kind === 'worktree' || row.kind === 'submodule' ? row.kind : undefined
  if (!kind) return undefined
  return { path: row.path, kind, branch: row.branch }
}

function repositoryOf(value: unknown): RepositoryEntry | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  const id = text(row.id)
  const name = text(row.name)
  if (!id || !name) return undefined
  if (!nullableText(row.owner) || !nullableText(row.host) || !nullableText(row.origin)) return undefined
  if (row.primary !== null && !validPath(row.primary)) return undefined
  if (!Array.isArray(row.checkouts) || row.checkouts.length === 0 || row.checkouts.length > MAX_CHECKOUTS)
    return undefined
  const checkouts = row.checkouts.map(checkoutOf)
  if (checkouts.some((checkout) => checkout === undefined)) return undefined
  return {
    id,
    name,
    owner: row.owner,
    host: row.host,
    origin: row.origin,
    primary: row.primary,
    checkouts: checkouts as RepositoryCheckout[],
  }
}

export function validRepositoryIndex(value: unknown): RepositoryIndex | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  if (row.schemaVersion !== REPOSITORY_SCHEMA_VERSION || !validPath(row.root)) return undefined
  if (typeof row.scannedAt !== 'number' || !Number.isSafeInteger(row.scannedAt) || row.scannedAt < 0) return undefined
  if (!Array.isArray(row.repos) || row.repos.length > MAX_REPOS) return undefined
  const repos = row.repos.map(repositoryOf)
  if (repos.some((repo) => repo === undefined)) return undefined
  const notes = Array.isArray(row.notes) ? row.notes.filter((note): note is string => text(note) !== undefined) : []
  return {
    schemaVersion: REPOSITORY_SCHEMA_VERSION,
    root: row.root,
    scannedAt: row.scannedAt,
    repos: repos as RepositoryEntry[],
    notes: notes.slice(0, 16),
  }
}

/** Enforce the byte ceiling while receiving, not after an unbounded text allocation. */
async function readBody(response: Response): Promise<string> {
  if (!response.body?.getReader) {
    const body = await response.text()
    if (new TextEncoder().encode(body).byteLength > INDEX_BYTES) throw new Error('too-large')
    return body
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0,
    body = ''
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return body + decoder.decode()
      bytes += chunk.value.byteLength
      if (bytes > INDEX_BYTES) {
        await reader.cancel()
        throw new Error('too-large')
      }
      body += decoder.decode(chunk.value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

export interface RepositoryIndexStoreOptions {
  fetch?: typeof fetch
  now?: () => number
  ttlMs?: number
}

const EMPTY: RepositoryIndexState = Object.freeze({ status: 'loading', index: undefined })
export function createRepositoryIndexStore(options: RepositoryIndexStoreOptions = {}): RepositoryIndexStore {
  const call = options.fetch ?? ((input, init) => fetch(input, init))
  const now = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? 30_000
  const listeners = new Set<() => void>()
  let state = EMPTY
  let owner: string | undefined
  let settledAt = 0
  let request: AbortController | undefined
  let disposed = false
  const publish = (next: RepositoryIndexState): void => {
    state = next
    for (const listener of listeners) listener()
  }
  const load = async (sessionId: string): Promise<void> => {
    const controller = new AbortController()
    request = controller
    const current = (): boolean =>
      !disposed && !controller.signal.aborted && request === controller && owner === sessionId
    try {
      const url = new URL(hostUrl(REPOSITORIES_ROUTE.slice(1)), window.location.href)
      url.searchParams.set('sessionId', sessionId)
      const response = await call(url.toString(), {
        signal: controller.signal,
        headers: { accept: 'application/json' },
      })
      if (!current()) return
      if (!response.ok) throw new Error(`http-${response.status}`)
      const index = validRepositoryIndex(JSON.parse(await readBody(response)) as unknown)
      if (!current()) return
      if (!index) throw new Error('invalid')
      settledAt = now()
      publish({ status: 'ready', index })
    } catch {
      if (current()) publish({ status: 'failed', index: undefined })
    } finally {
      if (request === controller) request = undefined
    }
  }
  const cancel = (sessionId: string): void => {
    if (owner !== sessionId) return
    request?.abort()
    request = undefined
  }
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot: (sessionId) => (disposed || (sessionId !== undefined && sessionId !== owner) ? EMPTY : state),
    ensure(sessionId, force = false) {
      if (disposed) return
      if (owner !== sessionId) {
        request?.abort()
        request = undefined
        owner = sessionId
        publish(EMPTY)
      }
      if (request) return
      if (!force && state.status === 'ready' && now() - settledAt < ttlMs) return
      publish({ status: 'loading', index: state.index })
      void load(sessionId)
    },
    cancel,
    dispose() {
      disposed = true
      request?.abort()
      request = undefined
      state = EMPTY
      listeners.clear()
    },
  }
}

export function useRepositoryIndex(
  store: RepositoryIndexStore,
  sessionId: string,
  visible: boolean,
): RepositoryIndexState {
  React.useEffect(() => {
    if (!visible) return
    store.ensure(sessionId)
    return () => store.cancel?.(sessionId)
  }, [store, sessionId, visible])
  return React.useSyncExternalStore(
    store.subscribe,
    React.useCallback(() => store.getSnapshot(sessionId), [store, sessionId]),
  )
}
