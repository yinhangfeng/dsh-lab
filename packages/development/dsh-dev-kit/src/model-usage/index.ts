import type { Context } from '@deepseek-ai/cordis'
import { admissionFor } from '../admission.js'
import { modelUsageRemoveRoute, modelUsageRoute } from './routes.js'
import { ModelUsageStore } from './store.js'
import { trackModelUsage } from './tracker.js'
import { MODEL_USAGE_REMOVE_ROUTE, MODEL_USAGE_ROUTE } from './types.js'

export interface ModelUsageOptions {
  /** Storage backend name from the Host config. */
  storageBackend: string
  /** How many favorites the model menu shows; read live on every request. */
  favoriteCount: () => number
}

/**
 * Owned usage counters plus their one owner-only read route.
 *
 * The counters exist only while the module is on: switching it off removes the
 * listener and the route and closes the store, so nothing keeps counting behind
 * the user's back. Counting starts at the first request this Host sees — history
 * is never backfilled, so an empty ranking means "nothing used here yet".
 */
export async function registerModelUsage(ctx: Context, options: ModelUsageOptions): Promise<(() => void) | undefined> {
  const backend = ctx.storage.backend.get(options.storageBackend)
  if (!backend.kv) return undefined
  const store = new ModelUsageStore(
    await backend.kv.open({
      name: 'dev_kit_model_usage',
      version: 1,
      tables: ['usage'],
      hasGlobal: false,
      layout: 'per-record',
    }),
  )
  await store.load()
  const stopTracking = trackModelUsage(ctx, store)
  const connection = admissionFor(ctx)
  const release = ctx.webServer.register({
    kind: 'exact',
    path: MODEL_USAGE_ROUTE,
    handler: modelUsageRoute(connection, store, options.favoriteCount),
  })
  const releaseRemove = ctx.webServer.register({
    kind: 'exact',
    path: MODEL_USAGE_REMOVE_ROUTE,
    handler: modelUsageRemoveRoute(connection, store, options.favoriteCount),
  })
  return () => {
    stopTracking()
    release()
    releaseRemove()
    void store.close()
  }
}
