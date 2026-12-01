import { describe, expect, it } from 'vitest'
import { Readable } from 'node:stream'
import { directoryLockRoute, type LockReader } from '../../src/directory-lock/routes.js'
import type { DirectoryLock } from '../../src/directory-lock/types.js'

function fakeLocks(seed: Record<string, DirectoryLock> = {}) {
  const locks = new Map(Object.entries(seed))
  return {
    locks,
    get: (sessionId: string) => locks.get(sessionId),
    set: async (sessionId: string, path: string, at: number) => {
      const lock = { path, at }
      locks.set(sessionId, lock)
      return lock
    },
    clear: async (sessionId: string) => locks.delete(sessionId),
  } satisfies LockReader & { locks: Map<string, DirectoryLock> }
}

function call(
  locks: LockReader,
  options: {
    method?: string
    url: string
    body?: unknown
    owner?: boolean
    admitted?: boolean
    contentType?: string
  },
) {
  const response = {
    headers: {} as Record<string, string>,
    status: 0,
    payload: undefined as unknown,
    writableEnded: false,
    setHeader(key: string, value: string) {
      this.headers[key] = value
    },
    writeHead(status: number, headers?: Record<string, string>) {
      this.status = status
      if (headers) Object.assign(this.headers, headers)
      return this
    },
    once() {
      return this
    },
    end(payload?: string) {
      this.writableEnded = true
      this.payload = payload === undefined ? undefined : JSON.parse(payload)
    },
  }
  const request = Readable.from(options.body === undefined ? [] : [Buffer.from(JSON.stringify(options.body))]) as never
  Object.assign(request as object, {
    method: options.method ?? 'GET',
    url: options.url,
    headers: { 'content-type': options.contentType ?? 'application/json' },
  })
  const connection = {
    admit: () =>
      options.admitted === false
        ? { rejection: 401 }
        : { peer: { principal: { kind: options.owner === false ? 'guest' : 'owner' } } },
  }
  return directoryLockRoute(connection as never, locks, () => 5_000)(request, response as never).then(() => response)
}

describe('directory lock route', () => {
  it('requires owner admission before any read or write', async () => {
    const locks = fakeLocks()
    expect((await call(locks, { url: '/dev-kit/api/directory-lock?sessionId=seat', admitted: false })).status).toBe(401)
    // An admitted caller is served regardless of principal kind.
    expect((await call(locks, { url: '/dev-kit/api/directory-lock?sessionId=seat', owner: false })).status).not.toBe(
      401,
    )
    expect(locks.locks.size).toBe(0)
  })

  it('rejects every method but GET and POST', async () => {
    const locks = fakeLocks()
    const response = await call(locks, { method: 'DELETE', url: '/dev-kit/api/directory-lock?sessionId=seat' })
    expect(response.status).toBe(405)
    expect(response.headers.Allow).toBe('GET, POST')
  })

  it('reports no pin as an explicit null rather than a missing field', async () => {
    const response = await call(fakeLocks(), { url: '/dev-kit/api/directory-lock?sessionId=seat' })
    expect(response.status).toBe(200)
    expect(response.payload).toEqual({ lock: null })
  })

  it('pins, reads back and clears one Session', async () => {
    const locks = fakeLocks()
    const set = await call(locks, {
      method: 'POST',
      url: '/dev-kit/api/directory-lock',
      body: { sessionId: 'seat', path: '/workspace/a' },
    })
    expect(set.status).toBe(200)
    expect(set.payload).toEqual({ lock: { path: '/workspace/a', at: 5_000 } })

    const read = await call(locks, { url: '/dev-kit/api/directory-lock?sessionId=seat' })
    expect(read.payload).toEqual({ lock: { path: '/workspace/a', at: 5_000 } })

    const cleared = await call(locks, {
      method: 'POST',
      url: '/dev-kit/api/directory-lock',
      body: { sessionId: 'seat', path: null },
    })
    expect(cleared.payload).toEqual({ lock: null })
    expect(locks.locks.size).toBe(0)
  })

  it('refuses a relative or unbounded path and unknown fields', async () => {
    const locks = fakeLocks()
    for (const body of [
      { sessionId: 'seat', path: 'relative/path' },
      { sessionId: 'seat', path: `/workspace/${'a'.repeat(5_000)}` },
      { sessionId: 'seat', path: '/workspace/a', extra: 1 },
      { sessionId: 'bad id', path: '/workspace/a' },
      { path: '/workspace/a' },
    ]) {
      const response = await call(locks, { method: 'POST', url: '/dev-kit/api/directory-lock', body })
      expect(response.status).toBe(400)
      expect(response.payload).toEqual({ error: 'invalid-request' })
    }
    expect(locks.locks.size).toBe(0)
  })

  it('requires exactly one Session and a JSON body', async () => {
    const locks = fakeLocks()
    expect((await call(locks, { url: '/dev-kit/api/directory-lock' })).status).toBe(400)
    expect((await call(locks, { url: '/dev-kit/api/directory-lock?sessionId=one&sessionId=two' })).status).toBe(400)
    expect(
      (
        await call(locks, {
          method: 'POST',
          url: '/dev-kit/api/directory-lock',
          body: { sessionId: 'seat', path: '/workspace/a' },
          contentType: 'text/plain',
        })
      ).status,
    ).toBe(415)
  })

  it('accepts Windows and UNC absolute paths', async () => {
    const locks = fakeLocks()
    for (const path of ['C:\\work\\repo', '\\\\server\\share\\repo']) {
      const response = await call(locks, {
        method: 'POST',
        url: '/dev-kit/api/directory-lock',
        body: { sessionId: 'seat', path },
      })
      expect(response.status).toBe(200)
    }
  })
})
