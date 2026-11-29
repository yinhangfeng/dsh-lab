/** 仅公开 owner-only 只读发现；不代理 rpx 配置解析、运行态或启停。 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import type { RpxSummaryReader } from './service.js'
import type { RpxError } from './types.js'

const SESSION_ID = /^[A-Za-z0-9_.:@-]{1,256}$/
type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void>
type Admission = Pick<HostConnectionHandle, 'admit'>

function json(response: ServerResponse, status: number, body: unknown, head = false): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(head ? undefined : JSON.stringify(body))
}
function admit(connection: Admission, request: IncomingMessage, response: ServerResponse): boolean {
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
  return true
}
function sessionIdOf(request: IncomingMessage): string | undefined {
  try {
    const url = new URL(request.url ?? '', 'http://route.invalid')
    const ids = url.searchParams.getAll('sessionId')
    return ids.length === 1 && SESSION_ID.test(ids[0]!) ? ids[0] : undefined
  } catch {
    return undefined
  }
}

export function rpxRoute(connection: Admission, read: RpxSummaryReader): Handler {
  return async (request, response) => {
    // 鉴权先于 Session/文件读取，失败不返回任何项目路径。
    if (!admit(connection, request, response)) return
    const head = request.method === 'HEAD'
    if (request.method !== 'GET' && !head) {
      response.writeHead(405, { Allow: 'GET, HEAD' })
      response.end()
      return
    }
    const sessionId = sessionIdOf(request)
    if (sessionId === undefined) {
      json(response, 400, { error: 'invalid-request' } satisfies RpxError, head)
      return
    }
    try {
      json(response, 200, await read(sessionId), head)
    } catch {
      json(response, 503, { error: 'unavailable' } satisfies RpxError, head)
    }
  }
}
