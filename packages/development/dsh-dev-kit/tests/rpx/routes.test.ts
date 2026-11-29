import { describe, expect, it, vi } from 'vitest'
import { rpxRoute } from '../../src/rpx/routes.ts'
import type { RpxSummaryReader } from '../../src/rpx/service.ts'
import type { RpxSummary } from '../../src/rpx/types.ts'

const READY: RpxSummary = { schemaVersion: 1, state: 'ready', panelUrl: null, directories: [] }
const SAFE_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }

async function request(
  options: {
    method?: string
    url?: string
    principal?: string
    rejection?: number
    read?: RpxSummaryReader
    forbidInput?: boolean
  } = {},
) {
  const headers: Record<string, string> = {}
  let status = 0
  let body: string | undefined
  const response = {
    setHeader: (name: string, value: string) => {
      headers[name] = value
    },
    writeHead: (code: number, values?: Record<string, string>) => {
      status = code
      Object.assign(headers, values)
    },
    end: (value?: string) => {
      body = value
    },
  }
  const read = vi.fn(options.read ?? (async () => READY))
  const admission =
    options.rejection === undefined
      ? { peer: { principal: { kind: options.principal ?? 'owner' } } }
      : { rejection: options.rejection }
  const admit = vi.fn(() => admission)
  const inputRead = vi.fn(() => {
    if (options.forbidInput) throw new Error('Request input was accessed before admission')
  })
  const incoming = {
    get method() {
      inputRead()
      return options.method ?? 'GET'
    },
    get url() {
      inputRead()
      return options.url ?? '/dev-kit/api/rpx?sessionId=session'
    },
  }
  await rpxRoute({ admit } as never, read)(incoming as never, response as never)
  expect(admit).toHaveBeenCalledExactlyOnceWith(incoming)
  return { status, body, headers, read, admit, inputRead }
}

