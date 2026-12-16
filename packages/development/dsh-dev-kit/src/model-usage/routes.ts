import type { RequestAdmission } from '../admission.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { validUsageId, type ModelUsageResponse } from './types.js'

type Connection = RequestAdmission

export interface UsageReader {
  top(count: number): ModelUsageResponse['favorites']
}

export interface UsageRemover {
  remove(provider: string, model: string): Promise<void>
}

/** Smallest useful removal body: two bounded ids. Anything larger is refused unread. */
const MAX_REMOVE_BODY_BYTES = 1024

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
  })
  response.end(body)
}

/** Bounded UTF-8 read; undefined means the caller sent more than the accepted body. */
function readBody(request: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const finish = (value: string | undefined): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_REMOVE_BODY_BYTES) {
        finish(undefined)
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => finish(Buffer.concat(chunks).toString('utf8')))
    request.on('error', () => finish(undefined))
  })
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

/**
 * Explicit removal of one pair's counters.
 *
 * Owner-only and POST-only: clearing usage history must never ride a GET,
 * prefetch or non-owner peer. The action is idempotent — removing a pair the
 * Host no longer counts succeeds with the current ranking — and answers with
 * that ranking so the menu can update without a second read. It never adds a
 * counter, so a browser cannot inflate the list through it.
 */
export function modelUsageRemoveRoute(
  connection: Connection,
  usage: UsageReader & UsageRemover,
  favoriteCount: () => number,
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
    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'POST' })
      response.end()
      return
    }
    if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      sendJson(response, 415, { error: 'invalid-request' })
      return
    }
    const body = await readBody(request)
    if (body === undefined) {
      sendJson(response, 413, { error: 'invalid-request' })
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(body)
    } catch {
      sendJson(response, 400, { error: 'invalid-request' })
      return
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      sendJson(response, 400, { error: 'invalid-request' })
      return
    }
    const candidate = parsed as { provider?: unknown; model?: unknown }
    if (!validUsageId(candidate.provider) || !validUsageId(candidate.model)) {
      sendJson(response, 400, { error: 'invalid-request' })
      return
    }
    try {
      await usage.remove(candidate.provider, candidate.model)
      const count = favoriteCount()
      const payload: ModelUsageResponse = {
        favorites: usage.top(count * 2),
        count,
      }
      sendJson(response, 200, payload)
    } catch {
      sendJson(response, 503, { error: 'unavailable' })
    }
  }
}
