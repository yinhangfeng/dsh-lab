/**
 * Owner-only reference-recency route.
 *
 * GET returns the workspace's recent picks; POST records one. The workspace root
 * always comes from the Session, never from the request, and a POST is accepted only
 * for a checkout this Host's own index reports — so a browser can neither walk the
 * filesystem nor stuff arbitrary strings into Host storage.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import type { RepositoryIndex } from './types.js'
import {
  REFERENCE_LIMITS,
  REPOSITORY_REFERENCES_SCHEMA_VERSION,
  validReferencePath,
  type RepositoryReferencesPayload,
} from './references.js'

/** What the route needs from the store; tests pass the same shape. */
export interface ReferenceRecorder {
  list(root: string): string[]
  record(root: string, path: string, at: number): Promise<string[]>
}

export type ReferenceRootResolver = (sessionId: string) => string | undefined
export type ReferenceIndexReader = (root: string) => Promise<RepositoryIndex>

type Connection = Pick<HostConnectionHandle, 'admit'>

const sessionIdPattern = /^[A-Za-z0-9_.:@-]{1,256}$/

class ReferenceFailure extends Error {
  constructor(
    readonly code: 'invalid-request' | 'input-limit' | 'not-found' | 'unavailable',
    readonly status: number,
  ) {
    super(code)
  }
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}

function sessionIdOf(value: unknown): string {
  if (typeof value !== 'string' || !sessionIdPattern.test(value)) throw new ReferenceFailure('invalid-request', 400)
  return value
}

async function readBody(request: IncomingMessage, signal: AbortSignal): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    throw new ReferenceFailure('invalid-request', 415)
  const declared = request.headers['content-length']
  if (
    declared !== undefined &&
    (typeof declared !== 'string' || !/^\d+$/.test(declared) || Number(declared) > REFERENCE_LIMITS.bodyBytes)
  )
    throw new ReferenceFailure('input-limit', 413)
  const chunks: Buffer[] = []
  let total = 0
  const abort = () => request.destroy(new ReferenceFailure('unavailable', 408))
  signal.addEventListener('abort', abort, { once: true })
  try {
    if (signal.aborted) throw new ReferenceFailure('unavailable', 408)
    for await (const chunk of request) {
      if (signal.aborted) throw new ReferenceFailure('unavailable', 408)
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += bytes.length
      if (total > REFERENCE_LIMITS.bodyBytes) throw new ReferenceFailure('input-limit', 413)
      chunks.push(bytes)
    }
  } finally {
    signal.removeEventListener('abort', abort)
  }
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
    return value as Record<string, unknown>
  } catch {
    throw new ReferenceFailure('invalid-request', 400)
  }
}

/** One payload builder, so a GET and a POST answer the same shape. */
function payload(root: string, paths: string[]): RepositoryReferencesPayload {
  return { schemaVersion: REPOSITORY_REFERENCES_SCHEMA_VERSION, root, paths }
}

export function repositoryReferencesRoute(
  connection: Connection,
  references: ReferenceRecorder,
  rootOf: ReferenceRootResolver,
  readIndex: ReferenceIndexReader,
  now: () => number = () => Date.now(),
) {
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
      json(response, 403, { error: 'forbidden' })
      return
    }
    if (request.method !== 'GET' && request.method !== 'POST') {
      response.writeHead(405, { Allow: 'GET, POST' })
      response.end()
      return
    }
    const controller = new AbortController()
    try {
      if (request.method === 'GET') {
        const url = new URL(request.url ?? '', 'http://route.invalid')
        const ids = url.searchParams.getAll('sessionId')
        if (ids.length !== 1) throw new ReferenceFailure('invalid-request', 400)
        const root = rootOf(sessionIdOf(ids[0]))
        if (!root) throw new ReferenceFailure('not-found', 404)
        json(response, 200, payload(root, references.list(root)))
        return
      }
      const input = await readBody(request, controller.signal)
      if (Object.keys(input).some((key) => key !== 'sessionId' && key !== 'path'))
        throw new ReferenceFailure('invalid-request', 400)
      const root = rootOf(sessionIdOf(input.sessionId))
      if (!root) throw new ReferenceFailure('not-found', 404)
      if (!validReferencePath(input.path)) throw new ReferenceFailure('invalid-request', 400)
      // Only a checkout this workspace's index reports may be recorded: the browser
      // names a row it was shown, never a path of its own choosing.
      const index = await readIndex(root)
      const known = index.repos.some((repo) => repo.checkouts.some((checkout) => checkout.path === input.path))
      if (!known) throw new ReferenceFailure('invalid-request', 400)
      json(response, 200, payload(root, await references.record(root, input.path, now())))
    } catch (error) {
      const failure = error instanceof ReferenceFailure ? error : new ReferenceFailure('unavailable', 503)
      json(response, failure.status, { error: failure.code })
    }
  }
}
