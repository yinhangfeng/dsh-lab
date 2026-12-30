import {
  ORGANIZATION_BATCH_LIMITS,
  organizationBatchCounts,
  organizationBatchExact,
  organizationBatchInteger,
  organizationBatchObject,
  parseOrganizationBatchRequest,
  validOrganizationBatchBudget,
  validOrganizationBatchItem,
  validOrganizationBatchModelChoice,
  type OrganizationBatchModelChoice,
  type OrganizationBatchJobDTO,
  type OrganizationBatchRequest,
} from '../../session-organization/batch-types.ts'
import { validOrganizationId } from '../../session-organization/types.ts'
import { isHostRouteProtocol } from '../host-origin.ts'

/** HTTP response resource safety only, not a candidate/model budget; Session logs never cross this seam. */
export const ORGANIZATION_BATCH_BODY_BYTES = 8 * 1024 * 1024
export interface OrganizationBatchCapabilities {
  readonly available: boolean
  readonly historicalReadFullLog: true
}
export type OrganizationBatchClientError =
  | 'invalid-response'
  | 'request-failed'
  | 'invalid-request'
  | 'conflict'
  | 'unavailable'
  | 'cancelled'
  | 'capacity'
  | 'not-found'
export interface OrganizationBatchClientState {
  readonly status: 'loading' | 'ready' | 'failed' | 'invalid' | 'unavailable'
  readonly jobs: readonly OrganizationBatchJobDTO[]
  readonly capabilities?: OrganizationBatchCapabilities
  readonly pending: false | 'refresh' | 'start' | 'cancel' | 'retry' | 'apply'
  readonly error?: OrganizationBatchClientError
  /** Verified browser-owned preview only, never inferred from the Host job list. */
  readonly ownedJobId?: string
  readonly ownedAttempt?: true
}
/** A bare workspace observable, not a Cordis Context, Session binding or injectable hook closure. */
export interface OrganizationBatchController {
  getSnapshot(workspaceId: string): OrganizationBatchClientState
  subscribe(workspaceId: string, notify: () => void): () => void
  retain(
    workspaceId: string,
    currentOnly?: boolean,
  ): {
    /** True only while this attempt's exact receipt can be read back from browser storage. */
    readonly persistent?: boolean
    dispose(): void
  }
  refresh(workspaceId: string, jobId?: string): void
  start(workspaceId: string, allowCreate: boolean, model?: OrganizationBatchModelChoice): Promise<boolean>
  startPreview(
    workspaceId: string,
    sessionIds: readonly string[],
    options?: { readonly reclassify?: boolean },
  ): Promise<string | undefined>
  apply(workspaceId: string, jobId: string): Promise<boolean>
  cancel(workspaceId: string, jobId: string): Promise<boolean>
  retry(workspaceId: string, jobId: string, sessionIds: readonly string[]): Promise<boolean>
  retryPreview(workspaceId: string, jobId: string, sessionIds: readonly string[]): Promise<string | undefined>
  dispose(): void
}
export interface OrganizationBatchControllerOptions {
  /** Exact batch URL, resolved by the registration layer using the deployment's Host base. */
  readonly url: () => URL
  readonly fetch: typeof fetch
  readonly document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'> | undefined
  readonly pollMs?: number
  /** Optional browser-local opaque attempt receipt; absent keeps controller tests isolated. */
  readonly storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined
}
export const ORGANIZATION_BATCH_ATTEMPT_KEY = 'dsh-dev-kit.organization-batch.attempt.v1'
interface OwnedAttempt {
  readonly requestId: string
  readonly jobId?: string
  /** Pending retry keeps its previous exact identity until the new receipt resolves. */
  readonly previousJobId?: string
  readonly previousRequestId?: string
}
export function organizationBatchAttemptKey(url: URL, workspaceId: string): string {
  return `${ORGANIZATION_BATCH_ATTEMPT_KEY}:${JSON.stringify([url.origin, url.pathname, workspaceId])}`
}
function readOwnedAttempt(
  storage: OrganizationBatchControllerOptions['storage'],
  key: string,
): OwnedAttempt | undefined {
  try {
    const text = storage?.getItem(key)
    if (!text || text.length > 2048) return undefined
    const value: unknown = JSON.parse(text)
    if (
      !organizationBatchObject(value) ||
      !organizationBatchExact(value, ['requestId'], ['jobId', 'previousJobId', 'previousRequestId']) ||
      !validOrganizationId(value.requestId) ||
      (Object.hasOwn(value, 'jobId') && !validOrganizationId(value.jobId)) ||
      (Object.hasOwn(value, 'previousJobId') &&
        (!validOrganizationId(value.previousJobId) || value.jobId !== value.previousJobId)) ||
      (Object.hasOwn(value, 'previousRequestId') &&
        (!validOrganizationId(value.previousRequestId) || !Object.hasOwn(value, 'previousJobId')))
    )
      return undefined
    return Object.freeze({
      requestId: value.requestId,
      ...(typeof value.jobId === 'string' ? { jobId: value.jobId } : {}),
      ...(typeof value.previousJobId === 'string' ? { previousJobId: value.previousJobId } : {}),
      ...(typeof value.previousRequestId === 'string' ? { previousRequestId: value.previousRequestId } : {}),
    })
  } catch {
    return undefined
  }
}
const EMPTY: OrganizationBatchClientState = Object.freeze({
  status: 'loading',
  jobs: Object.freeze([]),
  pending: false,
})
const INVALID: OrganizationBatchClientState = Object.freeze({
  ...EMPTY,
  status: 'invalid',
  error: 'invalid-request',
})
const countKeys = [
  'total',
  'pending',
  'active',
  'applied',
  'unchanged',
  'skipped',
  'failed',
  'cancelled',
  'interrupted',
] as const

