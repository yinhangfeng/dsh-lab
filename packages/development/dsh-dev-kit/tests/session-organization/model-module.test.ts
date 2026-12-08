import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeSession } from './session-fixture.ts'
import {
  registerOrganizationModelModule,
  type OrganizationModelModuleConfig,
} from '../../src/session-organization/model-module.js'
import { ORGANIZATION_AUDIT_DESCRIPTOR } from '../../src/session-organization/audit-store.js'
import { ORGANIZATION_TITLE_PROVIDER_ID } from '../../src/session-organization/coordinator.js'
import { ORGANIZATION_BATCH_PATHS, ORGANIZATION_BATCH_ROUTE } from '../../src/session-organization/batch-routes.js'
import { OrganizationStore } from '../../src/session-organization/store.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})
const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const defaults: OrganizationModelModuleConfig = {
  enabled: true,
  automaticEnabled: true,
  allowCreate: true,
  titleMaxLength: 80,
  maxInputBytes: 16 * 1024,
  maxOutputBytes: 16 * 1024,
  maxOutputTokens: 1024,
  timeoutMs: 10_000,
  provider: 'qualified',
  model: 'qualified-model',
}
async function setup(
  options: {
    missing?: string
    conflict?: boolean
    auditFails?: boolean
    loadGate?: Promise<void>
    routeFails?: boolean
  } = {},
) {
  const ctx = new Context(),
    order: string[] = []
  const session = makeSession('s')
  const tables: Record<string, Record<string, unknown>> = { requests: {}, jobs: {} }
  const auditUnits: Array<ReturnType<typeof auditUnit>> = []
  function auditUnit() {
    return {
      loadAll: vi.fn(async () => {
        order.push('audit-load')
        await options.loadGate
        if (options.auditFails) throw new Error('private malformed prompt medium')
        return { tables: structuredClone(tables), global: null }
      }),
      putRecord: vi.fn(async (table: string, key: string, value: unknown) => {
        tables[table]![key] = structuredClone(value)
      }),
      close: vi.fn(async () => {
        order.push('audit-close')
      }),
    }
  }
  const manualUnit = {
    loadAll: async () => ({ tables: { workspaces: {} }, global: null }),
    putRecord: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }
  const store = new OrganizationStore(manualUnit as never)
  await store.load()
  let conflict = options.conflict ?? false,
    providerOwned = false
  const providerDispose = vi.fn(async () => {
    order.push('provider-close')
  })
  const register = vi.fn((_provider: unknown) => {
    order.push('provider-register')
    if (conflict || providerOwned) throw new Error('private competing-provider detail')
    providerOwned = true
    return async () => {
      providerOwned = false
      await providerDispose()
    }
  })
  const open = vi.fn(async (_descriptor: unknown) => {
    order.push('audit-open')
    const unit = auditUnit()
    auditUnits.push(unit)
    return unit
  })
  const prepareCall = vi.fn(async () => {
    throw new Error('NO REAL MODEL CALLS')
  })
  const routes = new Map<
    string,
    { kind: string; path: string; handler: (request: never, response: never) => unknown }
  >()
  routes.set('/manual-data', { kind: 'exact', path: '/manual-data', handler: () => {} })
  const webRegister = vi.fn(
    (route: { kind: string; path: string; handler: (request: never, response: never) => unknown }) => {
      if (options.routeFails && route.path.includes('/batch')) throw new Error('private route collision')
      routes.set(route.path, route)
      return () => {
        routes.delete(route.path)
        order.push('route-close')
      }
    },
  )
  const services: Record<string, unknown> = {
    storage: { backend: { get: () => ({ kv: { open } }) } },
    llm: { prepareCall },
    sessionTitle: { register, get: vi.fn(() => undefined) },
    sessions: { get: (id: string) => (id === session.id ? session : undefined), list: () => [session] },
    workspaceRegistry: {
      get: (id: string) => (id === 'ws' ? { id: 'ws', sessionIds: [] } : undefined),
      list: () => [{ id: 'ws', sessionIds: [] }],
    },
    sessionQuery: {
      observeSession: vi.fn(async () => {
        throw new Error('NO COLD READ WITHOUT EXPLICIT CANDIDATES')
      }),
    },
    sessionPersistence: { identity: Symbol('persistence'), stat: vi.fn(async () => undefined) },
    webServer: { register: webRegister },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
  }
  const provisions: Record<string, () => void> = {}
  for (const [name, service] of Object.entries(services))
    if (name !== options.missing) provisions[name] = ctx.provide(name, service)
  cleanups.push(async () => {
    await ctx.fiber.dispose()
    await store.close()
  })
  let config = { ...defaults }
  const module = (onChange?: Parameters<typeof registerOrganizationModelModule>[1]['onChange']) =>
    registerOrganizationModelModule(ctx, {
      store,
      storageBackend: 'json',
      config: () => config,
      ...(onChange === undefined ? {} : { onChange }),
    })
  return {
    ctx,
    store,
    manualUnit,
    session,
    routes,
    auditUnits,
    order,
    open,
    register,
    providerDispose,
    prepareCall,
    services,
    provisions,
    module,
    setConfig: (next: OrganizationModelModuleConfig) => {
      config = next
    },
    setConflict: (next: boolean) => {
      conflict = next
    },
  }
}
async function request(route: { handler: (request: never, response: never) => unknown }, query = '?workspaceId=ws') {
  const input = Readable.from([])
  Object.assign(input, { method: 'GET', url: `${ORGANIZATION_BATCH_ROUTE}${query}`, headers: {} })
  const response = Object.assign(new EventEmitter(), {
    headers: {} as Record<string, string>,
    status: 0,
    payload: undefined as unknown,
    writableEnded: false,
    destroyed: false,
    setHeader(key: string, value: string) {
      this.headers[key] = value
    },
    writeHead(status: number) {
      this.status = status
    },
    end(payload?: string) {
      this.writableEnded = true
      this.payload = payload ? JSON.parse(payload) : undefined
    },
  })
  await route.handler(input as never, response as never)
  return response
}

