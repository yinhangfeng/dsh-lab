import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import { OrganizationError, parseOrganizationMutation } from './store.js'
import {
  ORGANIZATION_LIMITS,
  ORGANIZATION_ROUTE,
  validOrganizationId,
  type OrganizationMutation,
  type OrganizationSnapshot,
} from './types.js'

export interface OrganizationRouteStore {
  snapshot(workspaceId: string): OrganizationSnapshot
  mutate(operation: OrganizationMutation, isCurrent?: () => boolean): Promise<OrganizationSnapshot>
}
export interface OrganizationRoute {
  (request: IncomingMessage, response: ServerResponse): Promise<void>
  /** Stop HTTP admission and abort owned body reads without closing the data Store. */
  withdraw(): void
  /** Withdraw, then wait for all already admitted handlers, including linearized puts. */
  dispose(): Promise<void>
}
export interface OrganizationRouteDeps {
  readonly store: OrganizationRouteStore
  /** Public workspace entity's already-indexed current members; no history reads. */
  readonly workspace: (workspaceId: string) => { readonly sessionIds: readonly string[] } | undefined
  /**
   * Membership for one Session. A computed scope cannot materialise every id, so
   * the owner answers the question directly; without it, `workspace().sessionIds`
   * stays authoritative.
   */
  readonly member?: ((workspaceId: string, sessionId: string) => boolean) | undefined
  /**
   * Hold the intent to file the next Session created in this Workspace. Absent on a
   * Host whose owner keeps no such state, which makes the request unavailable rather
   * than silently ignored.
   */
  readonly reserve?: ((workspaceId: string, taskSetId: string) => Promise<void> | void) | undefined
}
class RouteError extends Error {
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
    throw new RouteError('invalid-request', 415)
  const length = request.headers['content-length']
  if (
    length !== undefined &&
    (typeof length !== 'string' || !/^\d+$/.test(length) || Number(length) > ORGANIZATION_LIMITS.bodyBytes)
  )
    throw new RouteError('input-limit', 413)
  const chunks: Buffer[] = []
  let total = 0
  const abort = () => request.destroy(new RouteError('cancelled', 408))
  signal.addEventListener('abort', abort, { once: true })
  try {
    if (signal.aborted) throw new RouteError('cancelled', 408)
    for await (const chunk of request) {
      if (signal.aborted) throw new RouteError('cancelled', 408)
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += bytes.length
      if (total > ORGANIZATION_LIMITS.bodyBytes) throw new RouteError('input-limit', 413)
      chunks.push(bytes)
    }
    if (signal.aborted) throw new RouteError('cancelled', 408)
  } finally {
    signal.removeEventListener('abort', abort)
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch {
    throw new RouteError('invalid-request', 400)
  }
}
function knownWorkspace(deps: OrganizationRouteDeps, workspaceId: string): void {
  if (!deps.workspace(workspaceId)) throw new OrganizationError('not-found')
}
function currentMembers(deps: OrganizationRouteDeps, operation: OrganizationMutation): boolean {
  const workspace = deps.workspace(operation.workspaceId)
  if (!workspace) return false
  const member = (sessionId: string): boolean =>
    deps.member === undefined ? workspace.sessionIds.includes(sessionId) : deps.member(operation.workspaceId, sessionId)
  if ('sessionId' in operation && !member(operation.sessionId)) return false
  if ('beforeSessionId' in operation && operation.beforeSessionId !== null && !member(operation.beforeSessionId))
    return false
  return true
}
function statusOf(error: OrganizationError): number {
  switch (error.code) {
    case 'not-found':
      return 404
    case 'conflict':
    case 'name-exists':
    case 'locked':
      return 409
    case 'input-limit':
    case 'capacity':
      return 413
    case 'unavailable':
      return 503
    case 'cancelled':
      return 408
    default:
      return 400
  }
}
/** Raw HTTP must use Connection admission (Host/Origin/auth), not RPC remoteAccess. */
export function sessionOrganizationRoute(
  connection: Pick<HostConnectionHandle, 'admit'>,
  deps: OrganizationRouteDeps,
): OrganizationRoute {
  let withdrawn = false
  let disposal: Promise<void> | undefined
  const controllers = new Set<AbortController>()
  const active = new Set<Promise<void>>()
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
    if (withdrawn) {
      json(response, 503, { error: 'unavailable' })
      return
    }
    const cancellation = new AbortController()
    controllers.add(cancellation)
    const abort = () => cancellation.abort()
    const closed = () => {
      if (!response.writableEnded) abort()
    }
    request.once('aborted', abort)
    response.once('close', closed)
    if (request.aborted) abort()
    try {
      const url = new URL(request.url ?? '', 'http://route.invalid')
      if (url.pathname !== ORGANIZATION_ROUTE) throw new OrganizationError('not-found')
      if (request.method === 'GET') {
        const workspaceIds = url.searchParams.getAll('workspaceId'),
          revisions = url.searchParams.getAll('revision')
        if (
          workspaceIds.length !== 1 ||
          !validOrganizationId(workspaceIds[0]) ||
          revisions.length > 1 ||
          (revisions.length === 1 && !validOrganizationId(revisions[0])) ||
          [...url.searchParams.keys()].some((key) => key !== 'workspaceId' && key !== 'revision')
        )
          throw new OrganizationError('invalid-request')
        const workspaceId = workspaceIds[0]
        knownWorkspace(deps, workspaceId)
        const snapshot = deps.store.snapshot(workspaceId)
        if (revisions[0] === snapshot.revision) {
          response.writeHead(304)
          response.end()
          return
        }
        json(response, 200, { snapshot })
        return
      }
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'GET, POST' })
        response.end()
        return
      }
      if (url.search) throw new OrganizationError('invalid-request')
      const operation = parseOrganizationMutation(await body(request, cancellation.signal))
      if (cancellation.signal.aborted) throw new OrganizationError('cancelled')
      if (!currentMembers(deps, operation)) throw new OrganizationError('not-found')
      if (operation.action === 'reserve-category') {
        if (deps.reserve === undefined) throw new OrganizationError('unavailable')
        await deps.reserve(operation.workspaceId, operation.taskSetId)
        // The reservation changes nothing durable, so the caller gets the current
        // snapshot rather than a fabricated revision.
        if (!response.destroyed && !response.writableEnded)
          json(response, 200, { snapshot: deps.store.snapshot(operation.workspaceId) })
        return
      }
      const snapshot = await deps.store.mutate(
        operation,
        () => !withdrawn && !cancellation.signal.aborted && currentMembers(deps, operation),
      )
      // The guard is checked BEFORE put starts. Withdrawal after that point is
      // a later action, not a rollback of acknowledged storage IO. Report the
      // committed fact only to a still-writable response; never write after disconnect.
      if (!response.destroyed && !response.writableEnded) json(response, 200, { snapshot })
    } catch (error) {
      if (response.destroyed || response.writableEnded) return
      if (error instanceof RouteError) json(response, error.status, { error: error.code })
      else if (withdrawn || cancellation.signal.aborted) json(response, 503, { error: 'unavailable' })
      else if (error instanceof OrganizationError) json(response, statusOf(error), { error: error.code })
      else json(response, 503, { error: 'unavailable' })
    } finally {
      request.removeListener('aborted', abort)
      response.removeListener('close', closed)
      controllers.delete(cancellation)
      cancellation.abort()
    }
  }
  const handler = ((request: IncomingMessage, response: ServerResponse): Promise<void> => {
    // Publish ownership before running admission/response callbacks, which may
    // re-enter withdrawal. No body is consumed before serve's owner admission.
    const operation = Promise.resolve().then(() => serve(request, response))
    active.add(operation)
    void operation.then(
      () => active.delete(operation),
      () => active.delete(operation),
    )
    return operation
  }) as OrganizationRoute
  handler.withdraw = () => {
    if (withdrawn) return
    withdrawn = true
    for (const controller of controllers) controller.abort()
  }
  handler.dispose = () => {
    if (disposal) return disposal
    handler.withdraw()
    disposal = Promise.allSettled(active).then(() => undefined)
    return disposal
  }
  return handler
}
