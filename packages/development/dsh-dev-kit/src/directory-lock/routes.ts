import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import { LOCK_LIMITS, type DirectoryLock } from './types.js'

export interface LockReader {
  get(sessionId: string): DirectoryLock | undefined
  set(sessionId: string, path: string, at: number): Promise<DirectoryLock>
  clear(sessionId: string): Promise<boolean>
}

type Connection = Pick<HostConnectionHandle, 'admit'>

const idPattern = /^[A-Za-z0-9_.:@-]{1,256}$/
const BODY_BYTES = 8 * 1024

class LockFailure extends Error {
  constructor(
    readonly code: 'invalid-request' | 'input-limit' | 'unavailable',
    readonly status = 400,
  ) {
    super(code)
  }
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}

function sessionIdOf(value: unknown): string {
  if (typeof value !== 'string' || !idPattern.test(value)) throw new LockFailure('invalid-request')
  return value
}

/** Absolute host path, bounded and NUL-free; existence is the caller's own display concern. */
function pathOf(value: unknown): string | null {
  if (value === null) return null
  if (typeof value !== 'string') throw new LockFailure('invalid-request')
  if (!value.length || value.length > LOCK_LIMITS.pathLength || value.includes('\0'))
    throw new LockFailure('invalid-request')
  if (!(value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')))
    throw new LockFailure('invalid-request')
  return value
}

async function readBody(request: IncomingMessage, signal: AbortSignal): Promise<Record<string, unknown>> {
  const declared = request.headers['content-length']
  if (declared !== undefined && (!/^\d+$/.test(String(declared)) || Number(declared) > BODY_BYTES))
    throw new LockFailure('input-limit', 413)
  if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json')
    throw new LockFailure('invalid-request', 415)
  const chunks: Buffer[] = []
  let total = 0
  const abort = () => request.destroy(new LockFailure('unavailable', 408))
  signal.addEventListener('abort', abort, { once: true })
  try {
    if (signal.aborted) throw new LockFailure('unavailable', 408)
    for await (const chunk of request) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += bytes.length
      if (total > BODY_BYTES) throw new LockFailure('input-limit', 413)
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
    throw new LockFailure('invalid-request')
  }
}

/**
 * Owner-only pin record for one Session. GET reads the current lock; POST sets or
 * clears it. The route never derives a directory: an unknown Session simply has none.
 */
export function directoryLockRoute(connection: Connection, locks: LockReader, now: () => number) {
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
        if (ids.length !== 1) throw new LockFailure('invalid-request')
        const lock = locks.get(sessionIdOf(ids[0]))
        json(response, 200, { lock: lock ?? null })
        return
      }
      const input = await readBody(request, controller.signal)
      const keys = Object.keys(input)
      if (keys.some((key) => key !== 'sessionId' && key !== 'path')) throw new LockFailure('invalid-request')
      const sessionId = sessionIdOf(input.sessionId)
      const path = pathOf(input.path === undefined ? null : input.path)
      const lock = path === null ? (await locks.clear(sessionId), null) : await locks.set(sessionId, path, now())
      json(response, 200, { lock })
    } catch (error) {
      const failure = error instanceof LockFailure ? error : new LockFailure('unavailable', 503)
      json(response, failure.status, { error: failure.code })
    }
  }
}