describe('optional organization model module', () => {
  it('off opens no audit or provider or batch route, while the manual store remains writable', async () => {
    const fixture = await setup()
    fixture.setConfig({ ...defaults, enabled: false })
    const module = await fixture.module()
    expect(module.status).toMatchObject({ available: false, automaticReady: false, reason: 'disabled' })
    expect(fixture.open).not.toHaveBeenCalled()
    expect(fixture.register).not.toHaveBeenCalled()
    expect(fixture.routes.has(ORGANIZATION_BATCH_ROUTE)).toBe(false)
    await module.dispose()
    await fixture.store.mutate({
      action: 'move',
      requestId: 'manual',
      workspaceId: 'ws',
      sessionId: 's',
      taskSetId: null,
      expectedAssignmentRevision: 0,
    })
    expect(fixture.manualUnit.close).not.toHaveBeenCalled()
    expect(fixture.prepareCall).not.toHaveBeenCalled()
  })

  it('loads durable audit before registering exactly the coordinator provider and starting its observers', async () => {
    const fixture = await setup()
    const module = await fixture.module()
    expect(module.automaticReady).toBe(true)
    expect(module.status).toEqual({
      available: true,
      automaticReady: true,
      historicalReadFullLog: true,
      providerId: ORGANIZATION_TITLE_PROVIDER_ID,
    })
    expect(module.capabilities).toEqual(module.status)
    expect(fixture.open).toHaveBeenCalledWith(ORGANIZATION_AUDIT_DESCRIPTOR)
    expect(fixture.register).toHaveBeenCalledOnce()
    expect(fixture.register).toHaveBeenCalledWith(module.coordinator!.provider)
    expect(module.coordinator!.provider.id).toBe(ORGANIZATION_TITLE_PROVIDER_ID)
    expect(module.coordinator!.inputFor(fixture.session)).toBeDefined()
    expect(fixture.order.slice(0, 3)).toEqual(['audit-open', 'audit-load', 'provider-register'])
    expect(ORGANIZATION_BATCH_PATHS.every((path) => fixture.routes.has(path.path))).toBe(true)
    expect((await request(fixture.routes.get(ORGANIZATION_BATCH_ROUTE)!)).payload).toMatchObject({
      jobs: [],
      capabilities: { available: true, historicalReadFullLog: true },
    })
    expect(fixture.prepareCall).not.toHaveBeenCalled()
    const dispose = module.dispose()
    expect(module.dispose()).toBe(dispose)
    expect(fixture.routes.has(ORGANIZATION_BATCH_ROUTE)).toBe(false)
    expect(fixture.routes.has('/manual-data')).toBe(true)
    await dispose
    expect(fixture.order.indexOf('provider-close')).toBeLessThan(fixture.order.indexOf('audit-close'))
    expect(fixture.auditUnits[0]!.close).toHaveBeenCalledOnce()
    expect(fixture.manualUnit.close).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'manual previews can propose categories without changing automatic-create policy: %s',
    async (allowCreate) => {
      const fixture = await setup()
      const setting = { ...defaults, automaticEnabled: false, allowCreate }
      fixture.setConfig(setting)
      const module = await fixture.module()
      expect(module.status).toMatchObject({ available: true, automaticReady: false, reason: 'automatic-off' })
      const preview = await module.batchRunner!.start({
        action: 'batch-start',
        workspaceId: 'ws',
        requestId: 'cold-preview',
        preview: true,
        sessionIds: [],
      })
      expect(preview).toMatchObject({ allowCreate: true, preview: true, phase: 'preview', proposalCount: 0 })
      const saved = await fixture.auditUnits[0]!.loadAll()
      const jobs = Object.values(saved.tables.jobs!) as Array<{
        jobId: string
        policy: { allowCreate: boolean; unlimited?: true }
      }>
      expect(jobs.find((job) => job.jobId === preview.jobId)?.policy).toMatchObject({
        allowCreate: true,
        unlimited: true,
      })
      const withheld = await module.batchRunner!.start({
        action: 'batch-start',
        workspaceId: 'ws',
        requestId: 'explicit-existing-only',
        preview: true,
        sessionIds: [],
        allowCreate: false,
      })
      expect(withheld.allowCreate).toBe(false)
      expect(setting.allowCreate).toBe(allowCreate)
      expect(fixture.register).not.toHaveBeenCalled()
      expect(fixture.prepareCall).not.toHaveBeenCalled()
      expect(preview.counts.total).toBe(0)
    },
  )

  it('defaults to batch-only and leaves the existing native provider untouched until explicit automatic opt-in', async () => {
    const fixture = await setup({ conflict: true })
    const { automaticEnabled: _automaticEnabled, ...batchOnly } = defaults
    fixture.setConfig(batchOnly)
    const module = await fixture.module()
    expect(module.status).toMatchObject({ available: true, automaticReady: false, reason: 'automatic-off' })
    expect(fixture.register).not.toHaveBeenCalled()
    expect(module.coordinator!.inputFor(fixture.session)).toBeUndefined()
    const job = await module.batchRunner!.start({
      action: 'batch-start',
      workspaceId: 'ws',
      requestId: 'batch-only',
      allowCreate: false,
    })
    expect(job.counts.total).toBe(0)
    expect(fixture.prepareCall).not.toHaveBeenCalled()
    fixture.setConflict(false)
    fixture.setConfig({ ...defaults, automaticEnabled: true })
    await module.changedConfig()
    expect(module.automaticReady).toBe(true)
    expect(fixture.register).toHaveBeenCalledOnce()
    fixture.setConfig({ ...defaults, automaticEnabled: false })
    await module.changedConfig()
    expect(module.status).toMatchObject({ available: true, automaticReady: false, reason: 'automatic-off' })
    expect(fixture.providerDispose).toHaveBeenCalledOnce()
    expect(fixture.register).toHaveBeenCalledOnce()
    expect(fixture.routes.has('/manual-data')).toBe(true)
  })

  it('keeps automatic classification running when another provider owns the title slot, and takes it over once freed', async () => {
    const fixture = await setup({ conflict: true })
    const module = await fixture.module()
    // The slot belongs to someone else: DevKit never blocks on it and schedules
    // itself from observed Session events instead.
    expect(module.status).toMatchObject({ available: true, automaticReady: true })
    expect(module.status.reason).toBeUndefined()
    expect(fixture.register).toHaveBeenCalledTimes(1)
    expect(module.coordinator!.inputFor(fixture.session)).toBeDefined()
    expect(fixture.providerDispose).not.toHaveBeenCalled()
    const job = await module.batchRunner!.start({
      action: 'batch-start',
      workspaceId: 'ws',
      requestId: 'explicit',
      allowCreate: false,
    })
    expect(job.counts.total).toBe(0)
    expect(fixture.prepareCall).not.toHaveBeenCalled()
    fixture.setConflict(false) // Simulates an EXPLICIT composition change outside this owner.
    await module.changedConfig()
    expect(module.automaticReady).toBe(true)
    expect(fixture.register).toHaveBeenCalledTimes(2)
    expect(fixture.auditUnits[0]!.close).toHaveBeenCalledOnce()
    await module.dispose()
    expect(fixture.providerDispose).toHaveBeenCalledOnce()
  })

  it('missing one model capability stays pending without opening audit or altering manual state; late readiness retries', async () => {
    const fixture = await setup({ missing: 'llm' })
    const before = fixture.store.snapshot('ws')
    const module = await fixture.module()
    expect(module.status).toMatchObject({ available: false, automaticReady: false, reason: 'waiting-dependencies' })
    expect(fixture.open).not.toHaveBeenCalled()
    expect(fixture.routes.has('/manual-data')).toBe(true)
    fixture.ctx.provide('llm', fixture.services.llm)
    await vi.waitFor(() => expect(module.automaticReady).toBe(true))
    expect(fixture.store.snapshot('ws')).toBe(before)
    expect(fixture.prepareCall).not.toHaveBeenCalled()
  })

  it('dependency HMR withdraws model routes/provider and drains audit before rebuilding against the new service', async () => {
    const fixture = await setup()
    const module = await fixture.module()
    const oldCoordinator = module.coordinator
    const removal = fixture.provisions.llm!()
    await vi.waitFor(() => expect(fixture.routes.has(ORGANIZATION_BATCH_ROUTE)).toBe(false))
    await removal
    expect(fixture.providerDispose).toHaveBeenCalledOnce()
    expect(fixture.auditUnits[0]!.close).toHaveBeenCalledOnce()
    expect(module.status.reason).toBe('waiting-dependencies')
    fixture.ctx.provide('llm', fixture.services.llm)
    await vi.waitFor(() => expect(module.automaticReady).toBe(true))
    expect(fixture.open).toHaveBeenCalledTimes(2)
    expect(fixture.register).toHaveBeenCalledTimes(2)
    expect(module.coordinator).not.toBe(oldCoordinator)
    expect(fixture.prepareCall).not.toHaveBeenCalled()
    expect(fixture.routes.has('/manual-data')).toBe(true)
  })

  it('audit load failure publishes no executor/provider/HTTP and closes the allocated unit', async () => {
    const fixture = await setup({ auditFails: true })
    const module = await fixture.module()
    expect(module.status).toMatchObject({ available: false, automaticReady: false, reason: 'audit-unavailable' })
    expect(fixture.register).not.toHaveBeenCalled()
    expect(fixture.routes.has(ORGANIZATION_BATCH_ROUTE)).toBe(false)
    expect(fixture.auditUnits[0]!.close).toHaveBeenCalledOnce()
    expect(fixture.prepareCall).not.toHaveBeenCalled()
    expect(JSON.stringify(module.status)).not.toMatch(/private|prompt|medium/)
  })

  it('route registration failure tears down the owned provider and closes audit without touching manual resources', async () => {
    const fixture = await setup({ routeFails: true })
    const module = await fixture.module()
    expect(module.status.available).toBe(false)
    expect(module.coordinator).toBeUndefined()
    expect(fixture.providerDispose).toHaveBeenCalledOnce()
    expect(fixture.auditUnits[0]!.close).toHaveBeenCalledOnce()
    expect(fixture.order.indexOf('provider-close')).toBeLessThan(fixture.order.indexOf('audit-close'))
    expect(fixture.routes.has('/manual-data')).toBe(true)
    expect(fixture.manualUnit.close).not.toHaveBeenCalled()
  })

  it('config changes synchronously invalidate old model/batch owners, then wait for provider drain before reopening audit', async () => {
    const fixture = await setup()
    const module = await fixture.module()
    const coordinator = module.coordinator!,
      runner = module.batchRunner!
    const providerDrain = deferred()
    try {
      fixture.providerDispose.mockImplementationOnce(() => providerDrain.promise)
      fixture.setConfig({ ...defaults, maxOutputTokens: 512, allowCreate: false })
      const changing = module.changedConfig()
      expect(fixture.routes.has(ORGANIZATION_BATCH_ROUTE)).toBe(false)
      expect(module.automaticReady).toBe(false)
      await expect(
        runner.start({ action: 'batch-start', workspaceId: 'ws', requestId: 'late', allowCreate: true }),
      ).rejects.toThrow('unavailable')
      await vi.waitFor(() => expect(fixture.providerDispose).toHaveBeenCalledOnce())
      await expect(
        coordinator.provider.generate({ session: fixture.session, messages: [], signal: new AbortController().signal }),
      ).rejects.toMatchObject({ code: 'disabled' })
      expect(fixture.open).toHaveBeenCalledOnce()
      expect(fixture.auditUnits[0]!.close).not.toHaveBeenCalled()
      providerDrain.resolve()
      await changing
      expect(fixture.auditUnits[0]!.close).toHaveBeenCalledOnce()
      expect(fixture.open).toHaveBeenCalledTimes(2)
      expect(module.coordinator).not.toBe(coordinator)
      const job = await module.batchRunner!.start({
        action: 'batch-start',
        workspaceId: 'ws',
        requestId: 'new-policy',
        allowCreate: false,
      })
      expect(job.allowCreate).toBe(false)
      expect(fixture.prepareCall).not.toHaveBeenCalled()
    } finally {
      providerDrain.resolve()
    }
  })

  it('aborts active explicit batch work and drains an ignore-abort reader before closing or reopening audit', async () => {
    const fixture = await setup()
    fixture.setConfig({ ...defaults, automaticEnabled: false })
    // This is an inactive cold Session, not a live blank (which is not a candidate).
    fixture.ctx.set('sessions', { get: () => undefined, list: () => [] })
    fixture.ctx.set('workspaceRegistry', {
      get: () => ({ id: 'ws', sessionIds: ['s'] }),
      list: () => [{ id: 'ws', sessionIds: ['s'] }],
    })
    const readGate = deferred(),
      started = deferred()
    let signal: AbortSignal | undefined
    fixture.ctx.set('sessionQuery', {
      observeSession: vi.fn(async (_sid: unknown, options: { signal: AbortSignal }) => {
        signal = options.signal
        started.resolve()
        await readGate.promise
        throw new Error('ignored-abort reader terminal')
      }),
    })
    const onChange = vi.fn()
    const module = await fixture.module(onChange)
    let changing: Promise<void> | undefined
    try {
      const job = await module.batchRunner!.start({
        action: 'batch-start',
        workspaceId: 'ws',
        requestId: 'active-job',
        allowCreate: false,
      })
      await started.promise
      fixture.setConfig({ ...defaults, automaticEnabled: false, maxOutputTokens: 512 })
      changing = module.changedConfig()
      expect(signal?.aborted).toBe(true)
      expect(fixture.routes.has(ORGANIZATION_BATCH_ROUTE)).toBe(false)
      expect(fixture.auditUnits[0]!.close).not.toHaveBeenCalled()
      expect(fixture.open).toHaveBeenCalledOnce()
      readGate.resolve()
      await changing
      expect(fixture.auditUnits[0]!.close).toHaveBeenCalledOnce()
      expect(fixture.open).toHaveBeenCalledTimes(2)
      expect(module.batchRunner!.status(job.jobId)?.state).not.toBe('running')
      expect(fixture.prepareCall).not.toHaveBeenCalled()
      expect(fixture.session.seq).toBe(0)
      expect(onChange).toHaveBeenCalled()
      for (const [change] of onChange.mock.calls) {
        expect(change.kind).toBe('job')
        expect(change.job).not.toHaveProperty('policy')
        expect(change.job).not.toHaveProperty('requests')
      }
    } finally {
      readGate.resolve()
      await changing
    }
  })

  it('off during pending acknowledged-load work prevents a late native provider or route from publishing', async () => {
    const loaded = deferred()
    const fixture = await setup({ loadGate: loaded.promise })
    const pending = fixture.module()
    try {
      await vi.waitFor(() => expect(fixture.open).toHaveBeenCalledOnce())
      fixture.setConfig({ ...defaults, enabled: false })
      loaded.resolve()
      const module = await pending
      await module.changedConfig()
      expect(module.status.reason).toBe('disabled')
      expect(fixture.register).not.toHaveBeenCalled()
      expect(fixture.routes.has(ORGANIZATION_BATCH_ROUTE)).toBe(false)
      expect(fixture.auditUnits[0]!.close).toHaveBeenCalledOnce()
    } finally {
      loaded.resolve()
      await pending
    }
  })

  it('plugin disposal cancels pending dependency waits and cannot acquire a provider after late readiness', async () => {
    const fixture = await setup({ missing: 'llm' })
    const module = await fixture.module()
    await module.dispose()
    fixture.ctx.provide('llm', fixture.services.llm)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(fixture.open).not.toHaveBeenCalled()
    expect(fixture.register).not.toHaveBeenCalled()
    expect(module.status.reason).toBe('disabled')
  })

  it('invalid policy fails closed without a guessed provider/model fallback', async () => {
    const fixture = await setup()
    fixture.setConfig({ ...defaults, model: undefined } as never)
    const module = await fixture.module()
    expect(module.status.reason).toBe('invalid-config')
    expect(fixture.open).not.toHaveBeenCalled()
    expect(fixture.prepareCall).not.toHaveBeenCalled()
  })
})
