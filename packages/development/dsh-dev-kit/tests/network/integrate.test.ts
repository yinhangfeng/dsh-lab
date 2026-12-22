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
import {
  NETWORK_DIAGNOSTICS_ROUTE,
  NETWORK_EVENTS_ROUTE,
  NETWORK_FORK_PULL_ROUTE,
  NETWORK_FORK_ROUTE,
  NETWORK_GATEWAY_MEMBERS_ROUTE,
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

function fakeContext(options: { openDelayMs?: number; stored?: Record<string, Record<string, unknown>> } = {}) {
  const routes = new Map<string, { handler: (request: unknown, response: unknown) => Promise<void> }>()
  const tools = new Map<string, unknown>()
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
        return () => {
          tools.delete(definition.name)
        }
      },
      getAll: () => [],
    },
    sessions: { get: () => undefined },
    storage: {
      backend: {
        get: () => ({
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
        }),
      },
    },
  } as unknown as Context
  return {
    ctx,
    routes,
    tools,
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
): Promise<{ status: number; body: Record<string, unknown> | undefined }> {
  return new Promise((resolve) => {
    const request = { method, headers: {}, url: '' }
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
  displayName: 'Win11 WSL',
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
      execute: (args: unknown, exec: unknown) => Promise<unknown>
    }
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
    expect(fake.tools.has(NETWORK_STATE_TOOL)).toBe(false)
    expect(fake.tools.has(SWITCH_MACHINE_TOOL)).toBe(false)
    expect(fake.closes()).toBe(1)

    current = { ...enabled, gatewayPort: port }
    fake.emit('loader/volatile-update', [['network', 'peers']])
    await vi.waitFor(() => expect(fake.routes.size).toBe(9))
    expect(fake.opens()).toBe(3)
    expect(fake.tools.has(NETWORK_STATE_TOOL)).toBe(true)
    expect(fake.tools.has(SWITCH_MACHINE_TOOL)).toBe(true)
    expect(fake.tools.has(FORK_SESSION_TOOL)).toBe(true)
    expect(fake.tools.has(NODE_TOOLS_TOOL)).toBe(true)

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

  it('quarantines a corrupted store on mount and logs a warning instead of failing to mount', async () => {
    const port = await freePort()
    const fake = fakeContext({
      stored: {
        dev_kit_network: {
          sessions: { schemaVersion: 2, sessions: { s1: { mode: 'broken', activeNode: 'x', updatedAt: 1 } } },
        },
      },
    })
    const dispose = await integrateNetwork(fake.ctx, {
      readConfig: () => ({ ...enabled, gatewayPort: port }),
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    expect(fake.routes.size).toBe(9)
    expect(fake.warnings.some((line) => line.includes('recovered from a corrupted record'))).toBe(true)
    await dispose()
  })
})
