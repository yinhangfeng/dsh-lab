import { createServer } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  FORK_SESSION_TOOL,
  integrateNetwork,
  NETWORK_STATE_TOOL,
  NODE_CALL_TOOL,
  NODE_GATEWAY_TOOL,
  NODE_TOOLS_TOOL,
  SWITCH_MACHINE_TOOL,
} from '../../src/network/index.js'
import { NetworkError, NetworkService } from '../../src/network/service.js'
import type { NodeToolResolvedContentPart } from '../../src/network/types.js'
import {
  NETWORK_DIAGNOSTICS_ROUTE,
  NETWORK_EVENTS_ROUTE,
  NETWORK_FORK_PULL_ROUTE,
  NETWORK_FORK_ROUTE,
  NETWORK_GATEWAY_MEMBERS_ROUTE,
  NETWORK_REMOTE_NODE_ROUTE,
  NETWORK_REMOTE_SCOPE_ROUTE,
  NETWORK_REMOTE_SESSIONS_ROUTE,
  NETWORK_TRUST_ROUTE,
  NETWORK_WORKSPACES_ROUTE,
  NETWORK_STATE_ROUTE,
  type NetworkConfig,
} from '../../src/network/types.js'

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close(() => reject(new Error('no port')))
        return
      }
      const port = address.port
      server.close(() => resolve(port))
    })
  })
}

function fakeContext(
  options: {
    openDelayMs?: number
    stored?: Record<string, Record<string, unknown>>
    existingTools?: unknown[]
    llm?: unknown
    workspaceIds?: string[]
    storageFails?: boolean
    noKv?: boolean
  } = {},
) {
  const routes = new Map<string, { handler: (request: unknown, response: unknown) => Promise<void> }>()
  const tools = new Map<string, unknown>()
  const registered: string[] = []
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const releases: Array<() => void> = []
  const warnings: string[] = []
  let opens = 0
  let closes = 0
  const ctx = {
    on: (name: string, listener: (...args: unknown[]) => unknown) => {
      const list = listeners.get(name) ?? []
      list.push(listener)
      listeners.set(name, list)
      return () => {
        const current = listeners.get(name) ?? []
        const index = current.indexOf(listener)
        if (index >= 0) current.splice(index, 1)
      }
    },
    effect: (create: () => () => void) => {
      releases.push(create())
    },
    webServer: {
      register: (definition: { path: string; handler: (request: unknown, response: unknown) => Promise<void> }) => {
        routes.set(definition.path, definition)
        return () => {
          routes.delete(definition.path)
        }
      },
    },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    logger: { warn: (message: string) => warnings.push(message) },
    tools: {
      register: (definition: { name: string }) => {
        tools.set(definition.name, definition)
        registered.push(definition.name)
        return () => {
          tools.delete(definition.name)
        }
      },
      getAll: () => options.existingTools ?? [],
    },
    sessions: { get: () => undefined },
    ...(options.llm === undefined ? {} : { llm: options.llm }),
    get: (name: string) => {
      if (name === 'llm') return options.llm
      if (name === 'workspaceRegistry' && options.workspaceIds !== undefined) {
        return { list: () => options.workspaceIds!.map((id) => ({ id })) }
      }
      return undefined
    },
    storage: {
      backend: {
        get: () => {
          if (options.storageFails) throw new Error('no storage backend')
          if (options.noKv) return {}
          return {
            kv: {
              open: async (descriptor: { name: string; tables: string[] }) => {
                opens += 1
                if (options.openDelayMs) await new Promise((resolve) => setTimeout(resolve, options.openDelayMs))
                const tables: Record<string, Record<string, unknown>> = {}
                for (const table of descriptor.tables) {
                  const record = options.stored?.[descriptor.name]?.[table]
                  if (record !== undefined) tables[table] = { [table]: record }
                }
                return {
                  loadAll: async () => ({ tables }),
                  putRecord: async () => {},
                  close: async () => {
                    closes += 1
                  },
                }
              },
            },
          }
        },
      },
    },
  } as unknown as Context
  return {
    ctx,
    routes,
    tools,
    registered,
    warnings,
    opens: () => opens,
    closes: () => closes,
    emit: (name: string, ...args: unknown[]) => {
      for (const listener of listeners.get(name) ?? []) listener(...args)
    },
  }
}

