import { describe, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  MAINTENANCE_RESTART_ROUTE,
  MAINTENANCE_ROUTE,
  maintenanceRestartRoute,
  maintenanceRoute,
} from '../../src/maintenance/routes.js'
import type { MaintenanceStatus } from '../../src/maintenance/service.js'

const status: MaintenanceStatus = {
  schemaVersion: 1,
  enabled: true,
  dryRun: true,
  method: 'auto',
  configError: null,
  timing: 'daily 02:00 Asia/Shanghai',
  windowMinutes: 120,
  window: { open: true, occurrenceId: '2026-11-21T18:00:00.000Z', closesInMs: 120 * 60_000 },
  topology: 'systemd user unit dsh.service',
  wouldRestartVia: 'systemd restart dsh.service (user)',
  idle: { idle: true, reasons: [] },
  state: { idleSince: '2026-11-21T02:55:00.000Z', lastRestartAt: null, pendingPlanId: null },
  lastCheckAt: '2026-11-21T03:00:00.000Z',
  nextCheckAt: '2026-11-21T03:05:00.000Z',
  lastDecision: { action: 'restart', reason: 'idle-window' },
  lastRestart: null,
}

async function request(method = 'GET', principal = 'owner', rejection?: 401 | 403) {
  const response = { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() }
  const admission = rejection === undefined ? { peer: { principal: { kind: principal } } } : { rejection }
  maintenanceRoute({ admit: () => admission } as never, async () => status)(
    { url: MAINTENANCE_ROUTE, method, headers: {} } as IncomingMessage,
    response as unknown as ServerResponse,
  )
  return response
}

describe('maintenance status route', () => {
  it('serves the owner only', async () => {
    const owner = await request()
    expect(owner.writeHead.mock.calls[0]?.[0]).toBe(200)
    expect(owner.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store')
    expect(JSON.parse(owner.end.mock.calls[0]?.[0] as string)).toEqual(status)

    for (const rejection of [401, 403] as const) {
      const refused = await request('GET', 'owner', rejection)
      expect(refused.writeHead).toHaveBeenCalledWith(rejection)
      expect(refused.end).toHaveBeenCalledWith()
    }
    const peer = await request('GET', 'viewer')
    expect(peer.writeHead).toHaveBeenCalledWith(403)
  })

  it('allows GET and HEAD but never mutation', async () => {
    const head = await request('HEAD')
    expect(head.writeHead.mock.calls[0]?.[0]).toBe(200)
    expect(head.end).toHaveBeenCalledWith(undefined)

    const post = await request('POST')
    expect(post.writeHead).toHaveBeenCalledWith(405, { Allow: 'GET, HEAD' })
    expect(post.end).toHaveBeenCalledWith()
  })
})

describe('manual restart route', () => {
  async function post(
    options: {
      method?: string
      body?: string
      principal?: string
      rejection?: 401 | 403
      result?: Awaited<ReturnType<Parameters<typeof maintenanceRestartRoute>[1]>>
    } = {},
  ) {
    const response = { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() }
    const admission =
      options.rejection === undefined
        ? { peer: { principal: { kind: options.principal ?? 'owner' } } }
        : { rejection: options.rejection }
    const requestRestart = vi.fn(
      async () => options.result ?? { ok: true as const, planId: 'p1', action: 'systemd restart dsh.service (user)' },
    )
    const listeners: Record<string, (value?: unknown) => void> = {}
    const request = {
      method: options.method ?? 'POST',
      headers: {},
      on(event: string, listener: (value?: unknown) => void) {
        listeners[event] = listener
        return request
      },
      destroy: vi.fn(),
    }
    const handler = maintenanceRestartRoute({ admit: () => admission } as never, requestRestart)
    const pending = handler(request as never, response as never)
    // Deliver the body after the handler attached its listeners.
    if (options.body !== undefined) listeners.data?.(Buffer.from(options.body))
    listeners.end?.()
    await pending
    return { response, requestRestart }
  }

  it('restarts the owner only, through POST only', async () => {
    const accepted = await post({ body: '{}' })
    expect(accepted.response.writeHead.mock.calls[0]?.[0]).toBe(202)
    expect(accepted.requestRestart).toHaveBeenCalledWith(false)

    for (const rejection of [401, 403] as const) {
      const refused = await post({ rejection })
      expect(refused.response.writeHead).toHaveBeenCalledWith(rejection)
      expect(refused.requestRestart).not.toHaveBeenCalled()
    }
    const peer = await post({ principal: 'viewer' })
    expect(peer.response.writeHead).toHaveBeenCalledWith(403)
    expect(peer.requestRestart).not.toHaveBeenCalled()

    const get = await post({ method: 'GET' })
    expect(get.response.writeHead).toHaveBeenCalledWith(405, { Allow: 'POST' })
    expect(get.requestRestart).not.toHaveBeenCalled()
  })

  it('accepts an empty or explicit body and forwards force', async () => {
    const empty = await post()
    expect(empty.response.writeHead.mock.calls[0]?.[0]).toBe(202)
    expect(empty.requestRestart).toHaveBeenCalledWith(false)

    const forced = await post({ body: '{"force":true}' })
    expect(forced.requestRestart).toHaveBeenCalledWith(true)
  })

  it('rejects malformed, oversized and mistyped bodies before any restart', async () => {
    for (const body of ['{', '[]', '{"force":"yes"}']) {
      const refused = await post({ body })
      expect(refused.response.writeHead.mock.calls[0]?.[0]).toBe(400)
      expect(refused.requestRestart).not.toHaveBeenCalled()
    }
    const oversized = await post({ body: 'x'.repeat(600) })
    expect(oversized.response.writeHead.mock.calls[0]?.[0]).toBe(413)
    expect(oversized.requestRestart).not.toHaveBeenCalled()
  })

  it('maps a busy Host to 409 and other refusals to 422', async () => {
    const busy = await post({ body: '{}', result: { ok: false, code: 'busy', reason: 'agent-running' } })
    expect(busy.response.writeHead.mock.calls[0]?.[0]).toBe(409)
    expect(JSON.parse(busy.response.end.mock.calls[0]?.[0] as string)).toMatchObject({ code: 'busy' })

    const refused = await post({ body: '{}', result: { ok: false, code: 'refused', reason: 'pid-one' } })
    expect(refused.response.writeHead.mock.calls[0]?.[0]).toBe(422)
  })

  it('exposes the restart path next to the read route', () => {
    expect(MAINTENANCE_RESTART_ROUTE).toBe(`${MAINTENANCE_ROUTE}/restart`)
  })
})
