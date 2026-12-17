import type { GitWorld } from './git.js'

import type { CheckoutState, CheckoutTracking } from '../types.js'

export type CheckoutStatus = CheckoutState

export interface CheckoutStatusCacheOptions {
  now?: () => number
  negativeTtlMs?: number
}

/**
 * How long one observation stays readable.
 *
 * The reader only ever `peek`s this cache; a fresh probe is a separate, throttled
 * background pass. The TTL must therefore outlive a whole refresh cycle — the gate
 * between passes plus the time every probe in one pass needs — or the entry expires
 * before its replacement lands and the UI blinks between a state and `unknown`.
 *
 * One pass probes each path twice: the resolver refreshes its identity and the
 * status probe reads the checkout, and both share one budgeted queue. Budget the
 * cycle as `gate + 2 × paths ÷ probe rate`; the `git-status` tests pin the result
 * against the real path bound so this constant cannot silently drift below it.
 *
 * The window is a minute rather than seconds: a visible reader renews status at its
 * own demand gate (see `GIT_DEMAND_INTERVAL_MS` in the client store), and every probe
 * spawns a managed subprocess on the shared Host event loop. A shorter window buys
 * no freshness the badge can show.
 */
export const CHECKOUT_STATUS_TTL_MS = 60_000

const statusArgs = [
  'status',
  '--porcelain=v2',
  '--branch',
  '-z',
  '--untracked-files=normal',
  '--ignore-submodules=none',
] as const

/** Parse metadata headers only. File records are discarded without retaining names. */
export function parseCheckoutStatus(output: string): Pick<CheckoutStatus, 'state' | 'tracking'> {
  // A successful empty body is clean but cannot establish upstream synchronization.
  if (!output.startsWith('# ')) return { state: output.length === 0 ? 'clean' : 'dirty' }
  const fields = new Map<string, string>()
  let offset = 0
  while (output.startsWith('# ', offset)) {
    const end = output.indexOf('\0', offset)
    if (end < 0) return { state: 'unknown' }
    const header = output.slice(offset + 2, end),
      split = header.indexOf(' ')
    if (split < 0) return { state: 'unknown' }
    const key = header.slice(0, split)
    if (fields.has(key)) return { state: 'unknown' }
    fields.set(key, header.slice(split + 1))
    offset = end + 1
  }
  const state = offset === output.length ? 'clean' : 'dirty'
  const oid = fields.get('branch.oid'),
    head = fields.get('branch.head')
  let tracking: CheckoutTracking = { state: 'unknown' }
  if (oid === '(initial)' && head) tracking = { state: 'unborn' }
  else if (oid && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) && head) {
    if (head === '(detached)') tracking = { state: 'detached' }
    else if (!fields.has('branch.upstream') && !fields.has('branch.ab')) tracking = { state: 'no-upstream' }
    else if (fields.get('branch.upstream')) {
      const match = /^\+(\d+) -(\d+)$/.exec(fields.get('branch.ab') ?? '')
      if (match) {
        const ahead = Number(match[1]),
          behind = Number(match[2])
        if (Number.isSafeInteger(ahead) && Number.isSafeInteger(behind))
          tracking = {
            state: ahead ? (behind ? 'diverged' : 'ahead') : behind ? 'behind' : 'synced',
            ahead,
            behind,
          }
      }
    }
  }
  return { state, tracking: Object.freeze(tracking) }
}

/** Memory-only observations; the caller supplies roots from its authorized checkout snapshot. */
export class CheckoutStatusCache {
  private readonly cache = new Map<string, CheckoutStatus>()
  private readonly inflight = new Map<string, Promise<CheckoutStatus>>()
  private readonly now: () => number
  private readonly negativeTtlMs: number

