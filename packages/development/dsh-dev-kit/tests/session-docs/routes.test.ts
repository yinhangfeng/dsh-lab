import { describe, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { DOC_ROUTE, SITE_ROUTE, docsRoutes, type DocsReader } from '../../src/session-docs/routes.js'

function response() {
  const captured = { status: 0, headers: {} as Record<string, string>, body: '' }
  const res = {
    setHeader: (name: string, value: string) => {
      captured.headers[name] = value
    },
    writeHead: (status: number, headers?: Record<string, string>) => {
      captured.status = status
      if (headers) Object.assign(captured.headers, headers)
    },
    end: (body?: string) => {
      captured.body = body ?? ''
    },
  }
  return { res: res as unknown as ServerResponse, captured }
}

const request = (method: string, url: string) => ({ method, url }) as IncomingMessage
const owner = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
const stranger = { admit: () => ({ peer: { principal: { kind: 'member' } } }) }
const anonymous = { admit: () => ({ rejection: 401 }) }

function reader(overrides: Partial<DocsReader> = {}): DocsReader {
  return {
    workspaceFor: () => '/workspace',
    site: async () => ({ entries: [{ path: 'docs/notes.md', title: '主' }] }),
    document: async () => ({ content: '# 主', path: '/workspace/.dsh/seat/docs/notes.md' }),
    ...overrides,
  }
}

describe('docs routes', () => {
  it('exports stable route paths', () => {
    expect(SITE_ROUTE).toBe('/dev-kit/api/docs')
    expect(DOC_ROUTE).toBe('/dev-kit/api/docs/document')
  })

  it('rejects an anonymous request', async () => {
    const { res, captured } = response()
    await docsRoutes(anonymous as never, reader()).site(request('GET', `${SITE_ROUTE}?sessionId=s`), res)
    expect(captured.status).toBe(401)
  })

  it('rejects a non-owner principal', async () => {
    const { res, captured } = response()
    await docsRoutes(stranger as never, reader()).site(request('GET', `${SITE_ROUTE}?sessionId=s`), res)
    expect(captured.status).toBe(403)
  })

  it('rejects a non-GET method', async () => {
    const { res, captured } = response()
    await docsRoutes(owner as never, reader()).site(request('POST', `${SITE_ROUTE}?sessionId=s`), res)
    expect(captured.status).toBe(405)
    expect(captured.headers.Allow).toBe('GET, HEAD')
  })

  it('rejects a missing or malformed session id', async () => {
    for (const url of [SITE_ROUTE, `${SITE_ROUTE}?sessionId=bad%2Fid`, `${SITE_ROUTE}?sessionId=a&sessionId=b`]) {
      const { res, captured } = response()
      await docsRoutes(owner as never, reader()).site(request('GET', url), res)
      expect(captured.status).toBe(400)
    }
  })

  it('returns 404 when the session has no workspace', async () => {
    const { res, captured } = response()
    await docsRoutes(owner as never, reader({ workspaceFor: () => undefined })).site(
      request('GET', `${SITE_ROUTE}?sessionId=s`),
      res,
    )
    expect(captured.status).toBe(404)
  })

  it('serves the site', async () => {
    const { res, captured } = response()
    await docsRoutes(owner as never, reader()).site(request('GET', `${SITE_ROUTE}?sessionId=s`), res)
    expect(captured.status).toBe(200)
    expect(JSON.parse(captured.body)).toEqual({ entries: [{ path: 'docs/notes.md', title: '主' }] })
  })

  it('answers HEAD without a body', async () => {
    const { res, captured } = response()
    await docsRoutes(owner as never, reader()).site(request('HEAD', `${SITE_ROUTE}?sessionId=s`), res)
    expect(captured.status).toBe(200)
    expect(captured.body).toBe('')
  })

  it('maps a reader reason to a status', async () => {
    const { res, captured } = response()
    await docsRoutes(owner as never, reader({ site: async () => 'invalid-session' })).site(
      request('GET', `${SITE_ROUTE}?sessionId=s`),
      res,
    )
    expect(captured.status).toBe(400)
  })

  it('returns 503 when the reader throws', async () => {
    const { res, captured } = response()
    const site = vi.fn(async () => {
      throw new Error('disk')
    })
    await docsRoutes(owner as never, reader({ site })).site(request('GET', `${SITE_ROUTE}?sessionId=s`), res)
    expect(captured.status).toBe(503)
  })

  it('serves one document', async () => {
    const { res, captured } = response()
    await docsRoutes(owner as never, reader()).doc(request('GET', `${DOC_ROUTE}?sessionId=s&path=docs/notes.md`), res)
    expect(captured.status).toBe(200)
    expect(JSON.parse(captured.body)).toEqual({
      content: '# 主',
      path: '/workspace/.dsh/seat/docs/notes.md',
    })
  })

  it('requires exactly one path parameter', async () => {
    for (const url of [`${DOC_ROUTE}?sessionId=s`, `${DOC_ROUTE}?sessionId=s&path=a.md&path=b.md`]) {
      const { res, captured } = response()
      await docsRoutes(owner as never, reader()).doc(request('GET', url), res)
      expect(captured.status).toBe(400)
    }
  })

  it('maps traversal to 403', async () => {
    const { res, captured } = response()
    await docsRoutes(owner as never, reader({ document: async () => 'outside-workspace' })).doc(
      request('GET', `${DOC_ROUTE}?sessionId=s&path=../x.md`),
      res,
    )
    expect(captured.status).toBe(403)
  })

  it('sets no-store and nosniff on every response', async () => {
    const { res, captured } = response()
    await docsRoutes(owner as never, reader()).site(request('GET', `${SITE_ROUTE}?sessionId=s`), res)
    expect(captured.headers['Cache-Control']).toBe('no-store')
    expect(captured.headers['X-Content-Type-Options']).toBe('nosniff')
  })
})
