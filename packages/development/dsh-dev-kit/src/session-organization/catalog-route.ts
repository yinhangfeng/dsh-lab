import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'

import {
  ORGANIZATION_CATALOG_ROUTE,
  ORGANIZATION_CATALOG_LIMITS,
  validOrganizationCatalogText as text,
  type OrganizationCatalogErrorCode,
  type OrganizationModelChoice,
  type OrganizationCatalogResponse,
} from './catalog-types.js'
export {
  ORGANIZATION_CATALOG_ROUTE,
  ORGANIZATION_CATALOG_LIMITS,
  type OrganizationCatalogErrorCode,
  type OrganizationModelChoice,
  type OrganizationCatalogResponse,
} from './catalog-types.js'
export interface OrganizationCatalogDependencies {
  /** Public metadata only, captured once per request. SDK accessor proxy identity is NOT a readiness token. */
  readonly llm: () => Pick<LlmRuntime, 'listProviders' | 'listModels'> | undefined
  /** Explicit readiness epoch guard; the integration owner also withdraws/disposes on service loss or HMR. */
  readonly isCurrent?: () => boolean
}
export interface OrganizationCatalogRoute {
  (request: IncomingMessage, response: ServerResponse): Promise<void>
  /** Fence results and drain HTTP handlers, not the unsignalled public listModels promises. */
  dispose(): Promise<void>
}
class CatalogFailure extends Error {
  constructor(
    readonly code: OrganizationCatalogErrorCode,
    readonly status = 503,
  ) {
    super(code)
  }
}
function json(response: ServerResponse, status: number, value: OrganizationCatalogResponse): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}
interface Provider {
  readonly id: string
  readonly name: string
}
function providersOf(llm: NonNullable<ReturnType<OrganizationCatalogDependencies['llm']>>) {
  const listed = llm.listProviders()
  if (!Array.isArray(listed)) throw new CatalogFailure('unavailable')
  const providers: Provider[] = [],
    seen = new Set<string>()
  let partial = listed.length > ORGANIZATION_CATALOG_LIMITS.providers
  // Snapshot only detached public fields; cap validation work even for a replaced port.
  for (let index = 0; index < Math.min(listed.length, ORGANIZATION_CATALOG_LIMITS.providers); index++) {
    const item = listed[index]
    if (
      !item ||
      !text(item.id, ORGANIZATION_CATALOG_LIMITS.identity) ||
      !text(item.name, ORGANIZATION_CATALOG_LIMITS.identity) ||
      seen.has(item.id)
    ) {
      partial = true
      continue
    }
    seen.add(item.id)
    providers.push(Object.freeze({ id: item.id, name: item.name }))
  }
  return { providers, partial, count: listed.length }
}
/** Connection owns Host/origin/auth; admission and owner checks precede all directory work. */
export function sessionOrganizationCatalogRoute(
  connection: Pick<HostConnectionHandle, 'admit'>,
  dependencies: OrganizationCatalogDependencies,
): OrganizationCatalogRoute {
  let closed = false,
    disposal: Promise<void> | undefined
  const controllers = new Set<AbortController>(),
    handlers = new Set<Promise<void>>()
  const serve = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    let admission: ReturnType<typeof connection.admit>
    try {
      admission = connection.admit(request)
    } catch {
      json(response, 503, { choices: [], available: false, error: 'unavailable' })
      return
    }
    if ('rejection' in admission) {
      response.writeHead(admission.rejection)
      response.end()
      return
    }
    if (admission.peer.principal.kind !== 'owner') {
      response.writeHead(403)
      response.end()
      return
    }
    const controller = new AbortController()
    const abort = () => controller.abort(new CatalogFailure('cancelled', 408))
    const drop = () => {
      if (!response.writableEnded) abort()
    }
    controllers.add(controller)
    request.once('aborted', abort)
    response.once('close', drop)
    const deadline = performance.now() + ORGANIZATION_CATALOG_LIMITS.timeoutMs
    const timer = setTimeout(
      () => controller.abort(new CatalogFailure('timeout')),
      ORGANIZATION_CATALOG_LIMITS.timeoutMs,
    )
    const current = () => {
      if (controller.signal.aborted) throw controller.signal.reason
      if (closed || dependencies.isCurrent?.() === false) throw new CatalogFailure('unavailable')
      if (performance.now() >= deadline) throw new CatalogFailure('timeout')
      if (request.aborted || response.destroyed || response.writableEnded) throw new CatalogFailure('cancelled', 408)
    }
    // listModels has no AbortSignal ABI. A race fences late settlements without pretending to interrupt adapter work.
    const bounded = async <T>(operation: Promise<T>): Promise<T> => {
      current()
      let cancel!: () => void
      const cancelled = new Promise<never>((_resolve, reject) => {
        cancel = () => reject(controller.signal.reason)
        controller.signal.addEventListener('abort', cancel, { once: true })
      })
      try {
        const result = await Promise.race([operation, cancelled])
        current()
        return result
      } finally {
        controller.signal.removeEventListener('abort', cancel)
      }
    }
    try {
      current()
      const url = new URL(request.url ?? '', 'http://route.invalid')
      if (url.pathname !== ORGANIZATION_CATALOG_ROUTE) throw new CatalogFailure('not-found', 404)
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET' })
        response.end()
        return
      }
      if (
        url.search ||
        request.headers['transfer-encoding'] !== undefined ||
        (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0') ||
        request.readableLength > 0
      )
        throw new CatalogFailure('invalid-request', 400)
      const llm = dependencies.llm()
      if (!llm) throw new CatalogFailure('unavailable')
      const captured = providersOf(llm),
        choices: OrganizationModelChoice[] = [],
        seen = new Set<string>()
      let partial = captured.partial
      // Fixed two-provider batches; no Session-event subscriptions, live-call budget or background metadata requests.
      for (
        let index = 0;
        index < captured.providers.length && choices.length < ORGANIZATION_CATALOG_LIMITS.choices;
        index += 2
      ) {
        current()
        const batch = captured.providers.slice(index, index + 2)
        const results = await bounded(
          Promise.all(
            batch.map(async (provider) => {
              try {
                return await llm.listModels(provider.id)
              } catch {
                return undefined
              }
            }),
          ),
        )
        for (let slot = 0; slot < batch.length; slot++) {
          const provider = batch[slot]!,
            models = results[slot]
          if (!Array.isArray(models)) {
            partial = true
            continue
          }
          if (models.length > ORGANIZATION_CATALOG_LIMITS.choices) partial = true
          for (let row = 0; row < Math.min(models.length, ORGANIZATION_CATALOG_LIMITS.choices); row++) {
            const model = models[row]
            if (
              !model ||
              model.provider !== provider.id ||
              !text(model.id, ORGANIZATION_CATALOG_LIMITS.identity) ||
              !text(model.name, ORGANIZATION_CATALOG_LIMITS.identity)
            ) {
              partial = true
              continue
            }
            const label = `${provider.name} / ${model.name}`,
              key = JSON.stringify([provider.id, model.id])
            if (!text(label, ORGANIZATION_CATALOG_LIMITS.label)) {
              partial = true
              continue
            }
            if (seen.has(key)) continue
            if (choices.length === ORGANIZATION_CATALOG_LIMITS.choices) {
              partial = true
              break
            }
            seen.add(key)
            choices.push(Object.freeze({ provider: provider.id, model: model.id, label }))
          }
        }
        if (choices.length === ORGANIZATION_CATALOG_LIMITS.choices && index + 2 < captured.providers.length)
          partial = true
      }
      current()
      // Cordis creates fresh traceable proxies on service reads. Only the explicit owner epoch is a lifetime fence.
      const latest = providersOf(llm)
      if (
        latest.count !== captured.count ||
        latest.partial !== captured.partial ||
        JSON.stringify(latest.providers) !== JSON.stringify(captured.providers)
      )
        throw new CatalogFailure('unavailable')
      // Public metadata cannot bind an adapter generation or dispatch; same-name replacement is intentionally advisory.
      current()
      json(response, 200, {
        choices: Object.freeze(choices),
        available: true,
        ...(partial ? { error: 'partial' as const } : {}),
      })
    } catch (error) {
      if (
        request.aborted ||
        response.destroyed ||
        response.writableEnded ||
        controller.signal.reason?.code === 'cancelled'
      )
        return
      const safe = error instanceof CatalogFailure ? error : new CatalogFailure('unavailable')
      json(response, safe.status, { choices: [], available: false, error: safe.code })
    } finally {
      clearTimeout(timer)
      controllers.delete(controller)
      request.removeListener('aborted', abort)
      response.removeListener('close', drop)
    }
  }
  const route: OrganizationCatalogRoute = Object.assign(
    (request: IncomingMessage, response: ServerResponse) => {
      const work = serve(request, response)
      handlers.add(work)
      void work.then(
        () => handlers.delete(work),
        () => handlers.delete(work),
      )
      return work
    },
    {
      dispose: () => {
        if (!disposal) {
          closed = true
          for (const controller of controllers) controller.abort(new CatalogFailure('unavailable'))
          disposal = Promise.allSettled(handlers).then(() => undefined)
        }
        return disposal
      },
    },
  )
  return route
}
