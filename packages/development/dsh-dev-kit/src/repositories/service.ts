/** A bounded, serialized scan queue with per-root coalescing and invalidation fencing. */
import { scanRepositories, type ScanOptions } from './scan.js'
import type { RepositoryIndex } from './types.js'

export const REPOSITORY_INDEX_TTL_MS = 30_000
const ROOT_LIMIT = 8
interface Pending {
  controller: AbortController
  promise: Promise<RepositoryIndex>
}

export class RepositoryIndexService {
  private cached = new Map<string, { index: RepositoryIndex; at: number }>()
  private pending = new Map<string, Pending>()
  private tail: Promise<void> = Promise.resolve()
  private generation = 0

  constructor(
    private readonly ttlMs: number = REPOSITORY_INDEX_TTL_MS,
    private readonly options: ScanOptions = {},
    private readonly scan: typeof scanRepositories = scanRepositories,
  ) {}

  async read(root: string, now: number = Date.now()): Promise<RepositoryIndex> {
    const cached = this.cached.get(root)
    if (cached && now - cached.at < this.ttlMs) return cached.index
    const pending = this.pending.get(root)
    if (pending) return pending.promise
    if (this.pending.size >= ROOT_LIMIT) throw new Error('repository-scan-capacity')
    const generation = this.generation
    const controller = new AbortController()
    const promise = this.tail.then(async () => {
      controller.signal.throwIfAborted()
      const index = await this.scan(root, { ...this.options, signal: controller.signal })
      controller.signal.throwIfAborted()
      if (generation !== this.generation) throw new Error('repository-scan-invalidated')
      this.cached.delete(root)
      if (this.cached.size >= ROOT_LIMIT) this.cached.delete(this.cached.keys().next().value!)
      this.cached.set(root, { index, at: Date.now() })
      return index
    })
    const tracked = promise.finally(() => {
      if (this.pending.get(root)?.promise === tracked) this.pending.delete(root)
    })
    this.pending.set(root, { controller, promise: tracked })
    // A failed or aborted scan cannot poison later roots, and no scans overlap.
    this.tail = tracked.then(
      () => {},
      () => {},
    )
    return tracked
  }

  /** Disabling/unloading cancels pending work and prevents late cache repopulation. */
  invalidate(): void {
    this.generation += 1
    for (const item of this.pending.values()) item.controller.abort()
    this.pending.clear()
    this.cached.clear()
  }
}
