import { describe, expect, it, vi } from 'vitest'
import { REFERENCE_LIMITS } from '../../src/repositories/references.js'
import { repositoryReferencesRoute } from '../../src/repositories/references-routes.js'
import type { RepositoryIndex } from '../../src/repositories/types.js'

const INDEX: RepositoryIndex = {
  schemaVersion: 1,
  root: '/workspace',
  scannedAt: 7,
  repos: [
    {
      id: 'acme/alpha',
      name: 'alpha',
      owner: 'acme',
      host: 'git.example.com',
      origin: 'git@git.example.com:acme/alpha.git',
      primary: '/workspace/alpha',
      checkouts: [
        { path: '/workspace/alpha', kind: 'primary', branch: 'main' },
        { path: '/workspace/alpha-feature', kind: 'worktree', branch: 'feature' },
      ],
    },
  ],
  notes: [],
}

/** Recorder double: the route's own contract, without a storage medium behind it. */
function recorder(initial: Record<string, string[]> = {}) {
  const byRoot = new Map(Object.entries(initial))
  const record = vi.fn(async (root: string, path: string) => {
    const next = [path, ...(byRoot.get(root) ?? []).filter((seen) => seen !== path)]
    byRoot.set(root, next)
    return next
  })
  return { list: (root: string) => byRoot.get(root) ?? [], record }
}

type Recorder = ReturnType<typeof recorder>

interface CallOptions {
  method?: string
  url?: string
  owner?: boolean
  admitted?: boolean
  body?: string
  contentType?: string | null
  contentLength?: string
  read?: (root: string) => Promise<RepositoryIndex>
  recorder?: Recorder
  roots?: Record<string, string>
  now?: () => number
}

