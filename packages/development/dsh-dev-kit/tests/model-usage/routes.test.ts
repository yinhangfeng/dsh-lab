import { describe, expect, it } from 'vitest'
import { Readable } from 'node:stream'
import { modelUsageRemoveRoute, modelUsageRoute } from '../../src/model-usage/routes.js'
import { MODEL_USAGE_REMOVE_ROUTE, MODEL_USAGE_ROUTE, type ModelUsageEntry } from '../../src/model-usage/types.js'

const favorites: ModelUsageEntry[] = [
  { provider: 'acme', model: 'flash', uses: 9, lastUsedAt: 10 },
  { provider: 'other', model: 'sol', uses: 4, lastUsedAt: 5 },
]

function call(options: { method?: string; admitted?: boolean; owner?: boolean; broken?: boolean } = {}) {
  const response = {
    headers: {} as Record<string, string>,
    status: 0,
    payload: undefined as unknown,
    setHeader(key: string, value: string) {
      this.headers[key] = value
    },
    writeHead(status: number, headers?: Record<string, string>) {
      this.status = status
      if (headers) Object.assign(this.headers, headers)
      return this
    },
    end(payload?: string) {
      this.payload = payload === undefined ? undefined : JSON.parse(payload)
    },
  }
  const request = Readable.from([]) as never
  Object.assign(request as object, { method: options.method ?? 'GET', url: MODEL_USAGE_ROUTE, headers: {} })
  const connection = {
    admit: () =>
      options.admitted === false
        ? { rejection: 401 }
        : { peer: { principal: { kind: options.owner === false ? 'guest' : 'owner' } } },
  }
  const usage = { top: (count: number) => (options.broken ? JSON.parse('{') : favorites.slice(0, count)) }
  const route = modelUsageRoute(connection as never, usage as never, () => 2)
  return route(request, response as never).then(() => response)
}

describe('model usage route', () => {
  it('requires admission before serving the ranking', async () => {
    expect((await call({ admitted: false })).status).toBe(401)
    // Principal kind is not DevKit's decision: an admitted caller is served.
    expect((await call({ owner: false })).status).toBe(200)
  })

  it('serves the bounded favorites to the owner only', async () => {
    const response = await call()
    expect(response.status).toBe(200)
    expect(response.headers['Cache-Control']).toBe('no-store')
    // Twice the row count, so the menu can skip a favorite this Host no longer serves.
    expect(response.payload).toEqual({ favorites: favorites.slice(0, 4), count: 2 })
  })

  it('answers HEAD without a body and refuses other methods', async () => {
    const head = await call({ method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.payload).toBeUndefined()
    const post = await call({ method: 'POST' })
    expect(post.status).toBe(405)
    expect(post.headers.Allow).toBe('GET, HEAD')
  })

  it('reports an unreadable ranking as unavailable instead of a broken 200', async () => {
    expect((await call({ broken: true })).status).toBe(503)
  })
})

function removeCall(
  options: {
    method?: string
    admitted?: boolean
    body?: string
    /** null omits the header entirely; undefined defaults to application/json with a body. */
    contentType?: string | null
    fail?: boolean
  } = {},
) {
  const response = {
    headers: {} as Record<string, string>,
    status: 0,
    payload: undefined as unknown,
    setHeader(key: string, value: string) {
      this.headers[key] = value
    },
    writeHead(status: number, headers?: Record<string, string>) {
      this.status = status
      if (headers) Object.assign(this.headers, headers)
      return this
    },
    end(payload?: string) {
      this.payload = payload === undefined ? undefined : JSON.parse(payload)
    },
  }
  const request = Readable.from(options.body === undefined ? [] : [Buffer.from(options.body)]) as never
  const headers: Record<string, string> = {}
  if (typeof options.contentType === 'string') headers['content-type'] = options.contentType
  else if (options.contentType === undefined && options.body !== undefined) headers['content-type'] = 'application/json'
  Object.assign(request as object, {
    method: options.method ?? 'POST',
    url: MODEL_USAGE_REMOVE_ROUTE,
    headers,
  })
  const removed: Array<[string, string]> = []
  const connection = {
    admit: () => (options.admitted === false ? { rejection: 401 } : { peer: { principal: { kind: 'owner' } } }),
  }
  const usage = {
    top: (count: number) => favorites.slice(0, count),
    remove: async (provider: string, model: string) => {
      if (options.fail) throw new Error('medium')
      removed.push([provider, model])
    },
  }
  const route = modelUsageRemoveRoute(connection as never, usage as never, () => 2)
  return route(request, response as never).then(() => ({ response, removed }))
}

describe('model usage removal route', () => {
  it('requires admission before reading the body', async () => {
    const { response, removed } = await removeCall({
      admitted: false,
      body: JSON.stringify({ provider: 'acme', model: 'flash' }),
    })
    expect(response.status).toBe(401)
    expect(removed).toEqual([])
  })

  it('is POST-only and requires a JSON body', async () => {
    const get = await removeCall({ method: 'GET' })
    expect(get.response.status).toBe(405)
    expect(get.response.headers.Allow).toBe('POST')

    const noType = await removeCall({ body: '{}', contentType: null })
    expect(noType.response.status).toBe(415)
    const wrongType = await removeCall({ body: '{}', contentType: 'text/plain' })
    expect(wrongType.response.status).toBe(415)
    const charset = await removeCall({
      body: JSON.stringify({ provider: 'acme', model: 'flash' }),
      contentType: 'application/json; charset=utf-8',
    })
    expect(charset.response.status).toBe(200)
  })

  it('rejects malformed, oversized and unbounded requests', async () => {
    for (const body of [
      '',
      'not-json',
      '[]',
      'null',
      JSON.stringify({}),
      JSON.stringify({ provider: 'acme' }),
      JSON.stringify({ provider: '', model: 'flash' }),
      JSON.stringify({ provider: 'acme', model: 'flash\0' }),
      JSON.stringify({ provider: 'p'.repeat(201), model: 'flash' }),
    ]) {
      const { response, removed } = await removeCall({ body })
      expect(response.status).toBe(400)
      expect(removed).toEqual([])
    }
    const oversized = await removeCall({ body: 'x'.repeat(1025) })
    expect(oversized.response.status).toBe(413)
  })

  it('clears the pair and answers with the current ranking', async () => {
    const { response, removed } = await removeCall({
      body: JSON.stringify({ provider: 'acme', model: 'flash' }),
    })
    expect(response.status).toBe(200)
    expect(response.headers['Cache-Control']).toBe('no-store')
    expect(removed).toEqual([['acme', 'flash']])
    expect(response.payload).toEqual({ favorites: favorites.slice(0, 4), count: 2 })
  })

  it('reports a failed write as unavailable instead of pretending it cleared', async () => {
    const { response } = await removeCall({
      body: JSON.stringify({ provider: 'acme', model: 'flash' }),
      fail: true,
    })
    expect(response.status).toBe(503)
    expect(response.payload).toEqual({ error: 'unavailable' })
  })
})
