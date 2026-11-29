import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import type { DirectoryReadOptions, DirectorySnapshot, DirectorySummary } from '../types.js'
import { ActivityInitializing, ActivityNotFound } from './service.js'

export interface SnapshotReader {
  snapshot(id: string, options?: DirectoryReadOptions): Promise<DirectorySnapshot>
  /** Encoding is attached to the immutable published snapshot, never an id-based later revision. */
  encode?(snapshot: DirectorySnapshot): string
}
export interface SummaryReader {
  summary(id: string): Promise<DirectorySummary>
}

type Connection = Pick<HostConnectionHandle, 'admit'>
function parseRequest(connection: Connection, request: IncomingMessage, response: ServerResponse, detail: boolean) {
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
  const url = new URL(request.url ?? '', 'http://route.invalid')
  const ids = url.searchParams.getAll('sessionId'),
    revisions = url.searchParams.getAll('revision'),
    git = url.searchParams.getAll('git')
  if (
    ids.length !== 1 ||
    !/^[A-Za-z0-9_.:@-]{1,256}$/.test(ids[0]!) ||
    revisions.length > 1 ||
    (revisions[0] !== undefined && !/^[a-f0-9]{24}$/.test(revisions[0])) ||
    git.length > 1 ||
    (git.length && (!detail || git[0] !== '1'))
  ) {
    response.writeHead(400, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ error: 'invalid-request' }))
    return
  }
  return { id: ids[0]!, revision: revisions[0], refreshGit: git[0] === '1' }
}
function refuse(error: unknown, request: IncomingMessage, response: ServerResponse) {
  const missing = error instanceof ActivityNotFound
  if (error instanceof ActivityInitializing) {
    response.setHeader('X-DevKit-State', 'initializing')
    response.setHeader('Retry-After', '1')
  }
  response.writeHead(missing ? 404 : 503, { 'Content-Type': 'application/json' })
  response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ error: missing ? 'not-found' : 'unavailable' }))
}
/** Legacy detail contract remains schema1/304/404/503; git refresh needs explicit visible demand. */
export function directoryRoute(connection: Connection, reader: SnapshotReader) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const parsed = parseRequest(connection, request, response, true)
    if (!parsed) return
    try {
      const snapshot = await reader.snapshot(parsed.id, { refreshGit: parsed.refreshGit })
      if (parsed.revision === snapshot.revision) {
        response.writeHead(304)
        response.end()
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      response.end(request.method === 'HEAD' ? undefined : (reader.encode?.(snapshot) ?? JSON.stringify(snapshot)))
    } catch (error) {
      refuse(error, request, response)
    }
  }
}
/** Small committed-cwd cache, never full history, Git or raw persistence on the request path. */
export function directorySummaryRoute(connection: Connection, reader: SummaryReader) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const parsed = parseRequest(connection, request, response, false)
    if (!parsed) return
    try {
      const summary = await reader.summary(parsed.id)
      if (parsed.revision === summary.revision) {
        response.writeHead(304)
        response.end()
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify(summary))
    } catch (error) {
      refuse(error, request, response)
    }
  }
}
