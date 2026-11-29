import { describe, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { gwmStatusRoute } from '../../src/gwm/routes.js'
import { GWM_ROUTE, type GwmStatus } from '../../src/gwm/types.js'

const status: GwmStatus = {
  schemaVersion: 1,
  enabled: true,
  source: 'builtin',
  pathInjected: true,
  builtin: { available: true, version: '0.0.23', cli: '/pkg/dist/cli.js' },
  global: { available: false, reason: 'not-found' },
  notes: [],
}

async function request(method = 'GET', principal = 'owner', rejection?: 401 | 403, read = async () => status) {
  const response = { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() }
  const admission = rejection === undefined ? { peer: { principal: { kind: principal } } } : { rejection }
  await gwmStatusRoute({ admit: () => admission } as never, read)(
    { url: GWM_ROUTE, method, headers: {} } as IncomingMessage,
    response as unknown as ServerResponse,
  )
  return response
}

describe('gwm status route', () => {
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
    const foreign = await request('GET', 'guest')
    expect(foreign.writeHead).toHaveBeenCalledWith(403)
  })

  it('rejects other methods and omits the HEAD body', async () => {
    const post = await request('POST')
    expect(post.writeHead).toHaveBeenCalledWith(405, { Allow: 'GET, HEAD' })
    const head = await request('HEAD')
    expect(head.writeHead.mock.calls[0]?.[0]).toBe(200)
    expect(head.end).toHaveBeenCalledWith(undefined)
  })

  it('reports an unavailable probe without leaking the failure', async () => {
    const failed = await request('GET', 'owner', undefined, async () => {
      throw new Error('boom')
    })
    expect(failed.writeHead).toHaveBeenCalledWith(503, { 'Content-Type': 'application/json' })
    expect(failed.end.mock.calls[0]?.[0]).toBe(JSON.stringify({ error: 'unavailable' }))
  })
})
