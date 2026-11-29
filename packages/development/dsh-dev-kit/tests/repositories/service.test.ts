import { describe, expect, it, vi } from 'vitest'
import { RepositoryIndexService } from '../../src/repositories/service.js'
import type { RepositoryIndex } from '../../src/repositories/types.js'

const index = (root: string): RepositoryIndex => ({
  schemaVersion: 1,
  root,
  scannedAt: Date.now(),
  repos: [],
  notes: [],
})
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('bounded repository scan scheduler', () => {
  it('serializes roots and coalesces A → B → A instead of spawning duplicate scans', async () => {
    const first = deferred<RepositoryIndex>()
    const scan = vi.fn(async (root: string) => (root === '/a' ? first.promise : index(root)))
    const service = new RepositoryIndexService(30_000, {}, scan)
    const a = service.read('/a'),
      b = service.read('/b'),
      aAgain = service.read('/a')
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(1))
    first.resolve(index('/a'))
    const results = await Promise.all([a, b, aAgain])
    expect(results.map((value) => value.root)).toEqual(['/a', '/b', '/a'])
    expect(scan.mock.calls.map(([root]) => root)).toEqual(['/a', '/b'])
    await service.read('/a')
    expect(scan).toHaveBeenCalledTimes(2)
  })

  it('fences invalidated scans even if the scanner ignores the abort signal', async () => {
    const first = deferred<RepositoryIndex>()
    const signals: AbortSignal[] = []
    const scan = vi.fn(async (root: string, options?: { signal?: AbortSignal }) => {
      signals.push(options!.signal!)
      return signals.length === 1 ? first.promise : index(root)
    })
    const service = new RepositoryIndexService(30_000, {}, scan)
    const old = service.read('/a')
    const refused = expect(old).rejects.toThrow()
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(1))
    service.invalidate()
    expect(signals[0]!.aborted).toBe(true)
    const next = service.read('/a')
    first.resolve(index('/old'))
    await refused
    expect((await next).root).toBe('/a')
    expect((await service.read('/a')).root).toBe('/a')
    expect(scan).toHaveBeenCalledTimes(2)
  })

  it('bounds pending distinct roots and lets failure leave the scheduler retryable', async () => {
    const first = deferred<RepositoryIndex>()
    const scan = vi.fn(async (root: string) => (root === '/0' ? first.promise : index(root)))
    const service = new RepositoryIndexService(30_000, {}, scan)
    const queued = Array.from({ length: 8 }, (_, n) => service.read(`/${n}`))
    await expect(service.read('/overflow')).rejects.toThrow('repository-scan-capacity')
    first.resolve(index('/0'))
    await Promise.all(queued)
    expect((await service.read('/overflow')).root).toBe('/overflow')
    scan.mockRejectedValueOnce(new Error('failed scan'))
    await expect(service.read('/failure')).rejects.toThrow('failed scan')
    expect((await service.read('/failure')).root).toBe('/failure')
  })

  it('refreshes expired entries', async () => {
    const scan = vi.fn(async (root: string) => index(root))
    const service = new RepositoryIndexService(10, {}, scan)
    await service.read('/a')
    await service.read('/a', Date.now() + 20)
    expect(scan).toHaveBeenCalledTimes(2)
  })
})
