import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-llm'
import type { ModelUsageStore } from './store.js'

/**
 * Count the model calls the Agent loop itself makes.
 *
 * `llm/stream` is a global waterfall around each streaming call, so the listener
 * must forward `next()` untouched and must stay flat: one map increment and one
 * debounced mark, never an await. Counting the request (not the menu click) means
 * a resumed Session or a subagent also reflects what is actually being used.
 *
 * Only purpose-less requests count. A request that declares a purpose — session
 * title generation, compaction, auto review — rides along on the Session's model
 * instead of being a choice of it, and counting those would add one phantom use to
 * every new Session and let a compaction-heavy Session skew the ranking.
 *
 * @param ctx - Host context carrying the global waterfall.
 * @param store - the counters to increment.
 * @returns the listener's disposer.
 */
export function trackModelUsage(ctx: Context, store: ModelUsageStore): () => void {
  return ctx.on(
    'llm/stream',
    (options, next) => {
      if (options.purpose === undefined) store.record(options.provider, options.model)
      return next()
    },
    { global: true },
  )
}
