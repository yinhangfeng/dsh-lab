import { createServer, type Server } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { probeListening, spawnDetached } from '../../src/maintenance/probes.js'

const servers: Server[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
    })
  }
})

/** A real listening socket, so the probe exercises the same path a restart does. */
async function listen(host = '127.0.0.1'): Promise<number> {
  const server = createServer()
  servers.push(server)
  await new Promise<void>((resolve) => {
    server.listen(0, host, resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return address.port
}

describe('probeListening', () => {
  it('reports an accepting port', async () => {
    const port = await listen()
    await expect(probeListening(`http://127.0.0.1:${port}`)).resolves.toBe(`tcp :${port} accepting`)
  })

  it('probes the address the origin names, not loopback', async () => {
    // A Host may bind one concrete interface; probing 127.0.0.1 would then fail.
    const port = await listen('127.0.0.1')
    await expect(probeListening(`https://127.0.0.1:${port}`)).resolves.toBe(`tcp :${port} accepting`)
  })

  it('reports nothing when the port is closed', async () => {
    const port = await listen()
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve()
        })
      })
    }
    await expect(probeListening(`http://127.0.0.1:${port}`)).resolves.toBeUndefined()
  })

  it('rejects origins it cannot turn into a port', async () => {
    await expect(probeListening('not a url')).resolves.toBeUndefined()
    await expect(probeListening('http://127.0.0.1:99999')).resolves.toBeUndefined()
    await expect(probeListening('')).resolves.toBeUndefined()
  })
})

/**
 * A detached restart helper that cannot be started must not take the Host down.
 *
 * `child_process.spawn` reports a missing executable asynchronously through an
 * `'error'` event; without a listener that event becomes an uncaught exception.
 */
describe('detached restart helper', () => {
  it('reports an asynchronously missing executable instead of throwing an uncaught error', async () => {
    const errors: Error[] = []
    // A missing binary in a readable directory is reported through the 'error' event,
    // not by throwing: this is the path that used to end the Host.
    const started = spawnDetached(['/definitely-not-a-binary-xyz'], (error) => errors.push(error))
    expect(started).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(errors).toHaveLength(1)
    expect(String(errors[0])).toContain('ENOENT')
  })

  it('reports a synchronously invalid path and still returns false', () => {
    const errors: Error[] = []
    // A path under a non-directory throws synchronously (ENOTDIR on Linux).
    expect(spawnDetached(['/dev/null/definitely-not-a-binary'], (error) => errors.push(error))).toBe(false)
    expect(errors).toHaveLength(1)
  })

  it('returns false for an empty argv', () => {
    expect(spawnDetached([], () => undefined)).toBe(false)
  })

  it('does not require a listener', async () => {
    // Even without a callback the asynchronous error must be swallowed, never re-thrown.
    expect(spawnDetached(['/definitely-not-a-binary-xyz'])).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 50))
  })

  it('starts a real helper', async () => {
    const errors: Error[] = []
    const started = spawnDetached(['/bin/sh', '-c', 'true'], (error) => errors.push(error))
    expect(started).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(errors).toHaveLength(0)
  })
})