async function call(options: CallOptions = {}) {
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
  const headers: Record<string, string> = {}
  if (options.contentType !== null) headers['content-type'] = options.contentType ?? 'application/json'
  if (options.contentLength !== undefined) headers['content-length'] = options.contentLength
  const chunks = options.body === undefined ? [] : [Buffer.from(options.body)]
  const request = {
    method: options.method ?? 'GET',
    url: options.url ?? '/dev-kit/api/repository-references',
    headers,
    destroy: vi.fn(),
    // A POST body is consumed as a stream; one chunk is all a pick needs.
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
  const connection = {
    admit: () =>
      options.admitted === false
        ? { rejection: 401 }
        : { peer: { principal: { kind: options.owner === false ? 'guest' : 'owner' } } },
  }
  const references = options.recorder ?? recorder()
  const handler = repositoryReferencesRoute(
    connection as never,
    references,
    (sessionId) => options.roots?.[sessionId] ?? (sessionId === 'known' ? '/workspace' : undefined),
    options.read ?? (async (_root: string) => INDEX),
    // A fixed clock by default: the route's real one would make the stamp untestable.
    options.now ?? (() => 7),
  )
  await handler(request as never, response as never)
  return { response, references }
}

describe('repository references route', () => {
  it('serves the workspace picks newest first', async () => {
    const { response } = await call({
      url: '/dev-kit/api/repository-references?sessionId=known',
      recorder: recorder({ '/workspace': ['/workspace/alpha-feature', '/workspace/alpha'] }),
    })
    expect(response.status).toBe(200)
    expect(response.payload).toEqual({
      schemaVersion: 1,
      root: '/workspace',
      paths: ['/workspace/alpha-feature', '/workspace/alpha'],
    })
    expect(response.headers['Cache-Control']).toBe('no-store')
  })

  it('answers not-found for a session the host does not hold', async () => {
    const { response } = await call({ url: '/dev-kit/api/repository-references?sessionId=gone' })
    expect(response.status).toBe(404)
    expect(response.payload).toEqual({ error: 'not-found' })
  })

  it('serves an admitted caller whatever its principal kind', async () => {
    // Principal kind is not DevKit's decision: the Host admits the request, the route serves it.
    for (const method of ['GET', 'POST']) {
      const { response } = await call({
        method,
        owner: false,
        body: JSON.stringify({ sessionId: 'known', path: '/workspace/alpha' }),
      })
      expect(response.status, method).not.toBe(401)
      expect(response.status, method).not.toBe(403)
      // The refusal path is what had to stay uncacheable; the served path must be too.
      expect(response.headers['Cache-Control'], method).toBe('no-store')
    }
  })

  it('answers with the connection admission rejection', async () => {
    const { response } = await call({ admitted: false })
    expect(response.status).toBe(401)
    expect(response.payload).toBeUndefined()
  })

  it('allows only reads and picks', async () => {
    const { response } = await call({ method: 'PUT' })
    expect(response.status).toBe(405)
    expect(response.headers['Allow']).toBe('GET, POST')
  })

  it('records a pick the workspace index reports and answers the updated list', async () => {
    const { response, references } = await call({
      method: 'POST',
      body: JSON.stringify({ sessionId: 'known', path: '/workspace/alpha-feature' }),
      recorder: recorder({ '/workspace': ['/workspace/alpha'] }),
    })
    expect(response.status).toBe(200)
    expect(response.payload).toEqual({
      schemaVersion: 1,
      root: '/workspace',
      paths: ['/workspace/alpha-feature', '/workspace/alpha'],
    })
    expect(references.record).toHaveBeenCalledWith('/workspace', '/workspace/alpha-feature', 7)
  })

  it('stamps every pick with the host clock', async () => {
    let clock = 0
    const references = recorder()
    const pick = (path: string) =>
      call({
        method: 'POST',
        body: JSON.stringify({ sessionId: 'known', path }),
        recorder: references,
        now: () => (clock += 1),
      })
    await pick('/workspace/alpha')
    await pick('/workspace/alpha-feature')
    // The clock is read per pick, not captured once when the route was registered.
    expect(references.record).toHaveBeenNthCalledWith(1, '/workspace', '/workspace/alpha', 1)
    expect(references.record).toHaveBeenNthCalledWith(2, '/workspace', '/workspace/alpha-feature', 2)
  })

  it('answers not-found for a pick in a session the host does not hold', async () => {
    const { response, references } = await call({
      method: 'POST',
      body: JSON.stringify({ sessionId: 'gone', path: '/workspace/alpha' }),
    })
    expect(response.status).toBe(404)
    expect(response.payload).toEqual({ error: 'not-found' })
    expect(references.record).not.toHaveBeenCalled()
  })

  it('refuses a path the workspace index does not report', async () => {
    // A plausible-looking path is still not a checkout this Host scanned.
    const { response, references } = await call({
      method: 'POST',
      body: JSON.stringify({ sessionId: 'known', path: '/workspace/alpha/nested' }),
    })
    expect(response.status).toBe(400)
    expect(response.payload).toEqual({ error: 'invalid-request' })
    expect(references.record).not.toHaveBeenCalled()
  })

  it('rejects a body with missing or extra fields', async () => {
    const bodies = [
      { path: '/workspace/alpha' },
      { sessionId: 'known' },
      // The root comes from the Session: a browser-supplied one is an extra field.
      { sessionId: 'known', path: '/workspace/alpha', root: '/etc' },
    ]
    for (const body of bodies) {
      const { response, references } = await call({ method: 'POST', body: JSON.stringify(body) })
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(response.payload, JSON.stringify(body)).toEqual({ error: 'invalid-request' })
      expect(references.record).not.toHaveBeenCalled()
    }
  })

  it('rejects a body that is not JSON', async () => {
    const read = vi.fn(async (_root: string) => INDEX)
    const { response, references } = await call({
      method: 'POST',
      body: JSON.stringify({ sessionId: 'known', path: '/workspace/alpha' }),
      contentType: 'text/plain',
      read,
    })
    expect(response.status).toBe(415)
    expect(response.payload).toEqual({ error: 'invalid-request' })
    // Neither the index nor the record is touched for a request that is already unusable.
    expect(read).not.toHaveBeenCalled()
    expect(references.record).not.toHaveBeenCalled()
  })

  it('rejects an oversized body before reading it', async () => {
    const read = vi.fn(async (_root: string) => INDEX)
    const { response } = await call({
      method: 'POST',
      body: JSON.stringify({ sessionId: 'known', path: '/workspace/alpha' }),
      contentLength: String(REFERENCE_LIMITS.bodyBytes + 1),
      read,
    })
    expect(response.status).toBe(413)
    expect(response.payload).toEqual({ error: 'input-limit' })
    expect(read).not.toHaveBeenCalled()
  })

  it('reports a failed index read as unavailable', async () => {
    const { response, references } = await call({
      method: 'POST',
      body: JSON.stringify({ sessionId: 'known', path: '/workspace/alpha' }),
      read: async () => {
        throw new Error('walk failed')
      },
    })
    expect(response.status).toBe(503)
    expect(response.payload).toEqual({ error: 'unavailable' })
    expect(references.record).not.toHaveBeenCalled()
  })
})
