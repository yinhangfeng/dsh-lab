import { organizationUrl } from './controller.ts'
import { readOrganizationCatalogBody } from './catalog-controller.ts'
import {
  ORGANIZATION_PRESETS_LIMITS,
  validOrganizationPresets,
  type OrganizationPresetEntry,
} from '../../session-organization/presets-types.ts'

export interface OrganizationPresetsState {
  readonly status: 'idle' | 'loading' | 'ready' | 'unavailable' | 'failed'
  readonly presets: readonly OrganizationPresetEntry[]
  readonly available: boolean
  readonly error?: 'unavailable' | 'invalid-request' | 'invalid-response'
}
export interface OrganizationPresetsController {
  getSnapshot(): OrganizationPresetsState
  subscribe(listener: () => void): () => void
  retain(): { dispose(): void }
  refresh(): Promise<void>
  dispose(): void
}
export interface OrganizationPresetsControllerOptions {
  readonly url: () => URL
  readonly fetch: typeof fetch
}
const EMPTY: OrganizationPresetsState = Object.freeze({
  status: 'idle',
  presets: Object.freeze([]),
  available: false,
})

/** Deployment-base route for the read-only preset roster; no current-route or port assumption. */
export function organizationPresetsUrl(baseURI: string, origin?: string): URL {
  const url = organizationUrl(baseURI, origin)
  url.pathname += '/presets'
  return url
}

/**
 * One cache owned by the module's root lifetime.
 *
 * The roster only feeds a dialog, so it is fetched while at least one dialog retains it
 * and dropped otherwise: no polling, no background refresh, and a late answer never
 * publishes into a released view.
 */
export function createOrganizationPresetsController(
  options: OrganizationPresetsControllerOptions,
): OrganizationPresetsController {
  let state = EMPTY,
    users = 0,
    generation = 0,
    disposed = false
  let request: AbortController | undefined
  const listeners = new Set<() => void>()
  const publish = (next: OrganizationPresetsState) => {
    state = Object.freeze(next)
    for (const listener of Array.from(listeners)) listener()
  }
  const stop = () => {
    generation++
    request?.abort()
    request = undefined
  }
  const refresh = async () => {
    if (disposed || users === 0) return
    stop()
    const captured = ++generation,
      controller = new AbortController()
    request = controller
    publish({ ...state, status: 'loading' })
    const current = () => !disposed && users > 0 && generation === captured && !controller.signal.aborted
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
      if (response.status === 403 || response.status === 404 || response.status === 405) {
        await response.body?.cancel().catch(() => {})
        publish({ status: 'unavailable', presets: Object.freeze([]), available: false })
        return
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        publish({ status: 'failed', presets: state.presets, available: false, error: 'unavailable' })
        return
      }
      const body = await readOrganizationCatalogBody(response, controller.signal)
      if (!current()) return
      if (!validOrganizationPresets(body)) {
        publish({ status: 'failed', presets: state.presets, available: false, error: 'invalid-response' })
        return
      }
      const presets = Object.freeze(
        body.presets.slice(0, ORGANIZATION_PRESETS_LIMITS.presets).map((preset) => Object.freeze({ ...preset })),
      )
      publish(
        body.available
          ? { status: 'ready', presets, available: true }
          : { status: 'unavailable', presets: Object.freeze([]), available: false },
      )
    } catch {
      if (current()) publish({ status: 'failed', presets: state.presets, available: false, error: 'unavailable' })
    }
  }
  return {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    retain: () => {
      users++
      if (state.status === 'idle' || state.status === 'failed') void refresh()
      let released = false
      return {
        dispose: () => {
          if (released) return
          released = true
          users--
          if (users === 0) stop()
        },
      }
    },
    refresh,
    dispose: () => {
      if (disposed) return
      disposed = true
      users = 0
      stop()
      listeners.clear()
    },
  }
}
