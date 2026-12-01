import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import {
  ORGANIZATION_PRESETS_ROUTE,
  ORGANIZATION_PRESETS_LIMITS,
  type OrganizationPresetsResponse,
} from '../../src/session-organization/presets-types.js'
import {
  projectPresetRoster,
  sessionOrganizationPresetsRoute,
  type OrganizationPresetsDependencies,
} from '../../src/session-organization/presets-route.js'

function exchange(
  options: {
    method?: string
    url?: string
    headers?: Record<string, string>
    rejection?: 401 | 403
    principal?: string
  } = {},
) {
  const request = Readable.from([])
  Object.assign(request, {
    method: options.method ?? 'GET',
    url: options.url ?? ORGANIZATION_PRESETS_ROUTE,
    headers: options.headers ?? {},
    aborted: false,
  })
  const response = Object.assign(new EventEmitter(), {
    status: 0,
    headers: {} as Record<string, string>,
    payload: undefined as OrganizationPresetsResponse | undefined,
    writableEnded: false,
    destroyed: false,
    setHeader(name: string, value: string) {
      this.headers[name] = value
    },
    writeHead(status: number, headers?: Record<string, string>) {
      this.status = status
      Object.assign(this.headers, headers)
    },
    end(value?: string) {
      this.writableEnded = true
      this.payload = value ? (JSON.parse(value) as OrganizationPresetsResponse) : undefined
    },
  })
  const connection = {
    admit: vi.fn(() =>
      options.rejection
        ? { rejection: options.rejection }
        : { peer: { principal: { kind: options.principal ?? 'owner' } } },
    ),
  }
  return { request, response, connection }
}
async function call(deps: OrganizationPresetsDependencies, options: Parameters<typeof exchange>[0] = {}) {
  const e = exchange(options),
    route = sessionOrganizationPresetsRoute(e.connection as never, deps)
  await route(e.request as never, e.response as never)
  await route.dispose()
  return e
}
const registry = (presets: unknown) => ({ remoteExportList: vi.fn(async () => ({ presets })) })

describe('owner-only preset roster', () => {
  it('projects detached public fields and answers an empty roster as available', async () => {
    const deps = {
      registry: vi.fn(() =>
        registry([
          { id: 'standard', isDefault: true, name: 'Standard', description: '基础', env: ['SECRET'] },
          { id: 'ptc', isDefault: false, broken: 'runtime missing' },
          { id: 'standard', isDefault: false },
          { id: 'bad id', isDefault: false },
        ]),
      ),
    } satisfies OrganizationPresetsDependencies
    const e = await call(deps)
    expect(e.response.status).toBe(200)
    expect(e.response.payload).toEqual({
      available: true,
      presets: [
        { id: 'standard', isDefault: true, name: 'Standard', description: '基础' },
        { id: 'ptc', isDefault: false, broken: 'runtime missing' },
      ],
    })
    expect(e.response.headers).toEqual({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Type': 'application/json; charset=utf-8',
    })
  })

  it('answers available:false when the Host exposes no registry and 503 when the read fails', async () => {
    const absent = await call({ registry: () => undefined })
    expect(absent.response.status).toBe(200)
    expect(absent.response.payload).toEqual({ available: false, presets: [] })
    const failing = await call({
      registry: () => ({
        remoteExportList: vi.fn(async () => {
          throw new Error('boom')
        }),
      }),
    })
    expect(failing.response.status).toBe(503)
    expect(failing.response.payload).toEqual({ available: false, presets: [], error: 'unavailable' })
  })

  it('refuses unadmitted peers, non-GET methods, queries and bodies without reading the registry', async () => {
    const deps = { registry: vi.fn(() => registry([])) }
    expect((await call(deps, { rejection: 401 })).response.status).toBe(401)
    expect((await call(deps, { method: 'POST' })).response.status).toBe(405)
    expect((await call(deps, { url: `${ORGANIZATION_PRESETS_ROUTE}?x=1` })).response.status).toBe(400)
    expect((await call(deps, { headers: { 'content-length': '4' } })).response.status).toBe(400)
    expect((await call(deps, { url: '/dev-kit/api/other' })).response.status).toBe(404)
    // Every refusal above happens before the roster is touched.
    expect(deps.registry).not.toHaveBeenCalled()
    // Principal kind is not DevKit's decision: an admitted caller is served.
    expect((await call(deps, { principal: 'guest' })).response.status).not.toBe(403)
    expect(deps.registry).toHaveBeenCalledOnce()
  })

  it('bounds the roster and drops rows without a usable identity', () => {
    const many = Array.from({ length: ORGANIZATION_PRESETS_LIMITS.presets + 5 }, (_, index) => ({
      id: `p${index}`,
      isDefault: index === 0,
    }))
    expect(projectPresetRoster({ presets: many })).toHaveLength(ORGANIZATION_PRESETS_LIMITS.presets)
    expect(projectPresetRoster(null)).toEqual([])
    expect(projectPresetRoster({ presets: 'nope' })).toEqual([])
    expect(projectPresetRoster({ presets: [{ id: 'p', isDefault: 'yes' }] })).toEqual([])
  })
})
