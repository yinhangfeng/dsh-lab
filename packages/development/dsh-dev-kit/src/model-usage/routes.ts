import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import type { ModelUsageResponse } from './types.js'

type Connection = Pick<HostConnectionHandle, 'admit'>

export interface UsageReader {
  top(count: number): ModelUsageResponse['favorites']
}

/**
 * Owner-only read of the favorites. The list is derived on every request so a
 * browser never sees a cached ranking from another profile state; the route
 * never accepts writes, so the menu cannot inflate its own counters.
 */
export function modelUsageRoute(connection: Connection, usage: UsageReader, favoriteCount: () => number) {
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
    let body: string
    try {
      const count = favoriteCount()
      const payload: ModelUsageResponse = {
        // Twice the row count: the menu skips favorites this Host no longer serves
        // and still fills every row.
        favorites: usage.top(count * 2),
        count,
      }
      body = JSON.stringify(payload)
    } catch {
      response.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' })
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ error: 'unavailable' }))
      return
    }
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(body)),
    })
    response.end(request.method === 'HEAD' ? undefined : body)
  }
}
