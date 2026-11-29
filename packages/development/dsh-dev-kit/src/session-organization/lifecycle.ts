import type { Context, Fiber } from '@deepseek-ai/cordis'

export interface AsyncOrganizationHandle {
  readonly dispose: () => Promise<void>
}
export interface OrganizationLifecycle<H extends AsyncOrganizationHandle> {
  readonly sync: () => Promise<void>
  readonly current: () => H | undefined
  readonly dispose: () => Promise<void>
}

/** Serial open/close ownership; off withdraws published routes immediately. */
export function createOrganizationLifecycle<H extends AsyncOrganizationHandle>(options: {
  readonly enabled: () => boolean
  readonly open: () => Promise<H>
  readonly report: () => void
}): OrganizationLifecycle<H> {
  let generation = 0
  let active: H | undefined
  let queue = Promise.resolve()
  let closing = Promise.resolve()
  let disposed = false
  let unsafeClose = false
  let disposal: Promise<void> | undefined
  const report = (): void => {
    try {
      options.report()
    } catch {
      /* Diagnostics cannot change lifecycle ownership. */
    }
  }
  const close = (handle: H): Promise<void> => {
    // Calling dispose, rather than delaying it behind IO, withdraws the route now.
    let operation: Promise<void>
    try {
      operation = Promise.resolve(handle.dispose())
    } catch {
      operation = Promise.reject(new Error('organization-close'))
    }
    return operation.catch(() => {
      unsafeClose = true
      report()
    })
  }
  const withdraw = (): void => {
    if (!active) return
    const previous = active
    active = undefined
    const stopped = close(previous)
    closing = Promise.all([closing, stopped]).then(() => undefined)
  }
  return {
    current: () => active,
    sync: () => {
      if (disposed) return queue
      const wanted = options.enabled()
      const revision = ++generation
      if (!wanted) withdraw()
      const operation = queue.then(async () => {
        await closing
        if (disposed || unsafeClose || !wanted || revision !== generation || !options.enabled() || active) return
        const next = await options.open()
        if (disposed || revision !== generation || !options.enabled()) await close(next)
        else active = next
      })
      queue = operation.catch(report)
      return queue
    },
    dispose: () => {
      if (disposal) return disposal
      disposed = true
      generation++
      withdraw()
      disposal = queue.then(() => closing)
      return disposal
    },
  }
}

/**
 * Keep the registry optional for the enclosing plugin, but required for this
 * feature's child fiber. Public ctx.inject replays that fiber when the service
 * arrives/changes and awaits its effect cleanup before a replacement activation.
 * One data lifecycle spans all readiness epochs, so old unit drains always precede
 * reopening; off cancels even a still-pending service wait without polling.
 */
export function createOrganizationReadiness<H extends AsyncOrganizationHandle>(
  ctx: Context,
  options: {
    readonly enabled: () => boolean
    readonly open: (ready: Context) => Promise<H>
    readonly report: () => void
  },
): OrganizationLifecycle<H> {
  let ready: { scope: Context; token: object } | undefined
  let waiting: Fiber | undefined
  let generation = 0
  let stopped = Promise.resolve()
  let disposed = false
  let disposal: Promise<void> | undefined
  const report = (): void => {
    try {
      options.report()
    } catch {
      /* Diagnostics do not own the readiness wait. */
    }
  }
  const data = createOrganizationLifecycle({
    enabled: () => options.enabled() && ready !== undefined,
    open: () => {
      if (!ready) throw new Error('organization-not-ready')
      return options.open(ready.scope)
    },
    report,
  })
  const cancelWait = (): Promise<void> => {
    const previous = waiting
    waiting = undefined
    const pending = previous?.dispose() ?? Promise.resolve()
    stopped = Promise.all([stopped, pending])
      .then(() => undefined)
      .catch(report)
    return stopped
  }
  return {
    current: data.current,
    sync: () => {
      if (disposed) return disposal ?? Promise.resolve()
      if (!options.enabled()) {
        generation++
        ready = undefined
        const drained = data.sync() // Withdraw published routes before any await.
        return Promise.all([drained, cancelWait()]).then(() => undefined)
      }
      if (waiting) {
        // A genuine failed store mount stays retryable on the next user update;
        // an absent service remains a bounded Cordis wait, not a failed mount.
        return waiting
          .await()
          .then(() => data.sync())
          .catch(report)
      }
      const revision = ++generation
      const previousStop = stopped
      waiting = ctx.inject(['workspaceRegistry'], async (scope) => {
        if (disposed || revision !== generation || !options.enabled()) return
        // A fiber reuses its Context across reloads: only an activation token can
        // distinguish old cleanup from a replacement using that same Context.
        const token = {}
        ready = { scope, token }
        scope.effect(
          () => () => {
            if (ready?.token !== token) return
            ready = undefined
            return data.sync()
          },
          'dev-kit: organization registry readiness',
        )
        await previousStop
        if (disposed || revision !== generation || !options.enabled() || ready?.token !== token) return
        await data.sync()
      })
      // A pending inject fiber settles without a service; do not block DevKit's
      // other modules. A ready fiber joins its actual startup work.
      return waiting
        .await()
        .then(() => undefined)
        .catch(report)
    },
    dispose: () => {
      if (disposal) return disposal
      disposed = true
      generation++
      ready = undefined
      const drained = data.dispose()
      disposal = Promise.all([drained, cancelWait()]).then(() => undefined)
      return disposal
    },
  }
}
