/**
 * Read-only repository index route.
 *
 * The scan root comes from the Session's creation cwd, never from the request: a
 * browser-supplied path would let any owner token walk the host filesystem. The route
 * answers `not-found` for a Session the Host does not hold, so the browser can tell a
 * stale tab from an unavailable index.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import type { RepositoryIndex } from './types.js'

export type RepositoryRootResolver = (sessionId: string) => string | undefined
export type RepositoryIndexReader = (root: string) => Promise<RepositoryIndex>

const sessionIdPattern = /^[A-Za-z0-9_.:@-]{1,256}$/

type Connection = Pick<HostConnectionHandle, 'admit'>

export function repositoriesRoute(connection: Connection, read: RepositoryIndexReader, rootOf: RepositoryRootResolver) {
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
      response.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' })
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ error: 'forbidden' }))
      return
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' })
      response.end()
      return
    }
    const url = new URL(request.url ?? '', 'http://route.invalid')
    const ids = url.searchParams.getAll('sessionId')
    if (ids.length !== 1 || !sessionIdPattern.test(ids[0] ?? '')) {
      response.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ error: 'invalid-request' }))
      return
    }
    const root = rootOf(ids[0] ?? '')
    if (!root) {
      response.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ error: 'not-found' }))
      return
    }
    try {
      const index = await read(root)
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify(index))
    } catch {
      response.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' })
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ error: 'unavailable' }))
    }
  }
}
