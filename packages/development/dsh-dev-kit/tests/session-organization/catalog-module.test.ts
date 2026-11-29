import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { Context, Service, type Fiber } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import {
  registerOrganizationCatalog,
  type OrganizationCatalogModuleHandle,
} from '../../src/session-organization/catalog-module.js'
import {
  sessionOrganizationCatalogRoute,
  ORGANIZATION_CATALOG_ROUTE,
  type OrganizationCatalogResponse,
  type OrganizationCatalogRoute,
} from '../../src/session-organization/catalog-route.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})
interface Model {
  provider: string
  id: string
  name: string
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function metadata(label = 'Model') {
  return {
    providers: [{ id: 'p', name: 'Provider' }],
    listProviders: vi.fn(),
    listModels: vi.fn(async (provider: string): Promise<Model[]> => [{ provider, id: label, name: label }]),
    prepareCall: vi.fn(() => {
      throw new Error('NO REAL MODEL CALL')
    }),
    stream: vi.fn(() => {
      throw new Error('NO REAL MODEL CALL')
    }),
    discoverModels: vi.fn(() => {
      throw new Error('NO PROVIDER NETWORK')
    }),
  }
}
/** Actual public SDK Service registration/tracing; plain ctx.provide metadata objects would hide the bug. */
class MetadataService extends Service {
  constructor(
    ctx: Context,
    private readonly state: ReturnType<typeof metadata>,
  ) {
    super(ctx, 'llm')
  }
  listProviders() {
    this.state.listProviders()
    return this.state.providers.map((provider) => ({ ...provider }))
  }
  listModels(provider: string) {
    return this.state.listModels(provider)
  }
  prepareCall() {
    return this.state.prepareCall()
  }
  stream() {
    return this.state.stream()
  }
  discoverModels() {
    return this.state.discoverModels()
  }
}
interface CatalogRegistration {
  kind: string
  path: string
  handler: OrganizationCatalogRoute
}
interface RouteState {
  routes: Map<string, OrganizationCatalogRoute>
  history: OrganizationCatalogRoute[]
  registered: Mock<(route: CatalogRegistration) => void>
  released: Mock<(route: CatalogRegistration) => void>
}
class WebService extends Service {
  constructor(
    ctx: Context,
    private readonly state: RouteState,
  ) {
    super(ctx, 'webServer')
  }
  register(route: { kind: string; path: string; handler: OrganizationCatalogRoute }) {
    this.state.registered(route)
    if (this.state.routes.has(route.path)) throw new Error('duplicate fixture route')
    this.state.routes.set(route.path, route.handler)
    this.state.history.push(route.handler)
    let closed = false
    return () => {
      if (closed) return
      closed = true
      this.state.released(route)
      if (this.state.routes.get(route.path) === route.handler) this.state.routes.delete(route.path)
    }
  }
}
class ConnectionService extends Service {
  constructor(
    ctx: Context,
    private readonly admission: { kind: string; calls: Mock<() => void> },
  ) {
    super(ctx, 'connection')
  }
  admit() {
    this.admission.calls()
    return { peer: { principal: { kind: this.admission.kind } } }
  }
}
function exchange() {
  const request = Object.assign(Readable.from([]), { url: ORGANIZATION_CATALOG_ROUTE, method: 'GET', headers: {} })
  const response = Object.assign(new EventEmitter(), {
    status: 0,
    payload: undefined as OrganizationCatalogResponse | undefined,
    writableEnded: false,
    destroyed: false,
    setHeader() {},
    writeHead(status: number) {
      this.status = status
    },
    end(value?: string) {
      this.writableEnded = true
      this.payload = value ? (JSON.parse(value) as OrganizationCatalogResponse) : undefined
    },
  })
  return { request, response }
}
async function serve(handler: OrganizationCatalogRoute) {
  const e = exchange()
  await handler(e.request as never, e.response as never)
  return e.response
}
async function setup(missing?: 'llm' | 'connection' | 'webServer') {
  const ctx = new Context(),
    initial = metadata()
  const state: RouteState = { routes: new Map(), history: [], registered: vi.fn(), released: vi.fn() }
  const admission = { kind: 'owner', calls: vi.fn() }
  const states = [initial]
  cleanups.push(async () => {
    await ctx.fiber.dispose()
    for (const item of states) {
      expect(item.prepareCall).not.toHaveBeenCalled()
      expect(item.stream).not.toHaveBeenCalled()
      expect(item.discoverModels).not.toHaveBeenCalled()
    }
  })
  const installLlm = async (value = initial): Promise<Fiber> => {
    if (!states.includes(value)) states.push(value)
    return await ctx.plugin({
      name: 'fake-public-llm',
      apply(scope) {
        new MetadataService(scope, value)
      },
    })
  }
  const installConnection = async (): Promise<Fiber> =>
    await ctx.plugin({
      name: 'fake-public-connection',
      apply(scope) {
        new ConnectionService(scope, admission)
      },
    })
  const installWeb = async (): Promise<Fiber> =>
    await ctx.plugin({
      name: 'fake-public-web',
      apply(scope) {
        new WebService(scope, state)
      },
    })
  const llmFiber = missing === 'llm' ? undefined : await installLlm()
  const connectionFiber = missing === 'connection' ? undefined : await installConnection()
  const webFiber = missing === 'webServer' ? undefined : await installWeb()
  const current = async () => {
    await vi.waitFor(() => expect(state.routes.has(ORGANIZATION_CATALOG_ROUTE)).toBe(true))
    return state.routes.get(ORGANIZATION_CATALOG_ROUTE)!
  }
  const mountFeature = async () => {
    let handle!: OrganizationCatalogModuleHandle
    const fiber = await ctx.plugin({
      name: 'fake-overall-feature-on',
      apply(scope) {
        handle = registerOrganizationCatalog(scope)
      },
    })
    return { fiber, handle }
  }
  return {
    ctx,
    initial,
    state,
    admission,
    installLlm,
    installConnection,
    installWeb,
    llmFiber,
    connectionFiber,
    webFiber,
    current,
    mountFeature,
  }
}
const choices = (model = 'Model') => ({
  choices: [{ provider: 'p', model, label: `Provider / ${model}` }],
  available: true,
})

describe('public Cordis catalog readiness epochs', () => {
  it('rejects no valid directory merely because repeated SDK accessors return different traceable proxies', async () => {
    const f = await setup()
    // Before this fix the same real-Service direct getter produced HTTP 503 (recorded before route edits).
    const first = f.ctx.get('llm')
    expect(f.ctx.get('llm')).not.toBe(first)
    const getter = vi.fn(() => f.ctx.get('llm'))
    const direct = sessionOrganizationCatalogRoute(f.ctx.connection, { llm: getter })
    expect((await serve(direct)).payload).toEqual(choices())
    expect(getter).toHaveBeenCalledOnce()
    await direct.dispose()
    const handle = registerOrganizationCatalog(f.ctx),
      handler = await f.current()
    const response = await serve(handler)
    expect(response.status).toBe(200)
    expect(response.payload).toEqual(choices())
    await handle.dispose()
  })
  it('registers only its exact route and performs no metadata listing until the owner GET', async () => {
    const f = await setup(),
      unrelated = Object.assign(async () => {}, { dispose: vi.fn(async () => {}) })
    f.state.routes.set('/unrelated', unrelated)
    const handle = registerOrganizationCatalog(f.ctx),
      handler = await f.current()
    expect(f.state.registered).toHaveBeenCalledExactlyOnceWith({
      kind: 'exact',
      path: ORGANIZATION_CATALOG_ROUTE,
      handler,
    })
    expect(f.initial.listProviders).not.toHaveBeenCalled()
    expect(f.initial.listModels).not.toHaveBeenCalled()
    expect((await serve(handler)).payload).toEqual(choices())
    await handle.dispose()
    expect([...f.state.routes.keys()]).toEqual(['/unrelated'])
    expect(unrelated.dispose).not.toHaveBeenCalled()
    expect(f.state.released).toHaveBeenCalledOnce()
  })
  it.each(['llm', 'connection', 'webServer'] as const)(
    'waits without an endpoint or metadata work while %s is absent, and off removes the wait',
    async (missing) => {
      const f = await setup(missing),
        { handle, fiber } = await f.mountFeature()
      expect(f.state.routes.size).toBe(0)
      expect(f.initial.listProviders).not.toHaveBeenCalled()
      expect(f.initial.listModels).not.toHaveBeenCalled()
      const disposal = handle.dispose()
      expect(handle.dispose()).toBe(disposal)
      await disposal
      if (missing === 'llm') await f.installLlm()
      else if (missing === 'connection') await f.installConnection()
      else await f.installWeb()
      await fiber.await()
      expect(f.state.routes.size).toBe(0)
      expect(f.state.registered).not.toHaveBeenCalled()
      expect(f.initial.listModels).not.toHaveBeenCalled()
    },
  )
  it('automatically mounts a fresh handler when the missing public llm Service arrives', async () => {
    const f = await setup('llm'),
      { handle } = await f.mountFeature()
    expect(f.state.routes.size).toBe(0)
    await f.installLlm()
    expect((await serve(await f.current())).payload).toEqual(choices())
    await handle.dispose()
  })
  it('withdraws a lost llm epoch, drains HTTP without waiting for its unsignalled adapter, and isolates the replacement', async () => {
    const f = await setup(),
      { handle } = await f.mountFeature(),
      old = await f.current()
    const gate = deferred<Model[]>()
    f.initial.listModels.mockReturnValue(gate.promise)
    const e = exchange(),
      work = old(e.request as never, e.response as never)
    await vi.waitFor(() => expect(f.initial.listModels).toHaveBeenCalledOnce())
    await f.llmFiber!.dispose()
    await work
    expect(f.state.routes.has(ORGANIZATION_CATALOG_ROUTE)).toBe(false)
    expect(e.response.status).toBe(503)
    expect(e.response.payload).toEqual({ choices: [], available: false, error: 'unavailable' })
    const replacement = metadata('New')
    await f.installLlm(replacement)
    const next = await f.current()
    expect(next).not.toBe(old)
    expect((await serve(next)).payload).toEqual(choices('New'))
    gate.resolve([{ provider: 'p', id: 'late-old', name: 'Late old' }])
    await Promise.resolve()
    expect(e.response.payload?.choices).toEqual([])
    expect((await serve(old)).status).toBe(503)
    expect(f.initial.listModels).toHaveBeenCalledOnce()
    expect((await serve(next)).payload).toEqual(choices('New'))
    await handle.dispose()
  })
  it.each(['connection', 'webServer'] as const)(
    'retires the complete handler epoch when %s disappears and rejoins a fresh public Service',
    async (name) => {
      const f = await setup(),
        handle = registerOrganizationCatalog(f.ctx),
        old = await f.current()
      if (name === 'connection') await f.connectionFiber!.dispose()
      else await f.webFiber!.dispose()
      expect(f.state.routes.has(ORGANIZATION_CATALOG_ROUTE)).toBe(false)
      expect((await serve(old)).status).toBe(503)
      expect(f.initial.listModels).not.toHaveBeenCalled()
      if (name === 'connection') await f.installConnection()
      else await f.installWeb()
      const next = await f.current()
      expect(next).not.toBe(old)
      expect((await serve(next)).payload).toEqual(choices())
      await handle.dispose()
    },
  )
  it('synchronously withdraws admission before owner disposal and drains late HTTP without removing public services', async () => {
    const f = await setup(),
      handle = registerOrganizationCatalog(f.ctx),
      handler = await f.current()
    const gate = deferred<Model[]>()
    f.initial.listModels.mockReturnValue(gate.promise)
    const e = exchange(),
      work = handler(e.request as never, e.response as never)
    handle.withdraw()
    handle.withdraw()
    expect(f.state.routes.size).toBe(0)
    const disposal = handle.dispose()
    expect(handle.dispose()).toBe(disposal)
    await disposal
    await work
    expect(e.response.status).toBe(503)
    expect(f.ctx.get('llm')).toBeDefined()
    expect(f.ctx.get('connection')).toBeDefined()
    expect(f.ctx.get('webServer')).toBeDefined()
    gate.resolve([{ provider: 'p', id: 'late', name: 'Late' }])
    await Promise.resolve()
    expect(e.response.payload?.choices).toEqual([])
    expect(f.state.released).toHaveBeenCalledOnce()
  })
  it('lets the actual overall-feature fiber own cancellation and cleanup, including a pending dependency wait', async () => {
    for (const missing of [undefined, 'llm'] as const) {
      const f = await setup(missing),
        { handle, fiber } = await f.mountFeature()
      const gate = deferred<Model[]>()
      f.initial.listModels.mockReturnValue(gate.promise)
      const e = exchange()
      const work = missing ? Promise.resolve() : (await f.current())(e.request as never, e.response as never)
      await fiber.dispose()
      await work
      expect(f.state.routes.size).toBe(0)
      if (missing) {
        await f.installLlm()
        expect(f.state.registered).not.toHaveBeenCalled()
      } else {
        expect(e.response.status).toBe(503)
        expect(f.state.released).toHaveBeenCalledOnce()
      }
      gate.resolve([{ provider: 'p', id: 'late', name: 'Late' }])
      await handle.dispose()
      expect(f.state.routes.size).toBe(0)
    }
  })
  it('still admits owner principal before any listing despite the captured ready service', async () => {
    const f = await setup(),
      handle = registerOrganizationCatalog(f.ctx),
      handler = await f.current()
    f.admission.kind = 'client'
    expect((await serve(handler)).status).toBe(403)
    expect(f.admission.calls).toHaveBeenCalledOnce()
    expect(f.initial.listProviders).not.toHaveBeenCalled()
    expect(f.initial.listModels).not.toHaveBeenCalled()
    await handle.dispose()
  })
  it('checks public provider withdrawal during listing without pretending to bind a same-id adapter dispatch', async () => {
    const f = await setup(),
      handle = registerOrganizationCatalog(f.ctx),
      handler = await f.current()
    const gate = deferred<Model[]>()
    f.initial.listModels.mockReturnValue(gate.promise)
    const e = exchange(),
      work = handler(e.request as never, e.response as never)
    f.initial.providers = []
    gate.resolve([{ provider: 'p', id: 'late', name: 'Late' }])
    await work
    expect(e.response.status).toBe(503)
    expect(e.response.payload).toEqual({ choices: [], available: false, error: 'unavailable' })
    await handle.dispose()
  })
})
