import { describe, expect, it, vi } from 'vitest'
import {
  ORGANIZATION_STATUS_ROUTE,
  sessionOrganizationStatusRoute,
} from '../../src/session-organization/status-route.ts'

/** Minimal request/response pair: the handler only reads url and method. */
function exchange(method = 'GET', url = ORGANIZATION_STATUS_ROUTE) {
  const body: string[] = []
  let status = 0
  const response = {
    headersSent: false,
    setHeader: () => {},
    writeHead(next: number) {
      status = next
      this.headersSent = true
      return this
    },
    end(chunk?: string) {
      if (chunk !== undefined) body.push(chunk)
    },
  }
  return {
    request: { method, url } as never,
    response: response as never,
    read: () => ({ status, body: body.join('') }),
  }
}
const admit = { admit: () => ({}) } as never

describe('organization status route', () => {
  it('reports the module state so a switched-on but idle mode can explain itself', async () => {
    const route = sessionOrganizationStatusRoute(admit, {
      status: () => ({ available: true, automaticReady: false, reason: 'title-provider-conflict' }),
    })
    const call = exchange()
    await route(call.request, call.response)
    expect(call.read()).toEqual({
      status: 200,
      body: JSON.stringify({ available: true, automaticReady: false, reason: 'title-provider-conflict' }),
    })
    await route.dispose()
  })

  it('omits the reason when the module is healthy', async () => {
    const route = sessionOrganizationStatusRoute(admit, {
      status: () => ({ available: true, automaticReady: true }),
    })
    const call = exchange()
    await route(call.request, call.response)
    expect(JSON.parse(call.read().body)).toEqual({ available: true, automaticReady: true })
    await route.dispose()
  })

  it('refuses a non-GET method, a suffix and a query without leaking the status', async () => {
    const status = vi.fn(() => ({ available: true, automaticReady: true }))
    const route = sessionOrganizationStatusRoute(admit, { status })
    for (const call of [
      exchange('POST'),
      exchange('GET', `${ORGANIZATION_STATUS_ROUTE}/extra`),
      exchange('GET', `${ORGANIZATION_STATUS_ROUTE}?x=1`),
    ]) {
      await route(call.request, call.response)
      expect(call.read().status).toBe(405)
      expect(call.read().body).not.toContain('automaticReady')
    }
    expect(status).not.toHaveBeenCalled()
    await route.dispose()
  })

  it('fails closed after disposal', async () => {
    const route = sessionOrganizationStatusRoute(admit, {
      status: () => ({ available: true, automaticReady: true }),
    })
    await route.dispose()
    const call = exchange()
    await route(call.request, call.response)
    expect(call.read().status).toBe(503)
  })
})
