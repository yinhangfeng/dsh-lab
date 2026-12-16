import type { RequestAdmission } from '../admission.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  ORGANIZATION_STATE_ROUTE,
  SessionTaskStateError,
  type SessionTaskStateDTO,
  type SessionTaskStateStore,
} from './task-state.js'
import { ENGAGED_HEADER } from './task-state-types.js'
import { ORGANIZATION_LIMITS, validOrganizationId } from './types.js'

export interface OrganizationStateRouteDependencies {
  readonly states: Pick<SessionTaskStateStore, 'list' | 'acknowledge' | 'view' | 'engage' | 'live'>
}
export interface OrganizationStateRoute {
  (request: IncomingMessage, response: ServerResponse): Promise<void>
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
async function body(request: IncomingMessage, signal: AbortSignal): Promise<unknown> {
  if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    throw new BodyError('invalid-request', 415)
  const length = request.headers['content-length']
  if (
    length !== undefined &&
    (typeof length !== 'string' || !/^\d+$/.test(length) || Number(length) > ORGANIZATION_LIMITS.bodyBytes)
  )
    throw new BodyError('input-limit', 413)
  const chunks: Buffer[] = []
  let total = 0
  const abort = () => request.destroy(new BodyError('cancelled', 408))
  signal.addEventListener('abort', abort, { once: true })
  try {
    if (signal.aborted) throw new BodyError('cancelled', 408)
    for await (const chunk of request) {
      if (signal.aborted) throw new BodyError('cancelled', 408)
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += bytes.length
      if (total > ORGANIZATION_LIMITS.bodyBytes) throw new BodyError('input-limit', 413)
      chunks.push(bytes)
    }
  } finally {
    signal.removeEventListener('abort', abort)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new BodyError('invalid-request', 400)
  }
}
const INTENT_KEYS = ['action', 'sessionId'] as const
type Intent =
  | { readonly action: 'ack' | 'view' | 'live'; readonly sessionId: string; readonly waiting?: boolean }
  | { readonly action: 'engage'; readonly sessionId: string | null }
function intent(value: unknown): Intent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BodyError('invalid-request', 400)
  const record = value as Record<string, unknown>
  const action = record.action
  if (action === 'engage') {
    if (Object.keys(record).length !== INTENT_KEYS.length) throw new BodyError('invalid-request', 400)
    if (record.sessionId !== null && (typeof record.sessionId !== 'string' || !validOrganizationId(record.sessionId)))
      throw new BodyError('invalid-request', 400)
    return { action: 'engage', sessionId: record.sessionId as string | null }
  }
  if (action === 'live') {
    if (Object.keys(record).length !== INTENT_KEYS.length + 1) throw new BodyError('invalid-request', 400)
    if (typeof record.sessionId !== 'string' || !validOrganizationId(record.sessionId))
      throw new BodyError('invalid-request', 400)
    if (typeof record.waiting !== 'boolean') throw new BodyError('invalid-request', 400)
    return { action: 'live', sessionId: record.sessionId, waiting: record.waiting }
  }
  if (
    Object.keys(record).length !== INTENT_KEYS.length ||
    (action !== 'ack' && action !== 'view') ||
    typeof record.sessionId !== 'string' ||
    !validOrganizationId(record.sessionId)
  )
    throw new BodyError('invalid-request', 400)
  return { action, sessionId: record.sessionId }
}
const STATUS: Record<string, number> = {
  'invalid-request': 400,
  capacity: 409,
  unavailable: 503,
  cancelled: 408,
}
/** Exact owned path for Host-owned Session task states; suffixes fail closed. */
export function sessionOrganizationStateRoute(
  connection: RequestAdmission,
  dependencies: OrganizationStateRouteDependencies,
): OrganizationStateRoute {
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
    const controller = new AbortController()
    const abort = () => controller.abort()
    const drop = () => {
      if (!response.writableEnded) abort()
    }
    controllers.add(controller)
    request.once('aborted', abort)
    response.once('close', drop)
    try {
      if (closed) throw new SessionTaskStateError('unavailable')
      const url = new URL(request.url ?? '', 'http://route.invalid')
      if (url.pathname !== ORGANIZATION_STATE_ROUTE) throw new SessionTaskStateError('invalid-request')
      if (request.method === 'GET') {
        if ([...url.searchParams.keys()].length > 0) throw new SessionTaskStateError('invalid-request')
        // Renew the caller's claim before reading, so the list it gets back already reflects
        // the engagement this poll just proved.
        const claim = request.headers[ENGAGED_HEADER]
        if (typeof claim === 'string') await dependencies.states.engage(claim === '' ? null : claim, () => !closed)
        json(response, 200, { states: dependencies.states.list() satisfies readonly SessionTaskStateDTO[] })
        return
      }
      if (request.method !== 'POST') throw new SessionTaskStateError('invalid-request')
      const command = intent(await body(request, controller.signal))
      const current = () => !closed
      if (command.action === 'ack') {
        json(response, 200, { state: await dependencies.states.acknowledge(command.sessionId, current) })
        return
      }
      if (command.action === 'view') {
        await dependencies.states.view(command.sessionId, current)
        json(response, 200, { ok: true })
        return
      }
      if (command.action === 'engage') {
        await dependencies.states.engage(command.sessionId, current)
        json(response, 200, { ok: true })
        return
      }
      await dependencies.states.live(command.sessionId, command.waiting === true, current)
      json(response, 200, { ok: true })
    } catch (error) {
      const code = error instanceof SessionTaskStateError ? error.code : undefined
      if (code !== undefined) {
        json(response, STATUS[code] ?? 503, { error: code })
        return
      }
      const status = error instanceof BodyError ? error.status : 503
      json(response, status, { error: error instanceof BodyError ? error.code : 'unavailable' })
    } finally {
      controllers.delete(controller)
      request.off('aborted', abort)
      response.off('close', drop)
    }
  }
  const route = ((request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (closed) {
      response.writeHead(503)
      response.end()
      return Promise.resolve()
    }
    const run = serve(request, response)
    active.add(run)
    return run.finally(() => active.delete(run))
  }) as OrganizationStateRoute
  route.dispose = () => {
    if (disposal) return disposal
    closed = true
    for (const controller of controllers) controller.abort()
    disposal = Promise.allSettled([...active]).then(() => undefined)
    return disposal
  }
  return route
}