function invokeRoute(
  route: { handler: (request: unknown, response: unknown) => Promise<void> },
  method = 'GET',
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> | undefined }> {
  return new Promise((resolve) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const request = {
      method,
      headers:
        payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(payload.length) },
      url: '',
      ...(payload === undefined
        ? {}
        : {
            async *[Symbol.asyncIterator]() {
              yield payload
            },
          }),
      destroy() {},
    }
    const response = {
      status: 0,
      setHeader() {},
      writeHead(status: number) {
        this.status = status
        return this
      },
      end(body?: string | Buffer) {
        resolve({ status: this.status, body: body ? JSON.parse(String(body)) : undefined })
      },
    }
    void route.handler(request, response)
  })
}

const enabled: NetworkConfig = {
  enabled: true,
  displayName: 'Workstation WSL',
  description: '',
  role: 'gateway',
  gatewayUrl: '',
  networkId: 'a'.repeat(32),
  joinKey: 'A'.repeat(43),
  gatewayBindHost: '127.0.0.1',
  gatewayPort: 39871,
  pendingApproval: false,
}

describe('integrateNetwork', () => {
  it('mounts only the workspace-sharing settings route while the network is disabled', async () => {
    const fake = fakeContext()
    const dispose = await integrateNetwork(fake.ctx, {
      readConfig: () => ({ ...enabled, enabled: false }),
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    expect(fake.opens()).toBe(0)
    expect([...fake.routes.keys()]).toEqual([NETWORK_WORKSPACES_ROUTE])
    expect(fake.tools.size).toBe(0)
    await dispose()
    expect(fake.closes()).toBe(0)
    expect(fake.routes.size).toBe(0)
  })

  it('mounts on enable, withdraws and closes on disable, and reopens on enable', async () => {
    const port = await freePort()
    let current: NetworkConfig = { ...enabled, gatewayPort: port }
    const fake = fakeContext()
    const dispose = await integrateNetwork(fake.ctx, {
      readConfig: () => current,
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    expect(fake.opens()).toBe(2)
    expect([...fake.routes.keys()].sort()).toEqual(
      [
        NETWORK_DIAGNOSTICS_ROUTE,
        NETWORK_EVENTS_ROUTE,
        NETWORK_FORK_PULL_ROUTE,
        NETWORK_FORK_ROUTE,
        NETWORK_GATEWAY_MEMBERS_ROUTE,
        NETWORK_REMOTE_NODE_ROUTE,
        NETWORK_REMOTE_SCOPE_ROUTE,
        NETWORK_REMOTE_SESSIONS_ROUTE,
        NETWORK_STATE_ROUTE,
        NETWORK_TRUST_ROUTE,
        NETWORK_WORKSPACES_ROUTE,
      ].sort(),
    )
    expect(fake.tools.has(NETWORK_STATE_TOOL)).toBe(true)
    expect(fake.tools.has(SWITCH_MACHINE_TOOL)).toBe(true)
    expect(fake.tools.has(FORK_SESSION_TOOL)).toBe(true)
    expect(fake.tools.has(NODE_TOOLS_TOOL)).toBe(true)
    expect(fake.tools.has(NODE_CALL_TOOL)).toBe(true)
    expect(fake.tools.has(NODE_GATEWAY_TOOL)).toBe(true)
    expect(fake.tools.size).toBe(6)
    const nodeCall = fake.tools.get(NODE_CALL_TOOL) as {
      parameters: { properties?: Record<string, unknown> }
      execute: (args: unknown, exec: unknown) => Promise<unknown>
    }
    const nodeTools = fake.tools.get(NODE_TOOLS_TOOL) as {
      parameters: { properties?: Record<string, unknown> }
    }
    expect(Object.keys(nodeTools.parameters.properties ?? {})).toEqual(['node', 'query', 'execution', 'availability'])
    expect(Object.keys(nodeCall.parameters.properties ?? {})).toEqual(['toolName', 'arguments', 'node', 'timeoutMs'])
    const execContext = {
      agent: { session: { id: 's1' } },
      callId: 'call-1',
      signal: new AbortController().signal,
    }
    await expect(nodeCall.execute({ toolName: 'echo', arguments: {} }, execContext)).rejects.toMatchObject({
      code: 'not-remote-callable',
    })
    await expect(nodeCall.execute({ toolName: 'echo', arguments: {} }, { callId: 'c' })).rejects.toThrow(
      'requires an active Session',
    )
    await expect(nodeCall.execute({ toolName: '', arguments: {} }, execContext)).rejects.toThrow(
      'requires a target toolName',
    )
    const nodeGateway = fake.tools.get(NODE_GATEWAY_TOOL) as {
      execute: (args: unknown, exec: unknown) => Promise<unknown>
    }
    await expect(
      nodeGateway.execute({ gateway: 'desktop', action: 'screenshot', arguments: {} }, execContext),
    ).rejects.toMatchObject({ code: 'not-remote-callable' })
    await expect(
      nodeGateway.execute({ gateway: 'desktop', action: 'screenshot', arguments: {} }, { callId: 'c' }),
    ).rejects.toThrow('requires an active Session')
    await expect(nodeGateway.execute({ gateway: '', action: '', arguments: {} }, execContext)).rejects.toThrow(
      'requires gateway and action',
    )

    current = { ...enabled, enabled: false }
    fake.emit('loader/volatile-update', [['network']])
    await vi.waitFor(() => expect(fake.routes.size).toBe(1))
    expect(fake.routes.has(NETWORK_WORKSPACES_ROUTE)).toBe(true)
    for (const name of [
      NETWORK_STATE_TOOL,
      SWITCH_MACHINE_TOOL,
      NODE_TOOLS_TOOL,
      NODE_CALL_TOOL,
      NODE_GATEWAY_TOOL,
      FORK_SESSION_TOOL,
    ]) {
      expect(fake.tools.has(name)).toBe(false)
    }
    expect(fake.tools.size).toBe(0)
    expect(fake.closes()).toBe(1)

    current = { ...enabled, gatewayPort: port }
    fake.emit('loader/volatile-update', [['network', 'peers']])
    await vi.waitFor(() => expect(fake.routes.size).toBe(11))
    expect(fake.opens()).toBe(3)
    expect(fake.tools.has(NETWORK_STATE_TOOL)).toBe(true)
    expect(fake.tools.has(SWITCH_MACHINE_TOOL)).toBe(true)
    expect(fake.tools.has(FORK_SESSION_TOOL)).toBe(true)
    expect(fake.tools.has(NODE_TOOLS_TOOL)).toBe(true)
    expect(fake.tools.has(NODE_CALL_TOOL)).toBe(true)
    expect(fake.tools.has(NODE_GATEWAY_TOOL)).toBe(true)
    expect(fake.tools.has(FORK_SESSION_TOOL)).toBe(true)
    expect(fake.tools.size).toBe(6)

    await dispose()
    expect(fake.routes.size).toBe(0)
    expect(fake.closes()).toBe(3)
  })

  it('opens the workspace share unit only once when routes race during the first open', async () => {
    const fake = fakeContext({ openDelayMs: 20 })
    const dispose = await integrateNetwork(fake.ctx, {
      readConfig: () => ({ ...enabled, enabled: false }),
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    const route = fake.routes.get(NETWORK_WORKSPACES_ROUTE)!
    const [first, second] = await Promise.all([invokeRoute(route), invokeRoute(route)])
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(fake.opens()).toBe(1)
    await dispose()
    expect(fake.closes()).toBe(1)
  })

  it('registers only the fixed control tools and leaves non-dev-kit host tools untouched', async () => {
    const port = await freePort()
    const execute = () => Promise.resolve({ isError: false, value: null, content: [] })
    const existingTools = [
      {
        name: 'bash',
        description: 'shell',
        parameters: { type: 'object', properties: { cmd: { type: 'string' } } },
        execute,
      },
      { name: 'cua', description: 'computer use', parameters: { type: 'object' }, execute },
    ]
    const before = existingTools.map((tool) => ({ ...tool, parameters: { ...tool.parameters } }))
    const fake = fakeContext({ existingTools })
    const dispose = await integrateNetwork(fake.ctx, {
      readConfig: () => ({ ...enabled, gatewayPort: port }),
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    expect([...fake.registered].sort()).toEqual(
      [
        NETWORK_STATE_TOOL,
        SWITCH_MACHINE_TOOL,
        NODE_TOOLS_TOOL,
        NODE_CALL_TOOL,
        NODE_GATEWAY_TOOL,
        FORK_SESSION_TOOL,
      ].sort(),
    )
    expect(fake.tools.size).toBe(6)
    expect(existingTools).toEqual(before)
    expect(existingTools[0]!.execute).toBe(before[0]!.execute)
    expect(fake.ctx.tools.getAll()).toBe(existingTools)
    await dispose()
    expect(fake.tools.size).toBe(0)
    expect(existingTools).toEqual(before)
  })

  it('registers the virtual CUA LLM route while mounted and renders remote image/file blocks', async () => {
    const port = await freePort()
    const disposeAdapter = vi.fn()
    const registerAdapter = vi.fn(() => disposeAdapter)
    const fake = fakeContext({ llm: { registerAdapter } })
    const dispose = await integrateNetwork(fake.ctx, {
      readConfig: () => ({ ...enabled, gatewayPort: port }),
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    expect(registerAdapter).toHaveBeenCalledTimes(1)
    const [providers, adapter] = registerAdapter.mock.calls[0] as unknown as [
      string[],
      {
        resolveModel: (provider: string, model: string) => Promise<{ inputModalities?: string[] }>
        listModels: () => Promise<unknown[]>
      },
    ]
    expect(providers).toEqual(['devkit-cua-virtual'])
    await expect(adapter.resolveModel('devkit-cua-virtual', 'screenshot-target')).resolves.toMatchObject({
      inputModalities: ['image'],
    })
    await expect(adapter.listModels()).resolves.toEqual([])

    const nodeCall = fake.tools.get(NODE_CALL_TOOL) as {
      output: { render: (args: unknown, value: unknown) => unknown[] }
      execute: (args: unknown, exec: unknown) => Promise<{ summary: string; content?: unknown }>
    }
    const image = {
      type: 'image' as const,
      attachment: {
        attachmentId: 'local-image',
        mediaType: 'image/png' as const,
        bytes: 3,
        width: 1,
        height: 1,
      },
    }
    const file = {
      type: 'file' as const,
      attachment: { attachmentId: 'local-file', name: 'report.txt', bytes: 4 },
    }
    const content: NodeToolResolvedContentPart[] = [
      { type: 'text', text: 'before' },
      image,
      { type: 'text', text: 'after' },
      file,
    ]
    const callNodeTool = vi.spyOn(NetworkService.prototype, 'callNodeTool').mockResolvedValue({
      nodeId: 'peer-1',
      toolName: 'capture',
      execution: 'proxy',
      catalogVersion: 'catalog-1',
      isError: false,
      value: { ok: true },
      text: 'before\nafter',
      content,
    })
    try {
      const output = await nodeCall.execute(
        { toolName: 'capture', arguments: {} },
        { agent: { session: { id: 's1' } }, callId: 'call-1', signal: new AbortController().signal },
      )
      const summary = JSON.parse(output.summary) as Record<string, unknown>
      expect(summary.text).toBeUndefined()
      expect(summary.value).toEqual({ ok: true })
      expect(output.content).toEqual(content)
      expect(nodeCall.output.render({}, output)).toEqual([
        { type: 'text', text: output.summary },
        { type: 'text', text: 'before' },
        image,
        { type: 'text', text: 'after' },
        file,
      ])
    } finally {
      callNodeTool.mockRestore()
    }

    await dispose()
    expect(disposeAdapter).toHaveBeenCalledTimes(1)
  })

  it('quarantines a corrupted store on mount and logs a warning instead of failing to mount', async () => {
    const port = await freePort()
    const fake = fakeContext({
      stored: {
        dev_kit_network: {
          sessions: { schemaVersion: 3, sessions: { s1: { mode: 'broken', activeNode: 'x', updatedAt: 1 } } },
        },
      },
    })
    const dispose = await integrateNetwork(fake.ctx, {
      readConfig: () => ({ ...enabled, gatewayPort: port }),
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    expect(fake.routes.size).toBe(11)
    expect(fake.warnings.some((line) => line.includes('recovered from a corrupted record'))).toBe(true)
    await dispose()
  })
  it('keeps the runtime down while an enabled config is still incomplete', async () => {
    const port = await freePort()
    const fake = fakeContext()
    const dispose = await integrateNetwork(fake.ctx, {
      readConfig: () => ({ ...enabled, networkId: '', gatewayPort: port }),
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    expect(fake.routes.size).toBe(11)
    expect(fake.tools.size).toBe(6)
    // No gateway must be bound: an incomplete network still mounts the control surface.
    const probe = createServer()
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject)
      probe.listen(port, '127.0.0.1', () => resolve())
    })
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    await dispose()
  })

  it('answers the session control tools and validates their arguments', async () => {
    const port = await freePort()
    const fake = fakeContext()
    const dispose = await integrateNetwork(fake.ctx, {
      readConfig: () => ({ ...enabled, gatewayPort: port }),
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    const exec = { agent: { session: { id: 's1' } }, callId: 'c1', signal: new AbortController().signal }
    const view = vi.spyOn(NetworkService.prototype, 'view').mockReturnValue({
      mode: 'auto',
      activeNode: 'local',
      localNode: 'local',
      sharedWorkspaceId: null,
      nodes: [],
    } as never)
    const brief = vi
      .spyOn(NetworkService.prototype, 'nodeToolBrief')
      .mockResolvedValue({ nodeId: 'n1', preset: { status: 'none' }, tools: [] } as never)
    const switchByAgent = vi
      .spyOn(NetworkService.prototype, 'switchByAgent')
      .mockResolvedValue({ activeNode: 'n1', localNode: 'local' } as never)
    const forkToNode = vi.spyOn(NetworkService.prototype, 'forkToNode').mockResolvedValue({ sessionId: 'new' } as never)
    try {
      const state = fake.tools.get(NETWORK_STATE_TOOL) as {
        execute: (args: unknown, exec: unknown) => Promise<{ summary: string }>
      }
      await expect(state.execute({}, { callId: 'c' })).rejects.toThrow('requires an active Session')
      expect(JSON.parse((await state.execute({}, exec)).summary)).toMatchObject({ mode: 'auto' })
      expect(view).toHaveBeenCalledWith('s1')

      const nodeTools = fake.tools.get(NODE_TOOLS_TOOL) as {
        execute: (args: unknown, exec: unknown) => Promise<{ summary: string }>
      }
      await expect(nodeTools.execute({}, { callId: 'c' })).rejects.toThrow('requires an active Session')
      await expect(nodeTools.execute({ execution: 'bogus' }, exec)).rejects.toThrow('must be one of')
      await expect(nodeTools.execute({ availability: 'bogus' }, exec)).rejects.toThrow('must be one of')
      await nodeTools.execute({ query: '   ', execution: 'proxy', availability: 'ready' }, exec)
      expect(brief).toHaveBeenCalledWith('s1', undefined, { execution: 'proxy', availability: 'ready' })

      const switchTool = fake.tools.get(SWITCH_MACHINE_TOOL) as {
        execute: (args: unknown, exec: unknown) => Promise<{ summary: string }>
      }
      await expect(switchTool.execute({ node: 'n1' }, { callId: 'c' })).rejects.toThrow('requires an active Session')
      const switched = JSON.parse((await switchTool.execute({ node: 'n1' }, exec)).summary) as Record<string, unknown>
      expect(switched).toMatchObject({ activeNode: 'n1', nodeTools: { nodeId: 'n1' } })
      expect(switchByAgent).toHaveBeenCalledWith('s1', 'n1')

      brief.mockRejectedValueOnce(new NetworkError('node-offline'))
      const degraded = JSON.parse((await switchTool.execute({ node: 'n1' }, exec)).summary) as Record<string, unknown>
      expect(degraded).toMatchObject({ nodeToolsError: 'node-offline' })

      const forkTool = fake.tools.get(FORK_SESSION_TOOL) as {
        execute: (args: unknown, exec: unknown) => Promise<{ summary: string }>
      }
      await expect(forkTool.execute({ node: 'n1' }, { callId: 'c' })).rejects.toThrow('requires an active Session')
      await expect(forkTool.execute({ node: '' }, exec)).rejects.toThrow('requires a target node')
      await forkTool.execute({ node: 'n1', atSeq: 3 }, exec)
      expect(forkToNode).toHaveBeenCalledWith('s1', 'n1', 3)
    } finally {
      view.mockRestore()
      brief.mockRestore()
      switchByAgent.mockRestore()
      forkToNode.mockRestore()
    }
    await dispose()
  })
  it('serves the workspace sharing route from a lazily opened store while the network is off', async () => {
    const fake = fakeContext({ workspaceIds: ['w1', 'w2'] })
    const dispose = await integrateNetwork(fake.ctx, {
      readConfig: () => ({ ...enabled, enabled: false }),
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    const route = fake.routes.get(NETWORK_WORKSPACES_ROUTE)!
    const listed = await invokeRoute(route)
    expect(listed.status).toBe(200)
    expect(listed.body).toMatchObject({
      schemaVersion: 1,
      networkEnabled: false,
      workspaces: [],
      sharedIdOptions: [],
    })
    expect(fake.opens()).toBe(1)
    expect((await invokeRoute(route, 'PUT')).status).toBe(405)
    expect((await invokeRoute(route, 'POST', { workspaceId: 'w1', shared: true, extra: 1 })).status).toBe(400)
    expect((await invokeRoute(route, 'POST', { workspaceId: 'missing', shared: true })).status).toBe(404)
    expect((await invokeRoute(route, 'POST', { workspaceId: 'w1', shared: true })).status).toBe(400)
    const sharedId = 'b'.repeat(32)
    const shared = await invokeRoute(route, 'POST', { workspaceId: 'w1', shared: true, sharedId })
    expect(shared.status).toBe(200)
    expect(shared.body).toMatchObject({ workspaces: [{ workspaceId: 'w1', sharedId, linkedNodes: [] }] })
    expect((await invokeRoute(route, 'POST', { workspaceId: 'w2', shared: true, sharedId })).status).toBe(409)
    const unshared = await invokeRoute(route, 'POST', { workspaceId: 'w1', shared: false })
    expect(unshared.status).toBe(200)
    expect(unshared.body).toMatchObject({ workspaces: [] })
    expect(fake.opens()).toBe(1)
    await dispose()
    expect(fake.closes()).toBe(1)
  })

  it('keeps the control surface off when the storage backend is missing or without kv support', async () => {
    const failing = fakeContext({ storageFails: true })
    const disposeFailing = await integrateNetwork(failing.ctx, {
      readConfig: () => ({ ...enabled }),
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    expect([...failing.routes.keys()]).toEqual([NETWORK_WORKSPACES_ROUTE])
    expect(failing.tools.size).toBe(0)
    expect((await invokeRoute(failing.routes.get(NETWORK_WORKSPACES_ROUTE)!)).status).toBe(503)
    await disposeFailing()

    const noKv = fakeContext({ noKv: true })
    const disposeNoKv = await integrateNetwork(noKv.ctx, {
      readConfig: () => ({ ...enabled }),
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    expect([...noKv.routes.keys()]).toEqual([NETWORK_WORKSPACES_ROUTE])
    expect(noKv.tools.size).toBe(0)
    expect((await invokeRoute(noKv.routes.get(NETWORK_WORKSPACES_ROUTE)!)).status).toBe(503)
    await disposeNoKv()
  })

  it('mounts anyway when the virtual CUA route is missing or fails to register', async () => {
    const port = await freePort()
    const missing = fakeContext()
    const disposeMissing = await integrateNetwork(missing.ctx, {
      readConfig: () => ({ ...enabled, gatewayPort: port }),
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    expect(missing.routes.size).toBe(11)
    expect(missing.warnings.some((line) => line.includes('llm service is not available'))).toBe(true)
    await disposeMissing()

    const throwing = fakeContext({
      llm: {
        registerAdapter: () => {
          throw new Error('adapter registry is locked')
        },
      },
    })
    const disposeThrowing = await integrateNetwork(throwing.ctx, {
      readConfig: () => ({ ...enabled, gatewayPort: port }),
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    expect(throwing.routes.size).toBe(11)
    expect(throwing.tools.size).toBe(6)
    expect(throwing.warnings.some((line) => line.includes('virtual CUA LLM route could not be registered'))).toBe(true)
    await disposeThrowing()
  })
})