describe('RPX owner-only read route', () => {
  it('rejects failed admission and non-owner principals before accessing request input or reading', async () => {
    for (const rejection of [401, 403]) {
      const result = await request({ rejection, url: 'http://[invalid', method: 'POST', forbidInput: true })
      expect(result.status).toBe(rejection)
      expect(result.body).toBeUndefined()
      expect(result.read).not.toHaveBeenCalled()
      expect(result.inputRead).not.toHaveBeenCalled()
      expect(result.headers).toMatchObject(SAFE_HEADERS)
    }
    for (const principal of ['guest', 'member', 'unknown']) {
      const result = await request({ principal, forbidInput: true })
      expect(result.status).toBe(403)
      expect(result.body).toBeUndefined()
      expect(result.read).not.toHaveBeenCalled()
      expect(result.inputRead).not.toHaveBeenCalled()
      expect(result.headers).toMatchObject(SAFE_HEADERS)
    }
  })

  it('serves GET JSON after admission and passes only the validated session id', async () => {
    const result = await request({
      url: '/dev-kit/api/rpx?sessionId=main%3Aagent%40repo&directory=%2Foutside&uid=other&action=start',
    })
    expect(result.status).toBe(200)
    expect(JSON.parse(result.body!)).toEqual(READY)
    expect(result.read).toHaveBeenCalledExactlyOnceWith('main:agent@repo')
    expect(result.admit.mock.invocationCallOrder[0]).toBeLessThan(result.read.mock.invocationCallOrder[0]!)
    expect(result.headers).toMatchObject({ ...SAFE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' })
  })

  it('accepts session ids at both valid length boundaries without changing their spelling', async () => {
    for (const sessionId of ['a', 'A_0.-:@', 'a'.repeat(256)]) {
      const result = await request({ url: `/dev-kit/api/rpx?sessionId=${encodeURIComponent(sessionId)}` })
      expect(result.status).toBe(200)
      expect(result.read).toHaveBeenCalledExactlyOnceWith(sessionId)
    }
  })

  it('serves HEAD with GET semantics but no body and the same anti-cache headers', async () => {
    const result = await request({ method: 'HEAD' })
    expect(result.status).toBe(200)
    expect(result.read).toHaveBeenCalledExactlyOnceWith('session')
    expect(result.body).toBeUndefined()
    expect(result.headers).toMatchObject({ ...SAFE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' })
  })

  it('rejects every non-GET/HEAD method before parsing a malformed URL or reading', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE', 'CONNECT', 'get', '']) {
      const result = await request({ method, url: 'http://[invalid' })
      expect(result.status).toBe(405)
      expect(result.headers).toMatchObject({ ...SAFE_HEADERS, Allow: 'GET, HEAD' })
      expect(result.body).toBeUndefined()
      expect(result.read).not.toHaveBeenCalled()
    }
  })

  it('rejects missing/duplicate/empty/control/relative/oversized ids and malformed request URLs', async () => {
    for (const url of [
      '/dev-kit/api/rpx',
      '/dev-kit/api/rpx?sessionId=',
      '/dev-kit/api/rpx?sessionId=a&sessionId=b',
      '/dev-kit/api/rpx?sessionId=a&sessionId=a',
      '/dev-kit/api/rpx?sessionId=..%2Fa',
      '/dev-kit/api/rpx?sessionId=%2Fabsolute',
      '/dev-kit/api/rpx?sessionId=a%5Cb',
      '/dev-kit/api/rpx?sessionId=a%00b',
      '/dev-kit/api/rpx?sessionId=a%0Ab',
      '/dev-kit/api/rpx?sessionId=a%0Db',
      '/dev-kit/api/rpx?sessionId=a%09b',
      '/dev-kit/api/rpx?sessionId=a%20b',
      '/dev-kit/api/rpx?sessionId=a+b',
      '/dev-kit/api/rpx?sessionId=%E4%B8%AD',
      `/dev-kit/api/rpx?sessionId=${'a'.repeat(257)}`,
      'http://[invalid',
    ]) {
      for (const method of ['GET', 'HEAD']) {
        const result = await request({ url, method })
        expect(result.status, `${method} ${url}`).toBe(400)
        expect(result.read).not.toHaveBeenCalled()
        expect(result.body).toBe(method === 'HEAD' ? undefined : JSON.stringify({ error: 'invalid-request' }))
        expect(result.headers).toMatchObject({ ...SAFE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' })
      }
    }
  })

  it('maps synchronous and asynchronous reader failures to safe retryable 503 for GET and HEAD', async () => {
    for (const read of [
      () => {
        throw new Error('PRIVATE path or credential')
      },
      async () => {
        throw new Error('PRIVATE path or credential')
      },
    ]) {
      for (const method of ['GET', 'HEAD']) {
        const result = await request({ method, read })
        expect(result.status).toBe(503)
        expect(result.read).toHaveBeenCalledExactlyOnceWith('session')
        expect(result.body).toBe(method === 'HEAD' ? undefined : JSON.stringify({ error: 'unavailable' }))
        expect(result.headers).toMatchObject({ ...SAFE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' })
      }
    }
  })

  it('preserves config paths and partial/unavailable/disabled summaries rather than replacing them with empty success', async () => {
    for (const summary of [
      {
        ...READY,
        partial: true,
        issues: ['config-unavailable'],
        directories: [{ path: '/repo', hasConfig: false, configPath: null, services: [] }],
      },
      {
        ...READY,
        directories: [{ path: '/repo', hasConfig: true, configPath: '/repo/rpx.config.ts', services: [] }],
      },
      { ...READY, state: 'unavailable', reason: 'state-dir-missing' },
      { ...READY, state: 'disabled' },
    ] as RpxSummary[]) {
      const result = await request({ read: async () => summary })
      expect(result.status).toBe(200)
      expect(JSON.parse(result.body!)).toEqual(summary)
      expect(result.headers).toMatchObject(SAFE_HEADERS)
    }
  })
})
