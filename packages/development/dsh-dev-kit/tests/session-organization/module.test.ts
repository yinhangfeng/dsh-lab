import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { OrganizationRoute } from '../../src/session-organization/routes.js'
import { registerSessionOrganizationData } from '../../src/session-organization/module.js'
import { ORGANIZATION_ROUTE } from '../../src/session-organization/types.js'
import { ORGANIZATION_PRESETS_ROUTE } from '../../src/session-organization/presets-types.js'

function setup() {
  const records = new Map<string, unknown>()
  const unit = {
    loadAll: vi.fn(async () => ({ tables: { workspaces: Object.fromEntries(records) }, global: null })),
    putRecord: vi.fn(async (_table: string, key: string, value: unknown) => {
      records.set(key, structuredClone(value))
    }),
    close: vi.fn(async () => {}),
  }
  // The task-state unit is a second owned table set; both open through one backend.
  const stateRecords = new Map<string, unknown>()
  const stateUnit = {
    loadAll: vi.fn(async () => ({ tables: { states: Object.fromEntries(stateRecords) }, global: null })),
    putRecord: vi.fn(async (_table: string, key: string, value: unknown) => {
      stateRecords.set(key, structuredClone(value))
    }),
    deleteRecord: vi.fn(async (_table: string, key: string) => {
      stateRecords.delete(key)
    }),
    close: vi.fn(async () => {}),
  }
  const routes = new Map<string, unknown>()
  const register = vi.fn((route: { path: string }) => {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  })
  const open = vi.fn(async (descriptor: { name?: string }) =>
    descriptor?.name === 'dev_kit_session_task_states' ? stateUnit : unit,
  )
  const mainDirectory = vi.fn(() => '/release')
  const workspaceRegistry = {
    get: vi.fn(() => ({ sessionIds: ['s'], defaultEnvironmentId: 'env' })),
    environments: { mainDirectory },
  }
  const listeners = new Map<string, Set<(...args: unknown[]) => unknown>>()
  const on = vi.fn((name: string, listener: (...args: unknown[]) => unknown) => {
    let set = listeners.get(name)
    if (set === undefined) {
      set = new Set()
      listeners.set(name, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
    }
  })
  const ctx = {
    get: vi.fn((name: string) => (name === 'workspaceRegistry' ? workspaceRegistry : undefined)),
    storage: { backend: { get: vi.fn(() => ({ kv: { open } })) } },
    webServer: { register },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    workspaceRegistry,
    on,
  }
  const emit = (name: string, ...args: unknown[]) => {
    for (const listener of listeners.get(name) ?? []) listener(...args)
  }
  return { ctx, unit, stateUnit, routes, open, records, stateRecords, emit, mainDirectory, workspaceRegistry }
}
const move = {
  action: 'move' as const,
  workspaceId: 'ws',
  sessionId: 's',
  taskSetId: null,
  expectedAssignmentRevision: 0,
  requestId: 'r',
}

const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function response() {
  return Object.assign(new EventEmitter(), {
    status: 0,
    payload: undefined as unknown,
    writableEnded: false,
    destroyed: false,
    setHeader() {},
    writeHead(status: number) {
      this.status = status
    },
    end(value?: string) {
      this.writableEnded = true
      this.payload = value ? JSON.parse(value) : undefined
    },
  })
}
function post(stream: Readable) {
  return Object.assign(stream, {
    method: 'POST',
    url: ORGANIZATION_ROUTE,
    headers: { 'content-type': 'application/json' },
  })
}

describe('organization owned Host module lifecycle', () => {
  it('withdraw aborts admitted HTTP while the parent drains models, without closing KV or letting the late body commit', async () => {
    const { ctx, routes, unit } = setup()
    const handle = await registerSessionOrganizationData(ctx as never, { storageBackend: 'json' })
    const route = (routes.get(ORGANIZATION_ROUTE) as { handler: OrganizationRoute }).handler
    const bodyStarted = deferred(),
      bodyReady = deferred(),
      modelDrained = deferred()
    const stream = post(
      Readable.from(
        (async function* () {
          bodyStarted.resolve()
          await bodyReady.promise
          yield Buffer.from(JSON.stringify(move))
        })(),
      ),
    )
    const output = response()
    const pending = route(stream as never, output as never)
    let combined: Promise<void> | undefined
    try {
      await bodyStarted.promise
      combined = (async () => {
        handle.withdraw()
        await modelDrained.promise
        await handle.dispose()
      })()
      expect(routes.size).toBe(0)
      expect(stream.destroyed).toBe(true)
      expect(unit.close).not.toHaveBeenCalled()
      bodyReady.resolve()
      await pending
      expect(output.status).toBe(408)
      expect(output.payload).toEqual({ error: 'cancelled' })
      expect(unit.putRecord).not.toHaveBeenCalled()
      expect(handle.store.assignment('ws', 's')).toBeUndefined()
      // A non-HTTP owner can still finish its accepted data work before model drain.
      await handle.store.mutate({ ...move, requestId: 'owned-finish' })
      expect(unit.putRecord).toHaveBeenCalledOnce()
      expect(unit.close).not.toHaveBeenCalled()
      modelDrained.resolve()
      await combined
      expect(unit.close).toHaveBeenCalledOnce()
    } finally {
      bodyReady.resolve()
      modelDrained.resolve()
      await pending
      await combined
      await handle.dispose()
    }
  })

  it('dispose joins both HTTP and an already started durable manual put without rolling the accepted fact back', async () => {
    const { ctx, routes, unit, records } = setup()
    const putStarted = deferred(),
      putReady = deferred()
    unit.putRecord.mockImplementationOnce(async (_table, key, value) => {
      putStarted.resolve()
      await putReady.promise
      records.set(key, structuredClone(value))
    })
    const handle = await registerSessionOrganizationData(ctx as never, { storageBackend: 'json' })
    const route = (routes.get(ORGANIZATION_ROUTE) as { handler: OrganizationRoute }).handler
    const output = response()
    const pending = route(post(Readable.from([Buffer.from(JSON.stringify(move))])) as never, output as never)
    let disposal: Promise<void> | undefined
    try {
      await putStarted.promise
      disposal = handle.dispose()
      expect(handle.dispose()).toBe(disposal)
      expect(routes.size).toBe(0)
      expect(unit.close).not.toHaveBeenCalled()
      await expect(handle.store.mutate({ ...move, requestId: 'late' })).rejects.toThrow('unavailable')
      putReady.resolve()
      await pending
      await disposal
      expect(output.status).toBe(200)
      expect(output.payload).toEqual({ snapshot: handle.store.snapshot('ws') })
      expect(handle.store.assignment('ws', 's')).toMatchObject({ source: 'manual', revision: 1 })
      expect([...records.values()][0]).toMatchObject({ assignments: [handle.store.assignment('ws', 's')] })
      expect(unit.close).toHaveBeenCalledOnce()
      const closedResponse = response()
      await route(post(Readable.from([Buffer.from(JSON.stringify(move))])) as never, closedResponse as never)
      expect(closedResponse.status).toBe(503)
      expect(unit.putRecord).toHaveBeenCalledOnce()
    } finally {
      putReady.resolve()
      await pending
      await disposal
      await handle.dispose()
    }
  })
  it('opens only the owned per-record units and registers the owned routes', async () => {
    const { ctx, open, routes, unit } = setup()
    const onChange = vi.fn()
    const handle = await registerSessionOrganizationData(ctx as never, { storageBackend: 'json', onChange })
    expect(ctx.storage.backend.get).toHaveBeenCalledWith('json')
    expect(open).toHaveBeenCalledWith({
      name: 'dev_kit_session_organization',
      version: 1,
      tables: ['workspaces'],
      hasGlobal: false,
      layout: 'per-record',
    })
    expect(ctx.webServer.register).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'exact', path: ORGANIZATION_ROUTE }),
    )
    // The task-state unit and its exact/prefix routes are owned by the same module.
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ name: 'dev_kit_session_task_states' }))
    expect(ctx.webServer.register).toHaveBeenCalledWith(
      expect.objectContaining({ path: `${ORGANIZATION_ROUTE}/states` }),
    )
    expect([...routes.keys()].sort()).toEqual(
      [
        ORGANIZATION_ROUTE,
        ORGANIZATION_PRESETS_ROUTE,
        `${ORGANIZATION_ROUTE}/states`,
        `${ORGANIZATION_ROUTE}/states/`,
      ].sort(),
    )
    await handle.store.mutate(move)
    expect(onChange).toHaveBeenCalledWith(handle.store.snapshot('ws'))
    await handle.dispose()
    expect(routes.size).toBe(0)
    expect(unit.close).toHaveBeenCalledOnce()
    await expect(handle.store.mutate({ ...move, requestId: 'late' })).rejects.toThrow('unavailable')
  })

  it('off/HMR disposal synchronously removes routes, drains IO, and repeated disposal is idempotent', async () => {
    const { ctx, routes, unit } = setup()
    let release!: () => void, started!: () => void
    const gate = new Promise<void>((r) => {
        release = r
      }),
      entered = new Promise<void>((r) => {
        started = r
      })
    unit.putRecord.mockImplementationOnce(async () => {
      started()
      await gate
    })
    const handle = await registerSessionOrganizationData(ctx as never, { storageBackend: 'json' })
    const active = handle.store.mutate(move)
    await entered
    const disposal = handle.dispose()
    expect(handle.dispose()).toBe(disposal)
    expect(routes.size).toBe(0)
    expect(unit.close).not.toHaveBeenCalled()
    await expect(handle.store.mutate({ ...move, requestId: 'late' })).rejects.toThrow('unavailable')
    release()
    await active
    await disposal
    expect(unit.close).toHaveBeenCalledOnce()
  })

  it('reversible reopen preserves durable task sets and assignments without changing native Sessions', async () => {
    const { ctx, routes, unit } = setup()
    const first = await registerSessionOrganizationData(ctx as never, { storageBackend: 'json' })
    await first.store.mutate(move)
    const saved = first.store.snapshot('ws')
    await first.dispose()
    const second = await registerSessionOrganizationData(ctx as never, { storageBackend: 'json' })
    expect(second.store.snapshot('ws')).toEqual(saved)
    // Organization exact route, the preset roster route and the two task-state paths.
    expect(routes.size).toBe(4)
    expect(ctx.workspaceRegistry.get).not.toHaveBeenCalled()
    await second.dispose()
    expect(unit.close).toHaveBeenCalledTimes(2)
  })

  it('failed load or route mount closes the allocated unit and leaves no route', async () => {
    const { ctx, routes, unit } = setup()
    unit.loadAll.mockRejectedValueOnce(new Error('malformed-medium'))
    await expect(registerSessionOrganizationData(ctx as never, { storageBackend: 'json' })).rejects.toThrow(
      'unavailable',
    )
    expect(unit.close).toHaveBeenCalledOnce()
    expect(routes.size).toBe(0)
    ctx.webServer.register.mockImplementationOnce(() => {
      throw new Error('route collision')
    })
    await expect(registerSessionOrganizationData(ctx as never, { storageBackend: 'json' })).rejects.toThrow(
      'route collision',
    )
    expect(unit.close).toHaveBeenCalledTimes(2)
    expect(routes.size).toBe(0)
  })

  it('keeps workspace registry optional for other modules and fails this capability closed', async () => {
    const { ctx, open } = setup()
    ctx.get.mockReturnValueOnce(undefined)
    await expect(registerSessionOrganizationData(ctx as never, { storageBackend: 'json' })).rejects.toThrow(
      'unavailable',
    )
    expect(open).not.toHaveBeenCalled()
    expect(ctx.storage.backend.get).not.toHaveBeenCalled()
    expect(ctx.webServer.register).not.toHaveBeenCalled()
  })
  it('missing KV fails closed without opening or registering anything', async () => {
    const { ctx, open } = setup()
    ctx.storage.backend.get.mockReturnValueOnce({} as never)
    await expect(registerSessionOrganizationData(ctx as never, { storageBackend: 'none' })).rejects.toThrow(
      'unavailable',
    )
    expect(open).not.toHaveBeenCalled()
    expect(ctx.webServer.register).not.toHaveBeenCalled()
  })
  it('does not let a non-ordinary session consume a reserved category', async () => {
    const { ctx, routes, emit } = setup()
    ctx.workspaceRegistry.get.mockReturnValue({ sessionIds: ['s'], defaultEnvironmentId: 'env' } as never)
    const handle = await registerSessionOrganizationData(ctx as never, { storageBackend: 'json' })
    try {
      const created = await handle.store.mutate({
        action: 'create',
        requestId: 'create',
        workspaceId: 'ws',
        draft: { name: 'Category', description: '' },
        expectedRosterRevision: 0,
      })
      const taskSetId = created.taskSets[0]!.id
      const route = (routes.get(ORGANIZATION_ROUTE) as { handler: OrganizationRoute }).handler
      const reserved = response()
      await route(
        post(
          Readable.from([
            Buffer.from(
              JSON.stringify({ action: 'reserve-category', requestId: 'reserve', workspaceId: 'ws', taskSetId }),
            ),
          ]),
        ) as never,
        reserved as never,
      )
      expect(reserved.status).toBe(200)
      emit('session/created', { id: 'side', header: { origin: 'side', cwd: '/release' } })
      await Promise.resolve()
      expect(handle.store.assignment('ws', 'side')).toBeUndefined()
      emit('session/created', { id: 'ordinary', header: { cwd: '/release' } })
      await vi.waitFor(() => expect(handle.store.assignment('ws', 'ordinary')?.taskSetId).toBe(taskSetId))
      expect(handle.store.assignment('ws', 'side')).toBeUndefined()
    } finally {
      await handle.dispose()
    }
  })
  it('ignores non-ordinary sessions for turn task-state observation', async () => {
    const { ctx, stateUnit, emit } = setup()
    const handle = await registerSessionOrganizationData(ctx as never, { storageBackend: 'json' })
    try {
      const side = { id: 'side', header: { origin: 'side' } }
      emit('session/event', side, { type: 'turn/start' })
      emit('session/event', side, { type: 'turn/end', data: {} })
      await Promise.resolve()
      expect(stateUnit.putRecord).not.toHaveBeenCalled()
      emit('session/event', { id: 'ordinary', header: {} }, { type: 'turn/start' })
      await vi.waitFor(() => expect(stateUnit.putRecord).toHaveBeenCalled())
    } finally {
      await handle.dispose()
    }
  })
})
