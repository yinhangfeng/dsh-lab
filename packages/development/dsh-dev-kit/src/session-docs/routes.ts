/**
 * Read-only routes for the session documentation viewer.
 *
 * Two endpoints, both owner-only and GET/HEAD:
 * - `site`   one Session's document list plus the main document body
 * - `doc`    one document's body, for in-panel navigation
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import type { DocsSite, DocsError } from './site.js'

/** Route paths, exported so the browser module and tests share one spelling. */
export const SITE_ROUTE = '/dev-kit/api/docs'
export const DOC_ROUTE = '/dev-kit/api/docs/document'

/** Reader the routes depend on. */
export interface DocsReader {
  /** Resolve the workspace root for a Session, or `undefined` when unknown. */
  workspaceFor(sessionId: string): string | undefined
  site(workspace: string, sessionId: string): Promise<DocsSite | DocsError>
  document(workspace: string, sessionId: string, path: string): Promise<{ content: string; path: string } | DocsError>
}

const SESSION_ID = /^[A-Za-z0-9_.:@-]{1,256}$/

function fail(response: ServerResponse, status: number, error: string, head: boolean): void {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(head ? undefined : JSON.stringify({ error }))
}

function send(response: ServerResponse, body: unknown, head: boolean): void {
  response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(head ? undefined : JSON.stringify(body))
}

/**
 * Build the two handlers over one connection and reader.
 * @param connection - host connection providing owner admission.
 * @param reader - documentation reader.
 */
export function docsRoutes(connection: Pick<HostConnectionHandle, 'admit'>, reader: DocsReader) {
  const guard = (request: IncomingMessage, response: ServerResponse): boolean => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    const admission = connection.admit(request)
    if ('rejection' in admission) {
      response.writeHead(admission.rejection)
      response.end()
      return false
    }
    if (admission.peer.principal.kind !== 'owner') {
      response.writeHead(403)
      response.end()
      return false
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' })
      response.end()
      return false
    }
    return true
  }

  const site = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (!guard(request, response)) return
    const head = request.method === 'HEAD'
    const url = new URL(request.url ?? '', 'http://route.invalid')
    const ids = url.searchParams.getAll('sessionId')
    if (ids.length !== 1 || !SESSION_ID.test(ids[0]!)) return fail(response, 400, 'invalid-request', head)
    const workspace = reader.workspaceFor(ids[0]!)
    if (workspace === undefined) return fail(response, 404, 'not-found', head)
    try {
      const result = await reader.site(workspace, ids[0]!)
      if (typeof result === 'string') {
        return fail(response, result === 'invalid-session' ? 400 : 404, result, head)
      }
      send(response, result, head)
    } catch {
      fail(response, 503, 'unavailable', head)
    }
  }

  const doc = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (!guard(request, response)) return
    const head = request.method === 'HEAD'
    const url = new URL(request.url ?? '', 'http://route.invalid')
    const ids = url.searchParams.getAll('sessionId')
    const paths = url.searchParams.getAll('path')
    if (ids.length !== 1 || !SESSION_ID.test(ids[0]!) || paths.length !== 1 || paths[0]!.length > 1024) {
      return fail(response, 400, 'invalid-request', head)
    }
    const workspace = reader.workspaceFor(ids[0]!)
    if (workspace === undefined) return fail(response, 404, 'not-found', head)
    try {
      const result = await reader.document(workspace, ids[0]!, paths[0]!)
      if (typeof result === 'string') {
        const status = result === 'outside-workspace' ? 403 : result === 'invalid-session' ? 400 : 404
        return fail(response, status, result, head)
      }
      send(response, result, head)
    } catch {
      fail(response, 503, 'unavailable', head)
    }
  }

  return { site, doc }
}
