import { describe, expect, it, vi } from 'vitest'
import {
  createOrganizationPresetsController,
  organizationPresetsUrl,
} from '../../src/client/organization/presets-controller.ts'

const url = () => new URL('http://host/dev-kit/api/session-organization/presets')
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })

async function settle() {
  for (let index = 0; index < 4; index++) await Promise.resolve()
}

describe('preset roster controller', () => {
  it('builds the route from the deployment base and keeps one trailing segment', () => {
    expect(organizationPresetsUrl('http://host/base/').pathname).toBe('/base/dev-kit/api/session-organization/presets')
  })

  it('fetches only while a dialog retains it and publishes the validated roster', async () => {
    const fetch = vi.fn(async () =>
      json({ available: true, presets: [{ id: 'standard', isDefault: true, name: 'Standard' }] }),
    )
    const controller = createOrganizationPresetsController({ url, fetch: fetch as unknown as typeof globalThis.fetch })
    expect(controller.getSnapshot().status).toBe('idle')
    const lease = controller.retain()
    await settle()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot()).toMatchObject({ status: 'ready', available: true })
    expect(controller.getSnapshot().presets.map((preset) => preset.id)).toEqual(['standard'])
    lease.dispose()
    // A released dialog issues no further request.
    await controller.refresh()
    expect(fetch).toHaveBeenCalledTimes(1)
    controller.dispose()
  })

  it('reports an absent registry, an invalid body and a failing transport separately', async () => {
    const absent = createOrganizationPresetsController({
      url,
      fetch: (async () => json({ available: false, presets: [] })) as unknown as typeof globalThis.fetch,
    })
    const lease = absent.retain()
    await settle()
    expect(absent.getSnapshot()).toMatchObject({ status: 'unavailable', available: false, presets: [] })
    lease.dispose()
    absent.dispose()

    const invalid = createOrganizationPresetsController({
      url,
      fetch: (async () => json({ available: 'yes', presets: [] })) as unknown as typeof globalThis.fetch,
    })
    const second = invalid.retain()
    await settle()
    expect(invalid.getSnapshot()).toMatchObject({ status: 'failed', error: 'invalid-response' })
    second.dispose()
    invalid.dispose()

    const broken = createOrganizationPresetsController({
      url,
      fetch: (async () => {
        throw new Error('offline')
      }) as unknown as typeof globalThis.fetch,
    })
    const third = broken.retain()
    await settle()
    expect(broken.getSnapshot()).toMatchObject({ status: 'failed', error: 'unavailable' })
    third.dispose()
    broken.dispose()
  })

  it('treats a refused route as unavailable instead of a transport failure', async () => {
    const controller = createOrganizationPresetsController({
      url,
      fetch: (async () => json({}, 403)) as unknown as typeof globalThis.fetch,
    })
    const lease = controller.retain()
    await settle()
    expect(controller.getSnapshot()).toMatchObject({ status: 'unavailable', available: false })
    lease.dispose()
    controller.dispose()
  })

  it('drops a late answer after the last lease is released', async () => {
    let release!: (value: Response) => void
    const fetch = vi.fn(
      async () =>
        new Promise<Response>((resolve) => {
          release = resolve
        }),
    )
    const controller = createOrganizationPresetsController({ url, fetch: fetch as unknown as typeof globalThis.fetch })
    const lease = controller.retain()
    await settle()
    lease.dispose()
    release(json({ available: true, presets: [{ id: 'standard', isDefault: true }] }))
    await settle()
    expect(controller.getSnapshot().status).toBe('loading')
    controller.dispose()
  })
})
