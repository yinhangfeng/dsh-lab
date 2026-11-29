/**
 * Bounded ownership drain. A provider or reader that ignores `AbortSignal` must
 * not keep an unload, HMR or toggle-off pending forever: the caller gets a
 * truthful "we stopped waiting" answer and can report it.
 */
export const ORGANIZATION_DRAIN_LIMIT_MS = 5_000
export async function drainWithin(
  pending: Iterable<Promise<unknown>>,
  limitMs: number = ORGANIZATION_DRAIN_LIMIT_MS,
): Promise<'settled' | 'timed-out'> {
  const settled = Promise.allSettled([...pending]).then(() => 'settled' as const)
  if (!Number.isFinite(limitMs) || limitMs <= 0) return settled
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timed-out'>((resolve) => {
    timer = setTimeout(() => resolve('timed-out'), limitMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([settled, timeout])
  } finally {
    clearTimeout(timer)
  }
}
