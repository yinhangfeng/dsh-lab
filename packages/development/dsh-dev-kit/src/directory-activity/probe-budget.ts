import type { GitWorld } from './git.js'

export interface ProbeBudgetOptions {
  concurrency?: number
  startsPerSecond?: number
  burst?: number
  maxQueued?: number
  now?: () => number
}
export interface ProbeLedger {
  active: number
  queued: number
  started: number
  completed: number
  failed: number
  rejected: number
}
export interface BudgetedGitWorld extends GitWorld {
  readonly ledger: Readonly<ProbeLedger>
  dispose(): void
}

/** One execution-world owner; all Git commands (identity and status) share this queue. */
export function budgetGitWorld(
  world: GitWorld,
  signal: AbortSignal,
  options: ProbeBudgetOptions = {},
): BudgetedGitWorld {
  // Wrapping the same owned world twice must not create an independent budget.
  const existing = budgets.get(world)
  if (existing) return existing
  const concurrency = options.concurrency ?? 2
  const rate = options.startsPerSecond ?? 4
  const burst = options.burst ?? 8
  const maxQueued = options.maxQueued ?? 512
  for (const value of [concurrency, burst, maxQueued]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('Invalid Git probe budget')
  }
  if (!Number.isFinite(rate) || rate <= 0) throw new RangeError('Invalid Git probe rate')
  const now = options.now ?? Date.now
  const ledger: ProbeLedger = { active: 0, queued: 0, started: 0, completed: 0, failed: 0, rejected: 0 }
  const queue: Array<{
    cwd: string
    args: readonly string[]
    resolve: (value: string | undefined) => void
    reject: (error: unknown) => void
  }> = []
  let tokens = burst,
    at = now(),
    disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined

  function dispose() {
    if (disposed) return
    disposed = true
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    signal.removeEventListener('abort', dispose)
    ledger.rejected += queue.length
    for (const item of queue.splice(0)) item.resolve(undefined)
    ledger.queued = 0
    // Active process ranges remain owned by world and its AbortSignal, never this scheduler.
  }
  function drain() {
    if (disposed || signal.aborted) {
      dispose()
      return
    }
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    const time = now()
    tokens = Math.min(burst, tokens + (Math.max(0, time - at) * rate) / 1_000)
    at = Math.max(at, time)
    while (queue.length && ledger.active < concurrency && tokens >= 1) {
      const item = queue.shift()!
      ledger.queued = queue.length
      tokens--
      ledger.active++
      // Recheck cancellation before the actual world invocation, not just queue admission.
      void Promise.resolve()
        .then(async () => {
          if (disposed || signal.aborted) {
            ledger.rejected++
            return undefined
          }
          ledger.started++
          try {
            const value = await world.git(item.cwd, item.args)
            ledger.completed++
            return value
          } catch (error) {
            ledger.failed++
            throw error
          }
        })
        .then(item.resolve, item.reject)
        .finally(() => {
          ledger.active--
          drain()
        })
    }
    if (queue.length && ledger.active < concurrency) {
      timer = setTimeout(drain, Math.max(1, Math.ceil(((1 - tokens) * 1_000) / rate)))
    }
  }
  const wrapped: BudgetedGitWorld = {
    canonical: (path) => world.canonical(path),
    stat: (path) => world.stat(path),
    ...(world.version ? { version: (path: string) => world.version!(path) } : {}),
    git: (cwd, args) => {
      if (disposed || signal.aborted || queue.length >= maxQueued) {
        ledger.rejected++
        return Promise.resolve(undefined)
      }
      return new Promise((resolve, reject) => {
        queue.push({ cwd, args: [...args], resolve, reject })
        ledger.queued = queue.length
        drain()
      })
    },
    get ledger() {
      return Object.freeze({ ...ledger })
    },
    dispose,
  }
  budgets.set(world, wrapped)
  budgets.set(wrapped, wrapped)
  signal.addEventListener('abort', dispose, { once: true })
  if (signal.aborted) dispose()
  return wrapped
}
const budgets = new WeakMap<GitWorld, BudgetedGitWorld>()