/** Compose with organizationUrl/hostUrl; do not resolve against a conversation route or fixed port. */
export function organizationBatchUrl(organizationURL: URL): URL {
  const url = new URL(organizationURL.href)
  if (!isHostRouteProtocol(url.protocol) || url.search || url.hash) throw new Error('invalid-origin')
  url.pathname = `${url.pathname.replace(/\/$/u, '')}/batch`
  return url
}
export function validOrganizationBatchJob(value: unknown, workspaceId: string): value is OrganizationBatchJobDTO {
  if (
    !organizationBatchObject(value) ||
    !organizationBatchExact(
      value,
      [
        'jobId',
        'workspaceId',
        'revision',
        'state',
        'startedAt',
        'updatedAt',
        'counts',
        'items',
        'allowCreate',
        'budget',
      ],
      ['model', 'preview', 'phase', 'proposalCount'],
    ) ||
    !validOrganizationId(value.jobId) ||
    value.workspaceId !== workspaceId ||
    !validOrganizationId(value.revision) ||
    !['running', 'completed', 'cancelled', 'interrupted'].includes(String(value.state)) ||
    !organizationBatchInteger(value.startedAt) ||
    !organizationBatchInteger(value.updatedAt) ||
    value.updatedAt < value.startedAt ||
    typeof value.allowCreate !== 'boolean' ||
    !validOrganizationBatchBudget(value.budget) ||
    (Object.hasOwn(value, 'model') && !validOrganizationBatchModelChoice(value.model)) ||
    !Array.isArray(value.items) ||
    !value.items.every(validOrganizationBatchItem) ||
    new Set(value.items.map((item) => item.sessionId)).size !== value.items.length ||
    !organizationBatchObject(value.counts) ||
    !organizationBatchExact(value.counts, countKeys)
  )
    return false
  const counts = organizationBatchCounts(value.items),
    incomingCounts = value.counts
  if (!countKeys.every((key) => organizationBatchInteger(incomingCounts[key]) && incomingCounts[key] === counts[key]))
    return false
  if (Object.hasOwn(value, 'preview')) {
    if (
      value.preview !== true ||
      !['preview', 'applied'].includes(String(value.phase)) ||
      !organizationBatchInteger(value.proposalCount) ||
      value.proposalCount !== value.items.filter((item) => item.status === 'proposed').length ||
      (value.phase === 'applied' && value.proposalCount !== 0)
    )
      return false
  } else if (
    Object.hasOwn(value, 'phase') ||
    Object.hasOwn(value, 'proposalCount') ||
    value.items.some((item) => item.status === 'proposed')
  )
    return false
  return value.state === 'running' || (counts.pending === 0 && counts.active === 0)
}
function sameModelChoice(
  value: OrganizationBatchModelChoice | undefined,
  selected: OrganizationBatchModelChoice,
): boolean {
  return (
    value?.route === selected.route &&
    (selected.route === 'session' ||
      (value.route === 'explicit' && value.provider === selected.provider && value.model === selected.model))
  )
}
function validCapabilities(value: unknown): value is OrganizationBatchCapabilities {
  return (
    organizationBatchObject(value) &&
    organizationBatchExact(value, ['available', 'historicalReadFullLog']) &&
    typeof value.available === 'boolean' &&
    value.historicalReadFullLog === true
  )
}
function ownJob(job: OrganizationBatchJobDTO): OrganizationBatchJobDTO {
  return Object.freeze({
    jobId: job.jobId,
    workspaceId: job.workspaceId,
    revision: job.revision,
    state: job.state,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    allowCreate: job.allowCreate,
    ...(job.model === undefined ? {} : { model: Object.freeze({ ...job.model }) }),
    ...(job.preview === true ? { preview: true as const } : {}),
    ...(job.phase === undefined ? {} : { phase: job.phase }),
    ...(job.proposalCount === undefined ? {} : { proposalCount: job.proposalCount }),
    counts: Object.freeze({ ...job.counts }),
    budget: Object.freeze({ ...job.budget }),
    items: Object.freeze(
      job.items.map((item) =>
        Object.freeze({
          sessionId: item.sessionId,
          status: item.status,
          retryable: item.retryable,
          ...(item.stage === undefined ? {} : { stage: item.stage }),
          ...(item.code === undefined ? {} : { code: item.code }),
          ...(item.taskSetId === undefined ? {} : { taskSetId: item.taskSetId }),
          ...(item.taskSetName === undefined ? {} : { taskSetName: item.taskSetName }),
        }),
      ),
    ),
  })
}
/** Fatal UTF-8 and a byte cap apply both to streaming and fallback bodies. */
export async function readOrganizationBatchBody(response: Response, signal?: AbortSignal): Promise<unknown> {
  const declared = response.headers.get('content-length')
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > ORGANIZATION_BATCH_BODY_BYTES)) {
    await response.body?.cancel().catch(() => {})
    throw new Error('invalid-response')
  }
  const decoder = new TextDecoder('utf-8', { fatal: true }),
    reader = response.body?.getReader()
  if (!reader) {
    const bytes = await response.arrayBuffer()
    if (signal?.aborted || bytes.byteLength > ORGANIZATION_BATCH_BODY_BYTES) throw new Error('invalid-response')
    return JSON.parse(decoder.decode(bytes)) as unknown
  }
  let text = '',
    bytes = 0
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
      if (bytes > ORGANIZATION_BATCH_BODY_BYTES) throw new Error('invalid-response')
      text += decoder.decode(chunk.value, { stream: true })
    }
    if (signal?.aborted) throw new Error('cancelled')
    return JSON.parse(text + decoder.decode()) as unknown
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    signal?.removeEventListener('abort', abort)
    reader.releaseLock()
  }
}
interface Entry {
  value: OrganizationBatchClientState
  listeners: Set<() => void>
  users: number
  previewUsers: number
  currentJobId?: string | undefined
  ownedAttempt?: OwnedAttempt | undefined
  generation: number
  request?: AbortController | undefined
  timer?: ReturnType<typeof setTimeout> | undefined
}
/** Closing a lease only cancels HTTP/polling. Persisted Host work requires explicit batch-cancel. */
export function createOrganizationBatchController(
  options: OrganizationBatchControllerOptions,
): OrganizationBatchController {
  const entries = new Map<string, Entry>()
  let disposed = false,
    listening = false
  const ownerDocument = options.document ?? (typeof document === 'undefined' ? undefined : document)
  const visible = () => !ownerDocument || ownerDocument.visibilityState === 'visible'
  const active = (entry: Entry) => !disposed && entry.users > 0 && visible()
  const entryFor = (id: string) => {
    let entry = entries.get(id)
    if (!entry) {
      let ownedAttempt: OwnedAttempt | undefined
      try {
        ownedAttempt = readOwnedAttempt(options.storage, organizationBatchAttemptKey(options.url(), id))
      } catch {}
      entry = {
        value: ownedAttempt ? Object.freeze({ ...EMPTY, ownedAttempt: true as const }) : EMPTY,
        listeners: new Set(),
        users: 0,
        previewUsers: 0,
        generation: 0,
        ownedAttempt,
      }
      entries.set(id, entry)
    }
    return entry
  }
  const publish = (entry: Entry, value: OrganizationBatchClientState) => {
    entry.value = Object.freeze(value)
    for (const notify of Array.from(entry.listeners)) notify()
  }
  const saveOwnedAttempt = (id: string, entry: Entry, next: OwnedAttempt | undefined) => {
    const previous = entry.ownedAttempt
    if (previous !== undefined && next !== undefined && JSON.stringify(previous) === JSON.stringify(next)) return
    entry.ownedAttempt = next === undefined ? undefined : Object.freeze({ ...next })
    try {
      const key = organizationBatchAttemptKey(options.url(), id)
      const stored = readOwnedAttempt(options.storage, key)
      // A late acknowledgement must not overwrite/remove another tab's newer receipt.
      if (stored?.requestId !== previous?.requestId && (stored !== undefined || previous !== undefined)) return
      if (next === undefined) options.storage?.removeItem(key)
      else options.storage?.setItem(key, JSON.stringify(next))
    } catch {
      // Blocked browser storage affects reload recovery only, never the live operation.
    }
  }
  const unappliedPreview = (job: OrganizationBatchJobDTO) =>
    job.preview === true && job.phase === 'preview' && (job.state === 'running' || job.state === 'completed')
  const stop = (entry: Entry) => {
    entry.generation++
    clearTimeout(entry.timer)
    entry.timer = undefined
    entry.request?.abort()
    entry.request = undefined
    if (entry.value.pending) {
      const mutation = entry.value.pending !== 'refresh'
      publish(entry, { ...entry.value, pending: false, ...(mutation ? { status: 'failed', error: 'cancelled' } : {}) })
    }
  }
  const schedule = (id: string, entry: Entry) => {
    clearTimeout(entry.timer)
    entry.timer = undefined
    const running =
      entry.previewUsers > 0
        ? entry.value.jobs.some((job) => job.jobId === entry.currentJobId && job.state === 'running')
        : entry.value.jobs.some((job) => job.state === 'running')
    if (active(entry) && entry.value.status === 'ready' && running)
      entry.timer = setTimeout(() => {
        entry.timer = undefined
        void read(id, entry, entry.previewUsers > 0 ? entry.currentJobId : undefined)
      }, options.pollMs ?? 1500)
  }
  const fail = async (
    response: Response,
    signal: AbortSignal,
  ): Promise<Pick<OrganizationBatchClientState, 'status' | 'error'>> => {
    if ([401, 403, 503].includes(response.status)) return { status: 'unavailable', error: 'unavailable' }
    if (response.status === 409) return { status: 'failed', error: 'conflict' }
    const body = await readOrganizationBatchBody(response, signal)
    const error =
      organizationBatchObject(body) &&
      organizationBatchExact(body, ['error']) &&
      ['invalid-request', 'capacity', 'not-found', 'cancelled', 'unavailable'].includes(String(body.error))
        ? (body.error as OrganizationBatchClientError)
        : 'request-failed'
    return { status: error === 'unavailable' ? 'unavailable' : 'failed', error }
  }
  const begin = (entry: Entry, pending: OrganizationBatchClientState['pending']) => {
    clearTimeout(entry.timer)
    entry.timer = undefined
    const request = new AbortController(),
      generation = ++entry.generation
    entry.request = request
    const { error: _error, ...previous } = entry.value
    publish(entry, { ...previous, pending })
    return {
      request,
      current: () =>
        !disposed &&
        entry.users > 0 &&
        (pending !== 'refresh' || visible()) &&
        entry.generation === generation &&
        !request.signal.aborted,
    }
  }
  const finish = (id: string, entry: Entry, request: AbortController) => {
    if (entry.request !== request) return
    entry.request = undefined
    schedule(id, entry)
  }
  const read = async (id: string, entry: Entry, jobId?: string) => {
    if (!active(entry) || entry.request) return
    const owned =
      entry.previewUsers > 0 && (!jobId || jobId === entry.ownedAttempt?.jobId) ? entry.ownedAttempt : undefined
    const requestId = owned && (!owned.jobId || owned.previousJobId) ? owned.requestId : undefined
    const targetJobId = requestId ? undefined : (owned?.jobId ?? jobId)
    const single = !!requestId || !!targetJobId
    const { request, current } = begin(entry, 'refresh')
    let decoding = false
    let followup = false
    try {
      const url = new URL(options.url().href)
      url.searchParams.set('workspaceId', id)
      if (requestId) url.searchParams.set('requestId', requestId)
      else if (targetJobId) url.searchParams.set('jobId', targetJobId)
      const response = await options.fetch(url, {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: request.signal,
      })
      if (!current()) return
      if (response.status === 404 && owned) {
        saveOwnedAttempt(
          id,
          entry,
          owned.previousJobId
            ? {
                requestId: owned.previousRequestId ?? owned.requestId,
                jobId: owned.previousJobId,
              }
            : undefined,
        )
        const { ownedJobId: _job, ownedAttempt: _attempt, ...previous } = entry.value
        publish(entry, {
          ...previous,
          status: 'loading',
          pending: false,
          ...(entry.ownedAttempt ? { ownedAttempt: true as const } : {}),
        })
        followup = true
        return
      }
      if (response.status !== 200) {
        const failure = await fail(response, request.signal)
        if (current()) publish(entry, { ...entry.value, ...failure, pending: false })
        return
      }
      decoding = true
      const body = await readOrganizationBatchBody(response, request.signal)
      if (!current()) return
      if (
        !organizationBatchObject(body) ||
        !organizationBatchExact(body, [single ? 'job' : 'jobs', 'capabilities']) ||
        !validCapabilities(body.capabilities)
      )
        throw new Error('invalid-response')
      const incoming = single ? [body.job] : body.jobs
      if (
        !Array.isArray(incoming) ||
        incoming.length > ORGANIZATION_BATCH_LIMITS.jobs ||
        !incoming.every((job) => validOrganizationBatchJob(job, id)) ||
        new Set(incoming.map((job) => job.jobId)).size !== incoming.length ||
        (targetJobId && incoming[0]?.jobId !== targetJobId) ||
        (requestId && (incoming[0]?.preview !== true || incoming[0]?.jobId === owned?.previousJobId))
      )
        throw new Error('invalid-response')
      const received = incoming.map(ownJob)
      const jobs = single
        ? [...entry.value.jobs.filter((job) => job.jobId !== received[0]?.jobId), ...received].slice(
            -ORGANIZATION_BATCH_LIMITS.jobs,
          )
        : received
      if (owned) {
        if (unappliedPreview(received[0]!)) {
          saveOwnedAttempt(id, entry, { requestId: owned.requestId, jobId: received[0]!.jobId })
          entry.currentJobId = received[0]!.jobId
        } else {
          saveOwnedAttempt(id, entry, undefined)
          entry.currentJobId = undefined
        }
      }
      const ownedJob =
        entry.ownedAttempt?.jobId && !entry.ownedAttempt.previousJobId
          ? jobs.find((job) => job.jobId === entry.ownedAttempt?.jobId && unappliedPreview(job))
          : undefined
      publish(entry, {
        status: 'ready',
        pending: false,
        jobs: Object.freeze(jobs),
        capabilities: Object.freeze({ available: body.capabilities.available, historicalReadFullLog: true }),
        ...(entry.ownedAttempt ? { ownedAttempt: true as const } : {}),
        ...(ownedJob ? { ownedJobId: ownedJob.jobId } : {}),
      })
    } catch {
      if (current())
        publish(entry, {
          ...entry.value,
          status: decoding ? 'invalid' : 'failed',
          error: decoding ? 'invalid-response' : 'request-failed',
          pending: false,
        })
    } finally {
      finish(id, entry, request)
      if (followup && active(entry)) void read(id, entry)
    }
  }
  const mutate = async (
    id: string,
    action: 'start' | 'cancel' | 'retry' | 'apply',
    build: () => OrganizationBatchRequest,
  ): Promise<OrganizationBatchJobDTO | undefined> => {
    const entry = entryFor(id)
    if (
      !validOrganizationId(id) ||
      disposed ||
      entry.users === 0 ||
      (action !== 'cancel' && !visible()) ||
      entry.request ||
      entry.value.status !== 'ready' ||
      ((action === 'start' || action === 'retry') &&
        (!entry.value.capabilities?.available || entry.value.jobs.some((job) => job.state === 'running')))
    )
      return undefined
    let payload: OrganizationBatchRequest
    try {
      payload = parseOrganizationBatchRequest(build())
    } catch {
      return undefined
    }
    const retrySource =
      payload.action === 'batch-retry' ? entry.value.jobs.find((job) => job.jobId === payload.jobId) : undefined
    const previewAdmission =
      (payload.action === 'batch-start' && payload.preview === true) || retrySource?.preview === true
    const previewSessionIds =
      payload.action === 'batch-start' && payload.preview === true
        ? new Set(payload.sessionIds)
        : retrySource?.preview === true
          ? new Set(retrySource.items.map((item) => item.sessionId))
          : undefined
    if (previewAdmission) {
      const previous = entry.ownedAttempt
      saveOwnedAttempt(id, entry, {
        requestId: payload.requestId,
        ...(retrySource ? { jobId: retrySource.jobId, previousJobId: retrySource.jobId } : {}),
        ...(retrySource && previous ? { previousRequestId: previous.requestId } : {}),
      })
      const { ownedJobId: _ownedJob, ...state } = entry.value
      publish(entry, { ...state, ownedAttempt: true })
    }
    const { request, current } = begin(entry, action)
    let decoding = false
    let failure: Pick<OrganizationBatchClientState, 'status' | 'error'> | undefined
    const admit = (incoming: OrganizationBatchJobDTO, capabilities?: OrganizationBatchCapabilities) => {
      const job = ownJob(incoming),
        jobs = [...entry.value.jobs.filter((old) => old.jobId !== job.jobId), job].slice(
          -ORGANIZATION_BATCH_LIMITS.jobs,
        )
      if (previewAdmission && entry.ownedAttempt?.requestId === payload.requestId)
        saveOwnedAttempt(
          id,
          entry,
          unappliedPreview(job) ? { requestId: payload.requestId, jobId: job.jobId } : undefined,
        )
      else if (entry.ownedAttempt?.jobId === job.jobId && !unappliedPreview(job)) saveOwnedAttempt(id, entry, undefined)
      if (job.preview === true) entry.currentJobId = unappliedPreview(job) ? job.jobId : undefined
      const { ownedJobId: _ownedJob, ownedAttempt: _attempt, ...previous } = entry.value
      publish(entry, {
        ...previous,
        ...(capabilities === undefined ? {} : { capabilities: Object.freeze({ ...capabilities }) }),
        jobs: Object.freeze(jobs),
        status: 'ready',
        pending: false,
        ...(entry.ownedAttempt ? { ownedAttempt: true as const } : {}),
        ...(entry.ownedAttempt?.jobId === job.jobId && !entry.ownedAttempt.previousJobId && unappliedPreview(job)
          ? { ownedJobId: job.jobId }
          : {}),
      })
      return job
    }
    try {
      const url = new URL(options.url().href)
      if (url.search || url.hash) throw new Error('invalid-request')
      const response = await options.fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: request.signal,
      })
      if (!current()) return undefined
      if (response.status !== 200) {
        failure = await fail(response, request.signal)
        throw new Error('request-failed')
      }
      decoding = true
      const body = await readOrganizationBatchBody(response, request.signal)
      if (!current()) return undefined
      if (
        !organizationBatchObject(body) ||
        !organizationBatchExact(body, ['job']) ||
        !validOrganizationBatchJob(body.job, id) ||
        (payload.action === 'batch-start' &&
          payload.model !== undefined &&
          !sameModelChoice(body.job.model, payload.model)) ||
        (payload.action === 'batch-start' &&
          payload.preview === true &&
          (body.job.preview !== true ||
            body.job.phase !== 'preview' ||
            body.job.items.some((item) => !previewSessionIds?.has(item.sessionId)))) ||
        ((payload.action === 'batch-cancel' || payload.action === 'batch-apply') && body.job.jobId !== payload.jobId) ||
        (payload.action === 'batch-cancel' &&
          body.job.preview === true &&
          body.job.state !== 'cancelled' &&
          body.job.phase !== 'applied') ||
        (payload.action === 'batch-apply' &&
          (body.job.preview !== true || body.job.phase !== 'applied' || body.job.state !== 'completed')) ||
        (payload.action === 'batch-retry' &&
          (body.job.jobId === payload.jobId ||
            (entry.value.jobs.find((job) => job.jobId === payload.jobId)?.preview === true &&
              (body.job.preview !== true || body.job.phase !== 'preview'))))
      )
        throw new Error('invalid-response')
      return admit(body.job)
    } catch {
      if (current() && previewAdmission) {
        // Recover only this admission receipt. Never send a second start or infer
        // an identity from job history when the acknowledgement was lost.
        try {
          const lookup = new URL(options.url().href)
          lookup.searchParams.set('workspaceId', id)
          lookup.searchParams.set('requestId', payload.requestId)
          const response = await options.fetch(lookup, {
            credentials: 'same-origin',
            cache: 'no-store',
            signal: request.signal,
          })
          if (!current()) return undefined
          if (response.status === 200) {
            const body = await readOrganizationBatchBody(response, request.signal)
            if (!current()) return undefined
            if (
              !organizationBatchObject(body) ||
              !organizationBatchExact(body, ['job', 'capabilities']) ||
              !validCapabilities(body.capabilities) ||
              !validOrganizationBatchJob(body.job, id) ||
              body.job.preview !== true ||
              body.job.items.some((item) => !previewSessionIds?.has(item.sessionId)) ||
              (payload.action === 'batch-retry' && body.job.jobId === payload.jobId)
            )
              throw new Error('invalid-response')
            return admit(body.job, body.capabilities)
          }
          if (response.status === 404) {
            const attempt = entry.ownedAttempt
            if (attempt?.requestId === payload.requestId)
              saveOwnedAttempt(
                id,
                entry,
                attempt.previousJobId
                  ? {
                      requestId: attempt.previousRequestId ?? attempt.requestId,
                      jobId: attempt.previousJobId,
                    }
                  : undefined,
              )
            failure = { status: 'failed', error: 'not-found' }
          }
        } catch {
          // A second lost response is still unknown, not success or cancellation.
        }
      }
      if (current()) {
        const { ownedJobId: _ownedJob, ownedAttempt: _attempt, ...previous } = entry.value
        const ownedJob =
          entry.ownedAttempt?.jobId && !entry.ownedAttempt.previousJobId
            ? entry.value.jobs.find((job) => job.jobId === entry.ownedAttempt?.jobId && unappliedPreview(job))
            : undefined
        publish(entry, {
          ...previous,
          ...(failure ?? {
            status: decoding ? ('invalid' as const) : ('failed' as const),
            error: decoding ? ('invalid-response' as const) : ('request-failed' as const),
          }),
          pending: false,
          ...(entry.ownedAttempt ? { ownedAttempt: true as const } : {}),
          ...(ownedJob ? { ownedJobId: ownedJob.jobId } : {}),
        })
      }
      return undefined
    } finally {
      finish(id, entry, request)
    }
  }
  const visibilityChanged = () => {
    for (const [id, entry] of entries) {
      if (!visible()) {
        // An admitted mutation must acknowledge before its owner can discard it.
        // Hide stops reads/polling, not the wait that carries the new job identity.
        if (!entry.value.pending || entry.value.pending === 'refresh') stop(entry)
        else {
          clearTimeout(entry.timer)
          entry.timer = undefined
        }
      } else if (entry.users) void read(id, entry)
    }
  }
  const syncListener = () => {
    const needed = !disposed && [...entries.values()].some((entry) => entry.users > 0)
    if (needed === listening) return
    listening = needed
    if (needed) ownerDocument?.addEventListener('visibilitychange', visibilityChanged)
    else ownerDocument?.removeEventListener('visibilitychange', visibilityChanged)
  }
  const requestId = () => globalThis.crypto.randomUUID()
  const retryRequest = (
    id: string,
    jobId: string,
    sessionIds: readonly string[],
    previewOnly = false,
  ): OrganizationBatchRequest => {
    const job = entryFor(id).value.jobs.find((job) => job.jobId === jobId)
    if (
      !job ||
      job.state === 'running' ||
      (previewOnly && (job.preview !== true || job.phase !== 'preview')) ||
      !Array.isArray(sessionIds) ||
      !sessionIds.length ||
      sessionIds.some(
        (sessionId) =>
          !job.items.some((item) => item.sessionId === sessionId && item.status === 'failed' && item.retryable),
      )
    )
      throw new Error('invalid-request')
    return {
      action: 'batch-retry',
      workspaceId: id,
      jobId,
      expectedRevision: job.revision,
      requestId: requestId(),
      sessionIds: [...sessionIds],
    }
  }
  return {
    getSnapshot: (id) => (validOrganizationId(id) ? entryFor(id).value : INVALID),
    subscribe(id, notify) {
      if (!validOrganizationId(id) || disposed) return () => {}
      const entry = entryFor(id)
      entry.listeners.add(notify)
      return () => {
        entry.listeners.delete(notify)
      }
    },
    retain(id, currentOnly = false) {
      if (!validOrganizationId(id) || disposed) return { dispose() {} }
      const entry = entryFor(id)
      entry.users++
      if (currentOnly) entry.previewUsers++
      syncListener()
      if (entry.users === 1) void read(id, entry)
      let released = false
      return {
        get persistent() {
          try {
            const stored = readOwnedAttempt(options.storage, organizationBatchAttemptKey(options.url(), id))
            return (
              entry.ownedAttempt !== undefined &&
              stored !== undefined &&
              JSON.stringify(stored) === JSON.stringify(entry.ownedAttempt)
            )
          } catch {
            return false
          }
        },
        dispose() {
          if (released) return
          released = true
          entry.users = Math.max(0, entry.users - 1)
          if (currentOnly) entry.previewUsers = Math.max(0, entry.previewUsers - 1)
          if (!entry.previewUsers) entry.currentJobId = undefined
          if (!entry.users) stop(entry)
          syncListener()
        },
      }
    },
    refresh(id, jobId) {
      if (!validOrganizationId(id) || (jobId !== undefined && !validOrganizationId(jobId))) return
      void read(id, entryFor(id), jobId)
    },
    start: async (id, allowCreate, model) =>
      (await mutate(id, 'start', () => ({
        action: 'batch-start',
        workspaceId: id,
        requestId: requestId(),
        allowCreate,
        ...(model === undefined ? {} : { model }),
      }))) !== undefined,
    startPreview: async (id, sessionIds, options) => {
      if (!Array.isArray(sessionIds) || !sessionIds.length) return undefined
      return (
        await mutate(id, 'start', () => ({
          action: 'batch-start',
          workspaceId: id,
          requestId: requestId(),
          preview: true,
          sessionIds: [...sessionIds],
          // An explicit reclassify may name a Session that already has a category.
          ...(options?.reclassify === true ? { reclassify: true as const } : {}),
        }))
      )?.jobId
    },
    apply: async (id, jobId) =>
      (await mutate(id, 'apply', () => {
        const job = entryFor(id).value.jobs.find((job) => job.jobId === jobId)
        if (!job || job.state !== 'completed' || job.preview !== true || job.phase !== 'preview')
          throw new Error('invalid-request')
        return {
          action: 'batch-apply',
          workspaceId: id,
          jobId,
          expectedRevision: job.revision,
          requestId: requestId(),
        }
      })) !== undefined,
    cancel: async (id, jobId) => {
      const entry = entryFor(id)
      if (entry.value.pending === 'refresh') stop(entry)
      return (
        (await mutate(id, 'cancel', () => {
          const job = entryFor(id).value.jobs.find((job) => job.jobId === jobId)
          if (
            !job ||
            (job.state !== 'running' && !(job.state === 'completed' && job.preview === true && job.phase !== 'applied'))
          )
            throw new Error('invalid-request')
          return {
            action: 'batch-cancel',
            workspaceId: id,
            jobId,
            expectedRevision: job.revision,
            requestId: requestId(),
          }
        })) !== undefined
      )
    },
    retry: async (id, jobId, sessionIds) =>
      (await mutate(id, 'retry', () => retryRequest(id, jobId, sessionIds))) !== undefined,
    retryPreview: async (id, jobId, sessionIds) =>
      (await mutate(id, 'retry', () => retryRequest(id, jobId, sessionIds, true)))?.jobId,
    dispose() {
      if (disposed) return
      disposed = true
      for (const entry of entries.values()) {
        stop(entry)
        entry.users = 0
        entry.listeners.clear()
      }
      syncListener()
    },
  }
}
