import type { AdditionalModelChoice } from '../settings.tsx'
import {
  ORGANIZATION_CATALOG_LIMITS,
  validOrganizationCatalog,
  type OrganizationCatalogErrorCode,
  type OrganizationCatalogResponse,
} from '../../session-organization/catalog-types.ts'
export { validOrganizationCatalog } from '../../session-organization/catalog-types.ts'
import { organizationUrl } from './controller.ts'

export interface OrganizationCatalogState {
  readonly status: 'idle' | 'loading' | 'ready' | 'unavailable' | 'failed'
  readonly choices: readonly AdditionalModelChoice[]
  readonly error?: OrganizationCatalogErrorCode | 'invalid-response'
}
export interface OrganizationCatalogController {
  getSnapshot(): OrganizationCatalogState
  subscribe(listener: () => void): () => void
  retain(): { dispose(): void }
  refresh(): Promise<void>
  dispose(): void
}
export interface OrganizationCatalogControllerOptions {
  readonly url: () => URL
  readonly fetch: typeof fetch
  readonly document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'> | undefined
  /** Compatibility with other owned controllers; deliberately ignored. Catalogs never poll. */
  readonly pollMs?: number
}
const EMPTY_CHOICES: readonly AdditionalModelChoice[] = Object.freeze([])
const EMPTY: OrganizationCatalogState = Object.freeze({ status: 'idle', choices: EMPTY_CHOICES })
const MAX_BODY_BYTES = ORGANIZATION_CATALOG_LIMITS.bodyBytes
function detach(value: OrganizationCatalogResponse): readonly AdditionalModelChoice[] {
  return Object.freeze(
    value.choices.map((choice) =>
      Object.freeze({ provider: choice.provider, model: choice.model, label: choice.label }),
    ),
  )
}
/** Build on Parent's deployment-base helper. No current-route assumption or fixed Host port. */
export function organizationCatalogUrl(baseURI: string, origin?: string): URL {
  const url = organizationUrl(baseURI, origin)
  url.pathname += '/models'
  return url
}
/** Raw byte cap and fatal UTF-8, including bodies without readable streams. */
export async function readOrganizationCatalogBody(response: Response, signal?: AbortSignal): Promise<unknown> {
  const declared = response.headers.get('content-length')
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) {
    await response.body?.cancel().catch(() => {})
    throw new Error('invalid-response')
  }
  const decoder = new TextDecoder('utf-8', { fatal: true }),
    reader = response.body?.getReader()
  if (!reader) {
    const buffer = await response.arrayBuffer()
    if (signal?.aborted || buffer.byteLength > MAX_BODY_BYTES) throw new Error('invalid-response')
    return JSON.parse(decoder.decode(buffer)) as unknown
  }
  let body = '',
    bytes = 0
  const abort = () => {
    void reader.cancel().catch(() => {})
  }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    for (;;) {
      if (signal?.aborted) throw new Error('cancelled')
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > MAX_BODY_BYTES) throw new Error('invalid-response')
      body += decoder.decode(chunk.value, { stream: true })
    }
    if (signal?.aborted) throw new Error('cancelled')
    return JSON.parse(body + decoder.decode()) as unknown
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    signal?.removeEventListener('abort', abort)
    reader.releaseLock()
  }
}
/** One cache owned by the module's root lifetime. Merely subscribing does not fetch or retain work. */
export function createOrganizationCatalogController(
  options: OrganizationCatalogControllerOptions,
): OrganizationCatalogController {
  let state = EMPTY,
    users = 0,
    generation = 0,
    disposed = false,
    listening = false
  let request: AbortController | undefined, restore: OrganizationCatalogState | undefined
  const listeners = new Set<() => void>()
  const visible = () => !options.document || options.document.visibilityState === 'visible'
  const active = () => !disposed && users > 0 && visible()
  const publish = (next: OrganizationCatalogState) => {
    state = Object.freeze(next)
    // Snapshot recipients: callbacks may unsubscribe or subscribe during this publication.
    for (const listener of Array.from(listeners)) listener()
  }
  const stop = () => {
    generation++
    request?.abort()
    request = undefined
    if (state.status === 'loading') publish(restore ?? EMPTY)
    restore = undefined
  }
  const refresh = async () => {
    if (!active()) return
    stop()
    const captured = ++generation,
      controller = new AbortController()
    request = controller
    restore = state
    publish({ status: 'loading', choices: state.choices })
    const current = () => active() && generation === captured && !controller.signal.aborted
    try {
      const response = await options.fetch(options.url(), {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      })
      if (!current()) {
        await response.body?.cancel().catch(() => {})
        return
      }
      // Admission failures are read-only and do not parse or expose a possibly private error body.
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => {})
        if (current()) publish({ status: 'unavailable', choices: state.choices, error: 'unavailable' })
        return
      }
      const body = await readOrganizationCatalogBody(response, controller.signal)
      if (!current()) return
      if (!validOrganizationCatalog(body) || (response.ok ? !body.available : body.available)) {
        publish({ status: 'failed', choices: state.choices, error: 'invalid-response' })
        return
      }
      if (!body.available) {
        publish({ status: 'unavailable', choices: state.choices, error: body.error ?? 'unavailable' })
        return
      }
      publish({ status: 'ready', choices: detach(body), ...(body.error === undefined ? {} : { error: body.error }) })
    } catch {
      if (current()) publish({ status: 'failed', choices: state.choices, error: 'invalid-response' })
    } finally {
      if (generation === captured) {
        request = undefined
        restore = undefined
      }
    }
  }
  const visibility = () => {
    if (!visible()) stop()
    else if (users > 0 && state.status === 'idle') void refresh()
  }
  const removeVisibility = () => {
    if (listening) options.document?.removeEventListener('visibilitychange', visibility)
    listening = false
  }
  return {
    getSnapshot: () => state,
    subscribe: (listener) => {
      if (disposed) return () => undefined
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    retain: () => {
      if (disposed) return { dispose: () => undefined }
      users++
      if (!listening && options.document) {
        options.document.addEventListener('visibilitychange', visibility)
        listening = true
      }
      if (active() && state.status === 'idle' && !request) void refresh()
      let released = false
      return {
        dispose: () => {
          if (released || disposed) return
          released = true
          if (--users === 0) {
            stop()
            removeVisibility()
          }
        },
      }
    },
    refresh,
    dispose: () => {
      if (disposed) return
      disposed = true
      users = 0
      stop()
      removeVisibility()
      listeners.clear()
    },
  }
}
