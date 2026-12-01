import {
  ORGANIZATION_LIMITS as LIMITS,
  ORGANIZATION_ROUTE,
  validOrganizationId,
  validTaskSetDraft,
  validWorkspaceDefaults,
  type OrganizationClientController,
  type OrganizationClientState,
  type OrganizationErrorCode,
  type OrganizationSnapshot,
} from '../../session-organization/types.ts'
import { isHostRouteProtocol } from '../host-origin.ts'

const EMPTY: OrganizationClientState = Object.freeze({ status: 'loading', pending: false })
const INVALID: OrganizationClientState = Object.freeze({ status: 'invalid', pending: false, error: 'invalid-request' })
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const natural = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && !value.includes('\0')

/** Validate the complete response, including unique identities and internal references. */
export function validOrganizationSnapshot(value: unknown, workspaceId: string): value is OrganizationSnapshot {
  if (
    !record(value) ||
    value.schemaVersion !== 1 ||
    value.workspaceId !== workspaceId ||
    !text(value.revision, 256) ||
    !value.revision ||
    !natural(value.rosterRevision) ||
    (Object.hasOwn(value, 'classificationEnabled') && typeof value.classificationEnabled !== 'boolean') ||
    (Object.hasOwn(value, 'defaults') && !validWorkspaceDefaults(value.defaults)) ||
    !Array.isArray(value.taskSets) ||
    value.taskSets.length > LIMITS.taskSets ||
    !Array.isArray(value.assignments) ||
    value.assignments.length > LIMITS.assignments ||
    !Array.isArray(value.sessionOrder) ||
    value.sessionOrder.length > LIMITS.assignments
  )
    return false
  const groups = new Set<string>(),
    assigned = new Set<string>(),
    ordered = new Set<string>()
  for (const group of value.taskSets) {
    if (
      !record(group) ||
      !validOrganizationId(group.id) ||
      groups.has(group.id) ||
      !validTaskSetDraft({
        name: group.name,
        description: group.description,
        ...(Object.hasOwn(group, 'prompt') ? { prompt: group.prompt } : {}),
        ...(Object.hasOwn(group, 'agentPreset') ? { agentPreset: group.agentPreset } : {}),
      }) ||
      !natural(group.createdAt) ||
      !natural(group.updatedAt)
    )
      return false
    groups.add(group.id)
  }
  for (const assignment of value.assignments) {
    if (
      !record(assignment) ||
      assignment.workspaceId !== workspaceId ||
      !validOrganizationId(assignment.sessionId) ||
      assigned.has(assignment.sessionId) ||
      !(
        assignment.taskSetId === null ||
        (typeof assignment.taskSetId === 'string' && groups.has(assignment.taskSetId))
      ) ||
      !(assignment.source === 'manual' || assignment.source === 'automatic') ||
      typeof assignment.locked !== 'boolean' ||
      !text(assignment.reason, LIMITS.reason) ||
      !natural(assignment.revision) ||
      !natural(assignment.updatedAt) ||
      !(assignment.inputSeq === undefined || natural(assignment.inputSeq))
    )
      return false
    assigned.add(assignment.sessionId)
  }
  for (const id of value.sessionOrder) {
    if (!validOrganizationId(id) || ordered.has(id)) return false
    ordered.add(id)
  }
  return true
}

/** Admit only detached pure DTO fields; every exposed container and row is immutable at runtime. */
function freezeOrganizationSnapshot(snapshot: OrganizationSnapshot): OrganizationSnapshot {
  return Object.freeze({
    schemaVersion: snapshot.schemaVersion,
    workspaceId: snapshot.workspaceId,
    revision: snapshot.revision,
    rosterRevision: snapshot.rosterRevision,
    ...(snapshot.classificationEnabled === undefined ? {} : { classificationEnabled: snapshot.classificationEnabled }),
    taskSets: Object.freeze(
      snapshot.taskSets.map((item) =>
        Object.freeze({
          id: item.id,
          name: item.name,
          description: item.description,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
          ...(item.prompt === undefined ? {} : { prompt: item.prompt }),
          ...(item.agentPreset === undefined ? {} : { agentPreset: item.agentPreset }),
        }),
      ),
    ),
    assignments: Object.freeze(
      snapshot.assignments.map((item) =>
        Object.freeze({
          workspaceId: item.workspaceId,
          sessionId: item.sessionId,
          taskSetId: item.taskSetId,
          source: item.source,
          locked: item.locked,
          reason: item.reason,
          revision: item.revision,
          updatedAt: item.updatedAt,
          ...(item.inputSeq === undefined ? {} : { inputSeq: item.inputSeq }),
        }),
      ),
    ),
    sessionOrder: Object.freeze([...snapshot.sessionOrder]),
    ...(snapshot.defaults === undefined ? {} : { defaults: Object.freeze({ ...snapshot.defaults }) }),
  })
}

