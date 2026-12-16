/**
 * 常用模型 ranking cache: one shared read of the Host route for every menu row.
 */
import { FAVORITE_ROWS, readFavorites, type FavoritesSnapshot } from './model-favorites-model.ts'

/** Shared, plugin-owned cache of the Host ranking. One request in flight at a time. */
export interface FavoritesStore {
  getSnapshot: () => FavoritesSnapshot
  subscribe: (listener: () => void) => () => void
  refresh: () => Promise<void>
  /** Clear one pair's counters; true when the Host returned the updated ranking. */
  remove: (provider: string, model: string) => Promise<boolean>
  dispose: () => void
}

/**
 * Read the ranking from the Host.
 * @param routeUrl - same-origin URL of the usage route.
 * @param fetchImpl - the page's fetch, injectable for tests.
 * @returns a snapshot store the rows subscribe to.
 */
export function createFavoritesStore(routeUrl: () => string, fetchImpl: typeof window.fetch): FavoritesStore {
  let snapshot: FavoritesSnapshot = Object.freeze({ status: 'idle', entries: [], count: FAVORITE_ROWS })
  let inflight: Promise<void> | undefined
  const listeners = new Set<() => void>()
  const publish = (next: FavoritesSnapshot): void => {
    snapshot = Object.freeze(next)
    // A Set tolerates a listener unsubscribing while it is being notified.
    for (const listener of listeners) listener()
  }
  const refresh = (): Promise<void> => {
    if (inflight) return inflight
    inflight = (async () => {
      publish({ status: 'loading', entries: snapshot.entries, count: snapshot.count })
      try {
        const response = await fetchImpl(routeUrl(), {
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { accept: 'application/json' },
        })
        if (response.status === 404 || response.status === 403) {
          publish({ status: 'unavailable', entries: [], count: snapshot.count })
          return
        }
        if (!response.ok) throw new Error('http')
        const payload = readFavorites(await response.json().catch(() => undefined))
        if (payload === undefined) {
          publish({ status: 'invalid', entries: [], count: snapshot.count })
          return
        }
        publish({ status: 'ready', entries: payload.entries, count: payload.count })
      } catch {
        // Keep whatever was already shown: a transient failure must not empty the menu.
        publish({
          status: snapshot.entries.length > 0 ? 'stale' : 'failed',
          entries: snapshot.entries,
          count: snapshot.count,
        })
      } finally {
        inflight = undefined
      }
    })()
    return inflight
  }
  const remove = async (provider: string, model: string): Promise<boolean> => {
    // Let a pending read finish first: its older ranking must not land after the removal.
    if (inflight) await inflight
    try {
      const response = await fetchImpl(`${routeUrl()}/remove`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ provider, model }),
      })
      if (!response.ok) return false
      const payload = readFavorites(await response.json().catch(() => undefined))
      if (payload === undefined) return false
      publish({ status: 'ready', entries: payload.entries, count: payload.count })
      return true
    } catch {
      // A failed explicit action keeps the ranking the reader already sees.
      return false
    }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    refresh,
    remove,
    dispose: () => listeners.clear(),
  }
}
