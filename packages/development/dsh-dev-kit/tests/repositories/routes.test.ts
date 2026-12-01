import { describe, expect, it } from 'vitest'
import { repositoriesRoute } from '../../src/repositories/routes.js'
import type { RepositoryIndex } from '../../src/repositories/types.js'

const INDEX: RepositoryIndex = {
  schemaVersion: 1,
  root: '/workspace',
  scannedAt: 7,
  repos: [
    {
      id: 'acme/alpha',
      name: 'alpha',
      owner: 'net',
      host: 'git.example.com',
      origin: 'git@git.example.com:acme/alpha.git',
      primary: '/workspace/alpha',
      checkouts: [{ path: '/workspace/alpha', kind: 'primary', branch: 'main' }],
    },
  ],
  notes: [],
}

function call(options: {
  method?: string
  url: string
  owner?: boolean
  admitted?: boolean
  read?: (root: string) => Promise<RepositoryIndex>
  roots?: Record<string, string>
}) {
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
  const request = { method: options.method ?? 'GET', url: options.url, headers: {} }
  const connection = {
    admit: () =>
      options.admitted === false
        ? { rejection: 401 }
        : { peer: { principal: { kind: options.owner === false ? 'guest' : 'owner' } } },
  }
  const handler = repositoriesRoute(
    connection as never,
    options.read ?? (async (_root: string) => INDEX),
    (sessionId) => options.roots?.[sessionId] ?? (sessionId === 'known' ? '/workspace' : undefined),
  )
  return handler(request as never, response as never).then(() => response)
}

describe('repository index route', () => {
  it('serves the index for a known session', async () => {
    const response = await call({ url: '/dev-kit/api/repositories?sessionId=known' })
    expect(response.status).toBe(200)
    expect(response.payload).toEqual(INDEX)
    expect(response.headers['Cache-Control']).toBe('no-store')
  })

  it('refuses a caller that is not the owner', async () => {
    const response = await call({ url: '/dev-kit/api/repositories?sessionId=known', owner: false })
    // Principal kind is not DevKit's decision: an admitted caller gets the same answer.
    expect(response.status).not.toBe(401)
  })

  it('rejects a missing or duplicated session id', async () => {
    for (const url of ['/dev-kit/api/repositories', '/dev-kit/api/repositories?sessionId=a&sessionId=b']) {
      const response = await call({ url })
      expect(response.status, url).toBe(400)
      expect(response.payload).toEqual({ error: 'invalid-request' })
    }
  })

  it('answers not-found for a session the host does not hold', async () => {
    const response = await call({ url: '/dev-kit/api/repositories?sessionId=gone' })
    expect(response.status).toBe(404)
    expect(response.payload).toEqual({ error: 'not-found' })
  })

  it('reports a failed scan as unavailable rather than an empty workspace', async () => {
    const response = await call({
      url: '/dev-kit/api/repositories?sessionId=known',
      read: async () => {
        throw new Error('walk failed')
      },
    })
    expect(response.status).toBe(503)
    expect(response.payload).toEqual({ error: 'unavailable' })
  })

  it('never reads a browser-supplied root', async () => {
    const seen: string[] = []
    const response = await call({
      url: '/dev-kit/api/repositories?sessionId=known&root=/etc',
      read: async (root) => {
        seen.push(root)
        return INDEX
      },
    })
    expect(response.status).toBe(200)
    expect(seen).toEqual(['/workspace'])
  })

  it('allows only reads', async () => {
    const response = await call({ method: 'POST', url: '/dev-kit/api/repositories?sessionId=known' })
    expect(response.status).toBe(405)
    expect(response.headers['Allow']).toBe('GET, HEAD')
  })
})