  constructor(
    private readonly world: GitWorld,
    private readonly cacheSize = 512,
    private readonly ttlMs = CHECKOUT_STATUS_TTL_MS,
    options: CheckoutStatusCacheOptions = {},
  ) {
    if (!Number.isSafeInteger(cacheSize) || cacheSize < 0) throw new RangeError('Invalid checkout status cache size')
    if (!Number.isFinite(ttlMs) || ttlMs < 0) throw new RangeError('Invalid checkout status cache TTL')
    this.now = options.now ?? Date.now
    this.negativeTtlMs = options.negativeTtlMs ?? 2_000
    if (!Number.isFinite(this.negativeTtlMs) || this.negativeTtlMs < 0)
      throw new RangeError('Invalid checkout status negative TTL')
  }

  /**
   * Pure synchronous read.
   *
   * Past its freshness window an observation is still returned, flagged `stale`,
   * rather than replaced by `unknown`. A reader cannot tell `unknown` apart from
   * "this checkout has no state", so dropping the value made the Git badge blink
   * off between probes; the flag keeps the reading honest without hiding it.
   */
  peek(root: string, identity?: string): CheckoutStatus {
    const cached = this.cache.get(JSON.stringify([root, identity ?? null]))
    if (!cached) return Object.freeze({ state: 'unknown', checkedAt: 0 })
    const age = this.now() - cached.checkedAt
    if (age >= 0 && age < this.cacheTtl(cached)) return cached
    return Object.freeze({ ...cached, stale: true as const })
  }
  private cacheTtl(status: CheckoutStatus): number {
    return status.state === 'unknown' || status.state === 'non-git'
      ? Math.min(this.ttlMs, this.negativeTtlMs)
      : this.ttlMs
  }

  /**
   * Identity is the caller's checkout epoch, not a path or route to resolve.
   *
   * `maxAgeMs` lets a caller ask for a fresher observation than the readability
   * TTL allows. The background refresh pass uses it to renew entries *before* they
   * expire: without that, probing is purely cache-driven, the refresh cadence
   * collapses onto the TTL, and every entry spends the tail of each cycle as
   * `unknown` — which the reader renders as a Git badge that blinks off and on.
   */
  read(root: string, identity?: string, options: { maxAgeMs?: number } = {}): Promise<CheckoutStatus> {
    const key = JSON.stringify([root, identity ?? null])
    const pending = this.inflight.get(key)
    if (pending) return pending

    const cached = this.cache.get(key)
    if (cached) {
      const age = this.now() - cached.checkedAt
      const readable = Math.min(this.cacheTtl(cached), options.maxAgeMs ?? Infinity)
      // Re-insert to refresh recency, then keep the entry in place even when it needs
      // replacing: dropping it would make `peek` answer "nothing observed" for as long
      // as the replacement probe runs, which the reader cannot tell apart from a
      // checkout that has no state at all.
      this.cache.delete(key)
      this.cache.set(key, cached)
      if (age >= 0 && age < readable) return Promise.resolve(cached)
    }

    const value = this.inspect(root)
      .then((status) => {
        // Negative observations are bounded cooldowns, never transformed into clean.
        if (this.cacheSize > 0 && this.cacheTtl(status) > 0) {
          this.cache.set(key, status)
          if (this.cache.size > this.cacheSize) this.cache.delete(this.cache.keys().next().value!)
        }
        return status
      })
      .finally(() => {
        this.inflight.delete(key)
      })
    // Inflight entries live only until settlement, independently of completed-result eviction.
    this.inflight.set(key, value)
    return value
  }

  private async inspect(root: string): Promise<CheckoutStatus> {
    let status: Pick<CheckoutStatus, 'state' | 'tracking'> = { state: 'unknown' }
    try {
      // GitWorld owns the process deadline, output bounds and cleanup. Never retain filenames.
      const output = await this.world.git(root, statusArgs)
      if (output !== undefined) status = parseCheckoutStatus(output)
      else if ((await this.world.git(root, ['rev-parse', '--is-inside-work-tree'])) === 'false')
        status = { state: 'non-git' }
    } catch {
      /* Unknown is not evidence of a clean checkout. */
    }
    return Object.freeze({ ...status, checkedAt: this.now() })
  }
}
