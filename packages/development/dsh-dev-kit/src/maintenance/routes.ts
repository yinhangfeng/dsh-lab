import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import type { MaintenanceStatus, RestartRequest, RestartRequestResult } from './service.js'

export const MAINTENANCE_ROUTE = '/dev-kit/api/maintenance'
export const MAINTENANCE_RESTART_ROUTE = '/dev-kit/api/maintenance/restart'
export const MAINTENANCE_CANCEL_ROUTE = '/dev-kit/api/maintenance/restart/cancel'
/** Smallest useful body: `{}`, `{"force":true}` or `{"wait":true}`. Anything larger is refused unread. */
const MAX_BODY_BYTES = 512

/**
 * Read-only maintenance snapshot. Authentication precedes any read; only the owner sees
 * process topology, so the route cannot be used to fingerprint another peer's Host.
 */
export function maintenanceRoute(
  connection: Pick<HostConnectionHandle, 'admit'>,
  read: () => Promise<MaintenanceStatus>,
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
      response.writeHead(403)
      response.end()
      return
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' })
      response.end()
      return
    }
    const body = JSON.stringify(await read())
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
    })
    response.end(request.method === 'HEAD' ? undefined : body)
  }
}

/**
 * Explicit restart request.
 *
 * Owner-only and POST-only: a restart ends a live process, so it must never ride a GET, a
 * prefetch or a non-owner peer. `force` acknowledges that running work will be interrupted;
 * `wait` asks for the restart to follow that work instead. The two are contradictory and are
 * refused together rather than resolved by a precedence rule the caller cannot see.
 */
export function maintenanceRestartRoute(
  connection: Pick<HostConnectionHandle, 'admit'>,
  requestRestart: (request: RestartRequest) => Promise<RestartRequestResult>,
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
      response.writeHead(403)
      response.end()
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'POST' })
      response.end()
      return
    }
    const body = await readBody(request)
    if (body === undefined) {
      send(response, 413, { ok: false, code: 'invalid-body', reason: 'too-large' })
      return
    }
    let force = false
    let wait = false
    if (body.trim() !== '') {
      let parsed: unknown
      try {
        parsed = JSON.parse(body)
      } catch {
        send(response, 400, { ok: false, code: 'invalid-body', reason: 'not-json' })
        return
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        send(response, 400, { ok: false, code: 'invalid-body', reason: 'not-object' })
        return
      }
      const candidate = parsed as { force?: unknown; wait?: unknown }
      if (candidate.force !== undefined && typeof candidate.force !== 'boolean') {
        send(response, 400, { ok: false, code: 'invalid-body', reason: 'force-not-boolean' })
        return
      }
      if (candidate.wait !== undefined && typeof candidate.wait !== 'boolean') {
        send(response, 400, { ok: false, code: 'invalid-body', reason: 'wait-not-boolean' })
        return
      }
      force = candidate.force === true
      wait = candidate.wait === true
    }
    if (force && wait) {
      send(response, 400, { ok: false, code: 'invalid-body', reason: 'force-and-wait' })
      return
    }
    const result = await requestRestart({ force, wait })
    if (result.ok) send(response, 202, result)
    else send(response, result.code === 'busy' ? 409 : 422, result)
  }
}

/**
 * Withdraw an armed deferred restart.
 *
 * Owner-only and POST-only like the restart itself. Cancelling is idempotent and answers 200
 * either way: the caller's intent — "no restart is pending" — holds whether or not a wait was
 * still armed, and a wait that already fired is not an error to report to a stale page.
 */
export function maintenanceCancelRoute(connection: Pick<HostConnectionHandle, 'admit'>, cancelWait: () => boolean) {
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
    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'POST' })
      response.end()
      return
    }
    // No payload is read; draining keeps the connection reusable instead of resetting it.
    request.resume()
    send(response, 200, { ok: true, cancelled: cancelWait() })
  }
}

function send(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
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
      if (size > MAX_BODY_BYTES) {
        finish(undefined)
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      finish(Buffer.concat(chunks).toString('utf8'))
    })
    request.on('error', () => {
      finish(undefined)
    })
  })
}
