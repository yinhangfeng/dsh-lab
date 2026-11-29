/**
 * Read-only GWM status route. Authentication precedes any probe; the handler
 * never changes configuration or the Host environment.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import type { GwmStatus } from './types.js'

export type GwmStatusReader = () => Promise<GwmStatus>

export function gwmStatusRoute(connection: Pick<HostConnectionHandle, 'admit'>, read: GwmStatusReader) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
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
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' })
      response.end()
      return
    }
    try {
      const status = await read()
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify(status))
    } catch {
      response.writeHead(503, { 'Content-Type': 'application/json' })
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ error: 'unavailable' }))
    }
  }
}
