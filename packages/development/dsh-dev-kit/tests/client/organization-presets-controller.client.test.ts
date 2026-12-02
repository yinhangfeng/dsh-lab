import { describe, expect, it, vi } from 'vitest'
import {
  createOrganizationPresetsController,
  organizationPresetsUrl,
} from '../../src/client/organization/presets-controller.ts'

const url = () => new URL('http://host/dev-kit/api/session-organization/presets')
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })

async function settle() {
  for (let index = 0; index < 8; index++) await Promise.resolve()
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}

function pendingFetch() {
  const requests: { result: ReturnType<typeof deferred<Response>>; signal: AbortSignal }[] = []
  const fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
    const result = deferred<Response>()
    requests.push({ result, signal: init!.signal as AbortSignal })
    return result.promise
  })
  return { requests, fetch: fetch as typeof globalThis.fetch }
}

const roster = (id: string) => json({ available: true, presets: [{ id, isDefault: true }] })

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

  it('restores idle when the initial read is cancelled and re-reads on reopening', async () => {
    const pending = pendingFetch()
    const controller = createOrganizationPresetsController({ url, fetch: pending.fetch })
    const first = controller.retain()
    expect(controller.getSnapshot().status).toBe('loading')
    first.dispose()
    first.dispose()
    expect(pending.requests[0]!.signal.aborted).toBe(true)
    expect(controller.getSnapshot()).toMatchObject({ status: 'idle', presets: [], available: false })

    const second = controller.retain()
    expect(pending.fetch).toHaveBeenCalledTimes(2)
    pending.requests[1]!.result.resolve(roster('fresh'))
    await settle()
    expect(controller.getSnapshot()).toMatchObject({ status: 'ready', presets: [{ id: 'fresh' }] })
    pending.requests[0]!.result.resolve(roster('stale'))
    await settle()
    expect(controller.getSnapshot().presets.map((preset) => preset.id)).toEqual(['fresh'])
    second.dispose()
    controller.dispose()
  })

  it('only aborts at the last release, and a late finally cannot release a replacement request', async () => {
    const pending = pendingFetch()
    const controller = createOrganizationPresetsController({ url, fetch: pending.fetch })
    const first = controller.retain()
    const shared = controller.retain()
    expect(pending.fetch).toHaveBeenCalledTimes(1)
    first.dispose()
    expect(pending.requests[0]!.signal.aborted).toBe(false)
    shared.dispose()
    expect(pending.requests[0]!.signal.aborted).toBe(true)

    const reopened = controller.retain()
    pending.requests[0]!.result.resolve(roster('late'))
    await settle()
    expect(controller.getSnapshot()).toMatchObject({ status: 'loading', presets: [] })
    expect(pending.requests[1]!.signal.aborted).toBe(false)
    reopened.dispose()
    expect(pending.requests[1]!.signal.aborted).toBe(true)
    expect(controller.getSnapshot().status).toBe('idle')
    pending.requests[1]!.result.resolve(roster('also late'))
    await settle()
    expect(controller.getSnapshot().status).toBe('idle')
    controller.dispose()
  })

  it('restores the stable roster on refresh cancellation and always re-reads for the first new lease', async () => {
    const pending = pendingFetch()
    const controller = createOrganizationPresetsController({ url, fetch: pending.fetch })
    const first = controller.retain()
    pending.requests[0]!.result.resolve(roster('old'))
    await settle()
    const stable = controller.getSnapshot()
    expect(stable.status).toBe('ready')
    // Successful finally has already released this completed request.
    expect(pending.requests[0]!.signal.aborted).toBe(false)
    const refresh = controller.refresh()
    first.dispose()
    expect(pending.requests[0]!.signal.aborted).toBe(false)
    expect(pending.requests[1]!.signal.aborted).toBe(true)
    expect(controller.getSnapshot()).toBe(stable)
    pending.requests[1]!.result.resolve(roster('discarded'))
    await refresh

    const reopened = controller.retain()
    expect(pending.fetch).toHaveBeenCalledTimes(3)
    expect(controller.getSnapshot().status).toBe('loading')
    pending.requests[2]!.result.resolve(roster('new'))
    await settle()
    expect(controller.getSnapshot().presets.map((preset) => preset.id)).toEqual(['new'])
    reopened.dispose()
    controller.dispose()
  })

  it('retries a failed read without releasing the active lease', async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(roster('retried'))
    const controller = createOrganizationPresetsController({ url, fetch: fetch as typeof globalThis.fetch })
    const lease = controller.retain()
    await settle()
    expect(controller.getSnapshot()).toMatchObject({ status: 'failed', error: 'unavailable' })
    await controller.refresh()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(controller.getSnapshot()).toMatchObject({ status: 'ready', available: true, presets: [{ id: 'retried' }] })
    expect(controller.getSnapshot().error).toBeUndefined()
    lease.dispose()
    controller.dispose()
  })

  it('invalidates an active connection generation, clears its cache and refetches only for its users', async () => {
    const pending = pendingFetch()
    const controller = createOrganizationPresetsController({ url, fetch: pending.fetch })
    const lease = controller.retain()
    pending.requests[0]!.result.resolve(roster('old connection'))
    await settle()
    const obsolete = controller.refresh()
    controller.invalidate()
    expect(pending.requests[1]!.signal.aborted).toBe(true)
    expect(pending.fetch).toHaveBeenCalledTimes(3)
    expect(controller.getSnapshot()).toMatchObject({ status: 'loading', available: false, presets: [] })
    pending.requests[1]!.result.resolve(roster('obsolete'))
    await obsolete
    expect(controller.getSnapshot()).toMatchObject({ status: 'loading', presets: [] })
    pending.requests[2]!.result.resolve(roster('new connection'))
    await settle()
    expect(controller.getSnapshot()).toMatchObject({ status: 'ready', presets: [{ id: 'new connection' }] })

    controller.invalidate()
    expect(pending.fetch).toHaveBeenCalledTimes(4)
    lease.dispose()
    expect(pending.requests[3]!.signal.aborted).toBe(true)
    // Reset also cleared the stable snapshot: cancellation must not restore old connection data.
    expect(controller.getSnapshot()).toMatchObject({ status: 'idle', presets: [] })
    pending.requests[3]!.result.resolve(roster('cancelled reset'))
    await settle()
    controller.dispose()
  })

  it('clears an inactive connection cache without fetching until the dialog reopens', async () => {
    const pending = pendingFetch()
    const controller = createOrganizationPresetsController({ url, fetch: pending.fetch })
    const lease = controller.retain()
    pending.requests[0]!.result.resolve(roster('old connection'))
    await settle()
    lease.dispose()
    controller.invalidate()
    await controller.refresh()
    expect(pending.fetch).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot()).toMatchObject({ status: 'idle', presets: [], available: false })
    const reopened = controller.retain()
    expect(pending.fetch).toHaveBeenCalledTimes(2)
    pending.requests[1]!.result.resolve(roster('new connection'))
    await settle()
    expect(controller.getSnapshot().presets.map((preset) => preset.id)).toEqual(['new connection'])
    reopened.dispose()
    controller.dispose()
  })

  it.each([403, 500])(
    'drops late HTTP %s state after asynchronous response cancellation crosses a reset',
    async (status) => {
      const pending = pendingFetch()
      const controller = createOrganizationPresetsController({ url, fetch: pending.fetch })
      const lease = controller.retain()
      const cancellation = deferred<void>()
      const cancel = vi.fn(() => cancellation.promise)
      const response = {
        status,
        ok: false,
        body: { cancel },
      } as unknown as Response
      pending.requests[0]!.result.resolve(response)
      await settle()
      expect(cancel).toHaveBeenCalledTimes(1)
      controller.invalidate()
      pending.requests[1]!.result.resolve(roster('current'))
      await settle()
      cancellation.resolve()
      await settle()
      expect(controller.getSnapshot()).toMatchObject({ status: 'ready', presets: [{ id: 'current' }] })
      lease.dispose()
      controller.dispose()
    },
  )

  it('makes retain, refresh, invalidate and subscribe no-ops after disposal', async () => {
    const pending = pendingFetch()
    const controller = createOrganizationPresetsController({ url, fetch: pending.fetch })
    const listener = vi.fn()
    const unsubscribe = controller.subscribe(listener)
    const lease = controller.retain()
    controller.dispose()
    expect(pending.requests[0]!.signal.aborted).toBe(true)
    const snapshot = controller.getSnapshot()
    listener.mockClear()
    const retainedAfterDispose = controller.retain()
    controller.invalidate()
    await controller.refresh()
    const ignored = controller.subscribe(listener)
    lease.dispose()
    lease.dispose()
    retainedAfterDispose.dispose()
    ignored()
    unsubscribe()
    controller.dispose()
    pending.requests[0]!.result.resolve(roster('late'))
    await settle()
    expect(pending.fetch).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot()).toBe(snapshot)
    expect(listener).not.toHaveBeenCalled()
  })
})