/** Resolve relative to the deployment base, not the current browser route or a fixed port. */
export function organizationUrl(baseURI: string, origin?: string): URL {
  const base = new URL(baseURI),
    url = new URL(ORGANIZATION_ROUTE.slice(1), base)
  if (!isHostRouteProtocol(url.protocol) || url.origin !== base.origin || (origin && url.origin !== origin))
    throw new Error('invalid-origin')
  return url
}

/** Bounded raw bytes + fatal UTF-8, including fallback responses without a readable stream. */
export async function readOrganizationBody(response: Response, signal?: AbortSignal): Promise<unknown> {
  const declared = response.headers.get('content-length')
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > LIMITS.snapshotBytes)) {
    await response.body?.cancel().catch(() => {})
    throw new Error('invalid-body')
  }
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let body = '',
    bytes = 0
  const reader = response.body?.getReader()
  if (!reader) {
    const buffer = await response.arrayBuffer()
    if (signal?.aborted || buffer.byteLength > LIMITS.snapshotBytes) throw new Error('invalid-body')
    return JSON.parse(decoder.decode(buffer)) as unknown
  }
  const abort = () => {
    void reader.cancel().catch(() => {})
  }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    for (;;) {
      if (signal?.aborted) throw new Error('cancelled')
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > LIMITS.snapshotBytes) throw new Error('invalid-body')
      body += decoder.decode(chunk.value, { stream: true })
    }
    if (signal?.aborted) throw new Error('cancelled')
    return JSON.parse(body + decoder.decode()) as unknown
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    signal?.removeEventListener('abort', abort)
    reader.releaseLock()
  }
}

export interface OrganizationControllerOptions {
  readonly url: () => URL
  readonly fetch: typeof fetch
  readonly document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'> | undefined
  readonly pollMs?: number
}
interface Entry {
  value: OrganizationClientState
  listeners: Set<() => void>
  users: number
  generation: number
  request?: AbortController | undefined
  timer?: ReturnType<typeof setTimeout> | undefined
}
const errors: readonly OrganizationErrorCode[] = [
  'invalid-request',
  'input-limit',
  'not-found',
  'conflict',
  'name-exists',
  'capacity',
  'locked',
  'cancelled',
  'unavailable',
]

