/**
 * Read-only module status. The automatic classification can be switched on and still
 * do nothing — the session-title provider may already belong to another plugin — and a
 * silent switch is worse than a disabled one. This route exists so the UI can say why.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import { ORGANIZATION_ROUTE } from './types.js'

export const ORGANIZATION_STATUS_ROUTE = `${ORGANIZATION_ROUTE}/status`
/** Parent registers only these owned paths; suffixes fail closed in the handler. */
export const ORGANIZATION_STATUS_PATHS = Object.freeze([
  Object.freeze({ kind: 'exact' as const, path: ORGANIZATION_STATUS_ROUTE }),
])

export interface OrganizationStatusResponse {
  /** Whether the module is mounted and its model faces are usable right now. */
  readonly available: boolean
  /** Whether automatic title+classification generation actually owns the title provider. */
  readonly automaticReady: boolean
  /** Closed vocabulary; absent while everything is healthy. */
  readonly reason?: string
}

export interface OrganizationStatusRouteDependencies {
  /** Read at request time: the module may mount, remount or fail after registration. */
  readonly status: () => { readonly available: boolean; readonly automaticReady: boolean; readonly reason?: string }
}

export interface OrganizationStatusRoute {
  (request: IncomingMessage, response: ServerResponse): Promise<void>
  dispose(): Promise<void>
}

export function sessionOrganizationStatusRoute(
  connection: Pick<HostConnectionHandle, 'admit'>,
  dependencies: OrganizationStatusRouteDependencies,
): OrganizationStatusRoute {
  let closed = false
  const serve = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    const admission = connection.admit(request)
    if ('rejection' in admission) {
      response.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify({ error: 'forbidden' }))
      return
    }
    try {
      const url = new URL(request.url ?? '', 'http://route.invalid')
      if (url.pathname !== ORGANIZATION_STATUS_ROUTE || url.search !== '' || request.method !== 'GET') {
        response.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', Allow: 'GET' })
        response.end(JSON.stringify({ error: 'invalid-request' }))
        return
      }
      if (closed) {
        response.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' })
        response.end(JSON.stringify({ error: 'unavailable' }))
        return
      }
      const status = dependencies.status()
      const body: OrganizationStatusResponse = {
        available: status.available === true,
        automaticReady: status.automaticReady === true,
        ...(typeof status.reason === 'string' ? { reason: status.reason } : {}),
      }
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify(body))
    } catch {
      if (!response.headersSent) response.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify({ error: 'unavailable' }))
    }
  }
  return Object.assign(serve, {
    dispose: async (): Promise<void> => {
      closed = true
    },
  })
}
