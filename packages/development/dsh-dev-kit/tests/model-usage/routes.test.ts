import { describe, expect, it } from 'vitest'
import { Readable } from 'node:stream'
import { modelUsageRoute } from '../../src/model-usage/routes.js'
import { MODEL_USAGE_ROUTE, type ModelUsageEntry } from '../../src/model-usage/types.js'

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