/** One shared cache per module-on lifetime; no Session binding or native resource ownership. */
export function createOrganizationController(options: OrganizationControllerOptions): OrganizationClientController {
  const entries = new Map<string, Entry>()
  let disposed = false,
    listening = false
  const visible = () => !options.document || options.document.visibilityState === 'visible'
  const active = (entry: Entry) => !disposed && entry.users > 0 && visible()
  const publish = (entry: Entry, value: OrganizationClientState) => {
    // A 304 refresh and a repeated error produce an identical state; republishing
    // a fresh object would re-render every row on the five-second poll.
    const previous = entry.value
    if (
      previous.status === value.status &&
      previous.snapshot === value.snapshot &&
      previous.pending === value.pending &&
      previous.error === value.error
    )
      return
    entry.value = Object.freeze(value)
    for (const listener of entry.listeners) listener()
  }
  const entryFor = (id: string): Entry => {
    let entry = entries.get(id)
    if (!entry) {
      entry = { value: EMPTY, listeners: new Set(), users: 0, generation: 0 }
      entries.set(id, entry)
    }
    return entry
  }
  const stop = (entry: Entry) => {
    entry.generation++
    clearTimeout(entry.timer)
    entry.timer = undefined
    entry.request?.abort()
    entry.request = undefined
    if (entry.value.pending) publish(entry, { ...entry.value, pending: false, status: 'failed', error: 'cancelled' })
  }
  const schedule = (id: string, entry: Entry) => {
    if (active(entry) && entry.value.status !== 'unavailable')
      entry.timer = setTimeout(() => {
        entry.timer = undefined
        void poll(id, entry)
      }, options.pollMs ?? 5000)
  }
  const failure = async (
    response: Response,
    signal: AbortSignal,
  ): Promise<Pick<OrganizationClientState, 'status' | 'error'>> => {
    if ([401, 403, 503].includes(response.status)) return { status: 'unavailable', error: 'unavailable' }
    const body = await readOrganizationBody(response, signal)
    const code =
      record(body) && errors.includes(body.error as OrganizationErrorCode)
        ? (body.error as OrganizationErrorCode)
        : undefined
    if (!code) return { status: 'invalid', error: 'invalid-request' }
    return { status: 'failed', error: response.status === 409 && code !== 'name-exists' ? 'conflict' : code }
  }
  const poll = async (id: string, entry: Entry) => {
    if (!active(entry) || entry.request) return
    clearTimeout(entry.timer)
    entry.timer = undefined
    const request = new AbortController(),
      generation = ++entry.generation
    entry.request = request
    const current = () => active(entry) && generation === entry.generation && !request.signal.aborted
    let validating = false
    try {
      const url = options.url()
      url.searchParams.set('workspaceId', id)
      const previous = entry.value.snapshot
      if (previous) url.searchParams.set('revision', previous.revision)
      const response = await options.fetch(url, {
        credentials: 'same-origin',
        signal: request.signal,
        headers: { Accept: 'application/json' },
      })
      if (!current()) return
      validating = true
      if (response.status === 304) {
        if (!previous) throw new Error('invalid-304')
        publish(entry, { status: 'ready', snapshot: previous, pending: false })
      } else if (response.status !== 200) {
        const next = await failure(response, request.signal)
        if (current()) publish(entry, { ...entry.value, ...next, pending: false })
      } else {
        const body = await readOrganizationBody(response, request.signal)
        if (!record(body) || !validOrganizationSnapshot(body.snapshot, id)) throw new Error('invalid-body')
        if (current())
          publish(entry, { status: 'ready', snapshot: freezeOrganizationSnapshot(body.snapshot), pending: false })
      }
    } catch {
      if (current())
        publish(entry, {
          ...entry.value,
          status: validating ? 'invalid' : 'failed',
          error: 'invalid-request',
          pending: false,
        })
    } finally {
      if (generation === entry.generation) {
        entry.request = undefined
        schedule(id, entry)
      }
    }
  }
  const visibility = () => {
    for (const [id, entry] of entries) {
      if (visible()) void poll(id, entry)
      else stop(entry)
    }
  }
  const syncListener = () => {
    const needed = !disposed && [...entries.values()].some((entry) => entry.users > 0)
    if (needed === listening) return
    listening = needed
    if (needed) options.document?.addEventListener('visibilitychange', visibility)
    else options.document?.removeEventListener('visibilitychange', visibility)
  }
  return {
    getSnapshot: (id) => (validOrganizationId(id) ? (entries.get(id)?.value ?? EMPTY) : INVALID),
    subscribe: (id, listener) => {
      if (disposed || !validOrganizationId(id)) return () => {}
      const entry = entryFor(id)
      entry.listeners.add(listener)
      return () => {
        entry.listeners.delete(listener)
      }
    },
    retain: (id) => {
      if (disposed || !validOrganizationId(id)) return { dispose: () => {} }
      const entry = entryFor(id)
      entry.users++
      syncListener()
      void poll(id, entry)
      let released = false
      return {
        dispose: () => {
          if (released) return
          released = true
          entry.users--
          if (!entry.users) stop(entry)
          syncListener()
        },
      }
    },
    refresh: (id) => {
      const entry = entries.get(id)
      if (entry && !entry.value.pending) {
        stop(entry)
        void poll(id, entry)
      }
    },
    mutate: async (operation) => {
      const id = operation.workspaceId,
        entry = entries.get(id)
      if (!entry || !active(entry) || entry.value.pending || entry.value.status !== 'ready' || !entry.value.snapshot)
        return false
      const body = JSON.stringify(operation)
      if (new TextEncoder().encode(body).byteLength > LIMITS.bodyBytes) return false
      stop(entry)
      const request = new AbortController(),
        generation = ++entry.generation
      entry.request = request
      publish(entry, { status: 'ready', snapshot: entry.value.snapshot, pending: true })
      const current = () => active(entry) && generation === entry.generation && !request.signal.aborted
      let validating = false
      try {
        const response = await options.fetch(options.url(), {
          method: 'POST',
          credentials: 'same-origin',
          signal: request.signal,
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body,
        })
        if (!current()) return false
        validating = true
        if (response.status !== 200) {
          const next = await failure(response, request.signal)
          if (current()) publish(entry, { ...entry.value, ...next, pending: false })
          return false
        }
        const result = await readOrganizationBody(response, request.signal)
        if (!record(result) || !validOrganizationSnapshot(result.snapshot, id)) throw new Error('invalid-body')
        if (!current()) return false
        publish(entry, { status: 'ready', snapshot: freezeOrganizationSnapshot(result.snapshot), pending: false })
        return true
      } catch {
        if (current())
          publish(entry, {
            ...entry.value,
            status: validating ? 'invalid' : 'failed',
            error: 'invalid-request',
            pending: false,
          })
        return false
      } finally {
        if (generation === entry.generation) {
          entry.request = undefined
          schedule(id, entry)
        }
      }
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      for (const entry of entries.values()) {
        stop(entry)
        entry.listeners.clear()
      }
      syncListener()
      entries.clear()
    },
  }
}

/**
 * A fresh request id. `crypto.randomUUID` needs a secure context; on a plain-HTTP
 * origin the browser still provides `getRandomValues`, so fall back to a v4-shaped
 * id instead of failing every category operation.
 */
export function organizationRequestId(): string {
  const crypto = globalThis.crypto
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID()
  const bytes = new Uint8Array(16)
  if (typeof crypto?.getRandomValues !== 'function') throw new Error('no-random-source')
  crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
