import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import {
  ORGANIZATION_PRESETS_ROUTE,
  ORGANIZATION_PRESETS_LIMITS,
  type OrganizationPresetEntry,
  type OrganizationPresetsResponse,
} from './presets-types.js'
import { validAgentPresetId } from './types.js'

/** Structural face of the public registry; this package never imports the registry itself. */
export interface PresetRegistryFace {
  remoteExportList?: () => Promise<unknown>
}
export interface OrganizationPresetsDependencies {
  /** Resolved per request so a late or replaced service is observed, never captured at load. */
  readonly registry: () => PresetRegistryFace | undefined
  readonly isCurrent?: () => boolean
}
export interface OrganizationPresetsRoute {
  (request: IncomingMessage, response: ServerResponse): Promise<void>
  dispose(): Promise<void>
}
function json(response: ServerResponse, status: number, value: OrganizationPresetsResponse): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}
function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || value.includes('\0')) return undefined
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)) return undefined
  return value
}
/** Project the roster onto the fields this package uses; unusable rows are dropped, not repaired. */
export function projectPresetRoster(value: unknown): readonly OrganizationPresetEntry[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []
  const presets = (value as { readonly presets?: unknown }).presets
  if (!Array.isArray(presets)) return []
  const rows: OrganizationPresetEntry[] = [],
    seen = new Set<string>()
  for (const preset of presets.slice(0, ORGANIZATION_PRESETS_LIMITS.presets)) {
    if (!preset || typeof preset !== 'object' || Array.isArray(preset)) continue
    const item = preset as Record<string, unknown>
    // Only ids the configuration layer can store are offered: a row whose id would be
    // refused on save must not appear in the picker.
    const id = validAgentPresetId(item.id) ? item.id : undefined
    if (id === undefined || seen.has(id) || typeof item.isDefault !== 'boolean') continue
    seen.add(id)
    const name = text(item.name, ORGANIZATION_PRESETS_LIMITS.name)
    const description = text(item.description, ORGANIZATION_PRESETS_LIMITS.description)
    const broken = text(item.broken, ORGANIZATION_PRESETS_LIMITS.description)
    rows.push(
      Object.freeze({
        id,
        isDefault: item.isDefault,
        ...(name === undefined ? {} : { name }),
        ...(description === undefined ? {} : { description }),
        ...(broken === undefined ? {} : { broken }),
      }),
    )
  }
  return Object.freeze(rows)
}
/**
 * Read-only preset roster for the category and Workspace configuration dialogs.
 *
 * A Host without a preset registry answers `available: false` instead of failing: the
 * dialogs then offer no preset choice while the rest of the feature keeps working.
 */
export function sessionOrganizationPresetsRoute(
  connection: Pick<HostConnectionHandle, 'admit'>,
  dependencies: OrganizationPresetsDependencies,
): OrganizationPresetsRoute {
  let closed = false
  const serve = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    let admission: ReturnType<typeof connection.admit>
    try {
      admission = connection.admit(request)
    } catch {
      json(response, 503, { available: false, presets: [], error: 'unavailable' })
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
    if (closed || dependencies.isCurrent?.() === false) {
      json(response, 503, { available: false, presets: [], error: 'unavailable' })
      return
    }
    const url = new URL(request.url ?? '', 'http://route.invalid')
    if (url.pathname !== ORGANIZATION_PRESETS_ROUTE) {
      response.writeHead(404)
      response.end()
      return
    }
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
    ) {
      json(response, 400, { available: false, presets: [], error: 'invalid-request' })
      return
    }
    const registry = dependencies.registry()
    if (typeof registry?.remoteExportList !== 'function') {
      json(response, 200, { available: false, presets: [] })
      return
    }
    let roster: unknown
    try {
      roster = await registry.remoteExportList()
    } catch {
      json(response, 503, { available: false, presets: [], error: 'unavailable' })
      return
    }
    if (closed || dependencies.isCurrent?.() === false) {
      json(response, 503, { available: false, presets: [], error: 'unavailable' })
      return
    }
    const presets = projectPresetRoster(roster)
    if (presets.length === 0 && (roster === undefined || roster === null)) {
      json(response, 200, { available: false, presets: [] })
      return
    }
    json(response, 200, { available: true, presets })
  }
  const route = (request: IncomingMessage, response: ServerResponse): Promise<void> => serve(request, response)
  return Object.assign(route, {
    dispose: async (): Promise<void> => {
      closed = true
    },
  })
}
