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
 * The request's reasoning effort is remembered with the pair, so the model menu can
 * replay the effort this model last ran with. Only a real request updates it: an effort
 * picked in the menu but never sent is not yet "the one this model was used with". The
 * value is the effort in effect for the request: a loop-built request already carries the
 * model's catalog default when the Session chose no level, so that default is what gets
 * remembered. The effort is absent only for a model that offers no catalog default.
 *
 * @param ctx - Host context carrying the global waterfall.
 * @param store - the counters to increment.
 * @returns the listener's disposer.
 */
export function trackModelUsage(ctx: Context, store: ModelUsageStore): () => void {
  return ctx.on(
    'llm/stream',
    (options, next) => {
      if (options.purpose === undefined) {
        const effort = options.reasoningEffort
        store.record(options.provider, options.model, effort === undefined ? {} : { reasoningEffort: effort })
      }
      return next()
    },
    { global: true },
  )
}
