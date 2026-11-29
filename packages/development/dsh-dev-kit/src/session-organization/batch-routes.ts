import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import { OrganizationAuditError } from './audit-store.js'
import { OrganizationBatchError, type OrganizationBatchRunner } from './batch.js'
import { parseOrganizationBatchRequest, type OrganizationBatchJobDTO } from './batch-types.js'
import { ORGANIZATION_LIMITS, ORGANIZATION_ROUTE, validOrganizationId } from './types.js'

export const ORGANIZATION_BATCH_ROUTE = `${ORGANIZATION_ROUTE}/batch`
/** Parent registers only these owned paths; suffixes fail closed in the handler. */
export const ORGANIZATION_BATCH_PATHS = Object.freeze([
  Object.freeze({ kind: 'exact' as const, path: ORGANIZATION_BATCH_ROUTE }),
  Object.freeze({ kind: 'prefix' as const, path: `${ORGANIZATION_BATCH_ROUTE}/` }),
])
export interface OrganizationBatchCapabilities {
  readonly available: boolean
  readonly historicalReadFullLog: true
}
export interface OrganizationBatchListResponse {
  readonly jobs: readonly OrganizationBatchJobDTO[]
  readonly capabilities: OrganizationBatchCapabilities
}
export interface OrganizationBatchJobResponse {
  readonly job: OrganizationBatchJobDTO
}
export interface OrganizationBatchJobStatusResponse extends OrganizationBatchJobResponse {
  readonly capabilities: OrganizationBatchCapabilities
}
export interface OrganizationBatchRouteDependencies {
  readonly runner: Pick<OrganizationBatchRunner, 'start' | 'status' | 'list' | 'cancel' | 'retry'> &
    Partial<Pick<OrganizationBatchRunner, 'apply' | 'byRequest'>>
  /** Model module readiness supplied by Parent; GET must not imply a disabled model can start work. */
  readonly canRun: () => boolean
}
export interface OrganizationBatchRoute {
  (request: IncomingMessage, response: ServerResponse): Promise<void>
  /** Withdraw new route work, abort body reads, drain actual requests; does not cancel Host jobs. */
  dispose(): Promise<void>
}
class BodyError extends Error {
  constructor(
    readonly code: 'invalid-request' | 'input-limit' | 'cancelled',
    readonly status: number,
  ) {
    super(code)
  }
}
function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}
function strictJson(text: string): unknown {
  const stack: Array<Set<string> | null> = []
  for (let index = 0; index < text.length; index++) {
    const point = text[index]
    if (point === '{' || point === '[') {
      if (stack.length >= 64) throw new BodyError('invalid-request', 400)
      stack.push(point === '{' ? new Set() : null)
    } else if (point === '}' || point === ']') stack.pop()
    else if (point === '"') {
      const start = index++
      for (; index < text.length; index++) {
        if (text[index] === '\\') index++
        else if (text[index] === '"') break
      }
      let after = index + 1
      while (after < text.length && /\s/u.test(text[after]!)) after++
      const keys = stack.at(-1)
      if (text[after] === ':' && keys) {
        const key = JSON.parse(text.slice(start, index + 1)) as string
        if (keys.has(key)) throw new BodyError('invalid-request', 400)
        keys.add(key)
      }
    }
  }
  return JSON.parse(text)
}
async function readBody(request: IncomingMessage, signal: AbortSignal): Promise<unknown> {
  if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    throw new BodyError('invalid-request', 415)
  const length = request.headers['content-length']
  if (
    length !== undefined &&
    (typeof length !== 'string' || !/^\d+$/.test(length) || Number(length) > ORGANIZATION_LIMITS.bodyBytes)
  )
    throw new BodyError('input-limit', 413)
  const chunks: Buffer[] = []
  let bytes = 0
  const abort = () => request.destroy(new BodyError('cancelled', 408))
  signal.addEventListener('abort', abort, { once: true })
  try {
    if (signal.aborted) throw new BodyError('cancelled', 408)
    for await (const chunk of request) {
      if (signal.aborted) throw new BodyError('cancelled', 408)
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buffer.length
      if (bytes > ORGANIZATION_LIMITS.bodyBytes) throw new BodyError('input-limit', 413)
      chunks.push(buffer)
    }
    try {
      return strictJson(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    } catch {
      throw new BodyError('invalid-request', 400)
    }
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
function errorStatus(code: string): number {
  return code === 'not-found'
    ? 404
    : code === 'conflict'
      ? 409
      : code === 'capacity'
        ? 413
        : code === 'unavailable' || code === 'unknown-state'
          ? 503
          : code === 'cancelled'
            ? 408
            : 400
}
/** Public DTO allow-list: even a replaced owner port cannot accidentally leak a private audit record. */
function safeJob(job: OrganizationBatchJobDTO): OrganizationBatchJobDTO {
  return Object.freeze({
    jobId: job.jobId,
    workspaceId: job.workspaceId,
    revision: job.revision,
    state: job.state,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    counts: Object.freeze({
      total: job.counts.total,
      pending: job.counts.pending,
      active: job.counts.active,
      applied: job.counts.applied,
      unchanged: job.counts.unchanged,
      skipped: job.counts.skipped,
      failed: job.counts.failed,
      cancelled: job.counts.cancelled,
      interrupted: job.counts.interrupted,
    }),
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
    allowCreate: job.allowCreate,
    ...(job.preview ? { preview: true as const, phase: job.phase, proposalCount: job.proposalCount } : {}),
    budget: Object.freeze({
      maxAttempts: job.budget.maxAttempts,
      maxTotalInputBytes: job.budget.maxTotalInputBytes,
      maxOutputTokens: job.budget.maxOutputTokens,
      timeoutMs: job.budget.timeoutMs,
    }),
    ...(job.model === undefined
      ? {}
      : {
          model: Object.freeze(
            job.model.route === 'session'
              ? { route: 'session' as const }
              : { route: 'explicit' as const, provider: job.model.provider, model: job.model.model },
          ),
        }),
  })
}
export function sessionOrganizationBatchRoute(
  connection: Pick<HostConnectionHandle, 'admit'>,
  dependencies: OrganizationBatchRouteDependencies,
): OrganizationBatchRoute {
  let closed = false
  let disposal: Promise<void> | undefined
  const controllers = new Set<AbortController>(),
    active = new Set<Promise<void>>()
  const serve = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    const admission = connection.admit(request)
    if ('rejection' in admission) {
      response.writeHead(admission.rejection)
      response.end()
      return
    }
    if (admission.peer.principal.kind !== 'owner') {
      response.writeHead(403)
      response.end()
      return
    }
    const controller = new AbortController()
    const abort = () => controller.abort()
    const drop = () => {
      if (!response.writableEnded) abort()
    }
    controllers.add(controller)
    request.once('aborted', abort)
    response.once('close', drop)
    try {
      if (closed) throw new OrganizationBatchError('unavailable')
      const url = new URL(request.url ?? '', 'http://route.invalid')
      if (url.pathname !== ORGANIZATION_BATCH_ROUTE) throw new OrganizationBatchError('not-found')
      if (request.method === 'GET') {
        const workspaceIds = url.searchParams.getAll('workspaceId'),
          jobIds = url.searchParams.getAll('jobId'),
          requestIds = url.searchParams.getAll('requestId')
        if (
          workspaceIds.length > 1 ||
          jobIds.length > 1 ||
          requestIds.length > 1 ||
          workspaceIds.some((id) => !validOrganizationId(id)) ||
          jobIds.some((id) => !validOrganizationId(id)) ||
          requestIds.some((id) => !validOrganizationId(id)) ||
          (workspaceIds.length === 0 && jobIds.length === 0) ||
          (requestIds.length > 0 && (workspaceIds.length !== 1 || jobIds.length > 0)) ||
          [...url.searchParams.keys()].some((key) => key !== 'workspaceId' && key !== 'jobId' && key !== 'requestId')
        )
          throw new OrganizationBatchError('invalid-request')
        if (requestIds.length) {
          if (!dependencies.runner.byRequest) throw new OrganizationBatchError('unavailable')
          const job = await dependencies.runner.byRequest(workspaceIds[0]!, requestIds[0]!)
          if (!job) throw new OrganizationBatchError('not-found')
          json(response, 200, {
            job: safeJob(job),
            capabilities: { available: dependencies.canRun() === true, historicalReadFullLog: true },
          } satisfies OrganizationBatchJobStatusResponse)
        } else if (jobIds.length) {
          const job = dependencies.runner.status(jobIds[0]!)
          if (!job || (workspaceIds.length && job.workspaceId !== workspaceIds[0]))
            throw new OrganizationBatchError('not-found')
          json(response, 200, {
            job: safeJob(job),
            capabilities: {
              available: dependencies.canRun() === true,
              historicalReadFullLog: true,
            },
          } satisfies OrganizationBatchJobStatusResponse)
        } else {
          const jobs = dependencies.runner.list(workspaceIds[0]!)
          json(response, 200, {
            jobs: jobs.map(safeJob),
            capabilities: {
              available: dependencies.canRun() === true,
              historicalReadFullLog: true,
            },
          } satisfies OrganizationBatchListResponse)
        }
        return
      }
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'GET, POST' })
        response.end()
        return
      }
      if (url.search) throw new OrganizationBatchError('invalid-request')
      let parsed: ReturnType<typeof parseOrganizationBatchRequest>
      try {
        parsed = parseOrganizationBatchRequest(await readBody(request, controller.signal))
      } catch (error) {
        if (error instanceof BodyError) throw error
        throw new OrganizationBatchError('invalid-request')
      }
      if (closed) throw new OrganizationBatchError('unavailable')
      if (controller.signal.aborted) throw new BodyError('cancelled', 408)
      if ((parsed.action === 'batch-start' || parsed.action === 'batch-retry') && !dependencies.canRun())
        throw new OrganizationBatchError('unavailable')
      if (parsed.action === 'batch-apply' && !dependencies.runner.apply) throw new OrganizationBatchError('unavailable')
      // The owner's explicit Host job outlives this HTTP wait. Dropping the request is NOT batch-cancel.
      const job = await (parsed.action === 'batch-start'
        ? dependencies.runner.start({ ...parsed, preview: true })
        : parsed.action === 'batch-cancel'
          ? dependencies.runner.cancel(parsed)
          : parsed.action === 'batch-apply'
            ? dependencies.runner.apply!(parsed)
            : dependencies.runner.retry(parsed))
      if (!response.destroyed && !response.writableEnded)
        json(response, 200, { job: safeJob(job) } satisfies OrganizationBatchJobResponse)
    } catch (error) {
      if (response.destroyed || response.writableEnded) return
      if (error instanceof BodyError) json(response, error.status, { error: error.code })
      else if (error instanceof OrganizationBatchError || error instanceof OrganizationAuditError)
        json(response, errorStatus(error.code), { error: error.code === 'unknown-state' ? 'unavailable' : error.code })
      else json(response, 503, { error: 'unavailable' })
    } finally {
      request.removeListener('aborted', abort)
      response.removeListener('close', drop)
      controllers.delete(controller)
      controller.abort()
    }
  }
  const handler = ((request: IncomingMessage, response: ServerResponse) => {
    const operation = serve(request, response)
    active.add(operation)
    void operation.then(
      () => active.delete(operation),
      () => active.delete(operation),
    )
    return operation
  }) as OrganizationBatchRoute
  handler.dispose = () => {
    if (disposal) return disposal
    closed = true
    for (const controller of controllers) controller.abort()
    disposal = Promise.allSettled(active).then(() => {})
    return disposal
  }
  return handler
}
