import type { Context, Fiber } from '@deepseek-ai/cordis'
import { admissionFor } from '../admission.js'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { ORGANIZATION_CATALOG_ROUTE, sessionOrganizationCatalogRoute } from './catalog-route.js'

export interface OrganizationCatalogModuleHandle {
  /** Synchronously fence HTTP and readiness epochs. Does not touch model calls, data or other routes. */
  withdraw(): void
  /** Stop the dependency wait and drain actual HTTP handlers, not unsignalled adapter metadata promises. */
  dispose(): Promise<void>
}
interface Epoch {
  dispose(): Promise<void>
}
/**
 * Parent calls this ONLY during the overall organization Data.on lifetime and disposes it before data close.
 * The public injection child owns readiness: every activation captures ONE traceable service face, and
 * dependency loss/HMR disposes that epoch before another callback can publish its own handler.
 * Accessor proxy identity is never inspected/unwrapped, and metadata remains advisory, not dispatch-bound.
 */
export function registerOrganizationCatalog(ctx: Context): OrganizationCatalogModuleHandle {
  let closed = false,
    cleanupFailed = false
  let waiting: Fiber | undefined, waitingStop: Promise<void> | undefined, disposal: Promise<void> | undefined
  const epochs = new Set<Epoch>(),
    drains = new Set<Promise<void>>()
  const remember = (work: Promise<void>): Promise<void> => {
    drains.add(work)
    // Retain safe cleanup failure even if the settled drain is no longer in the active set.
    void work.then(
      () => drains.delete(work),
      () => {
        cleanupFailed = true
        drains.delete(work)
      },
    )
    return work
  }
  const withdraw = (): void => {
    if (closed) return
    closed = true
    for (const epoch of Array.from(epochs)) epoch.dispose()
    waitingStop = waiting?.dispose() ?? Promise.resolve()
    void waitingStop.catch(() => {
      cleanupFailed = true
    })
  }
  const handle: OrganizationCatalogModuleHandle = {
    withdraw,
    dispose: () => {
      if (!disposal) {
        withdraw()
        disposal = Promise.allSettled([waitingStop, ...drains]).then((results) => {
          if (cleanupFailed || results.some((result) => result.status === 'rejected'))
            throw new Error('organization-catalog-cleanup')
        })
      }
      return disposal
    },
  }
  // Install the outer owner before the injection child; either owner disposal retires all work.
  ctx.effect(() => () => handle.dispose(), 'dev-kit: organization catalog module')
  waiting = ctx.inject(['llm', 'connection', 'webServer'], (scope) => {
    if (closed) return
    // A service read produces a traceable proxy; keep this one face within this readiness epoch.
    const llm = scope.llm,
      connection = admissionFor(scope),
      webServer = scope.webServer
    let current = true,
      release: (() => void) | undefined,
      teardown: Promise<void> | undefined
    const route = sessionOrganizationCatalogRoute(connection, { llm: () => llm, isCurrent: () => current && !closed })
    const epoch: Epoch = {
      dispose: () => {
        if (!teardown) {
          current = false
          epochs.delete(epoch)
          let releaseFailed = false
          try {
            release?.()
          } catch {
            releaseFailed = true
          }
          release = undefined
          // Fence/abort even when unregister throws. Never expose a raw provider or release error.
          teardown = remember(
            route.dispose().then(() => {
              if (releaseFailed) throw new Error('organization-catalog-cleanup')
            }),
          )
        }
        return teardown
      },
    }
    epochs.add(epoch)
    scope.effect(() => () => epoch.dispose(), 'dev-kit: organization catalog readiness epoch')
    try {
      release = webServer.register({ kind: 'exact', path: ORGANIZATION_CATALOG_ROUTE, handler: route })
    } catch {
      epoch.dispose()
      throw new Error('organization-catalog-unavailable')
    }
  })
  return Object.freeze(handle)
}
