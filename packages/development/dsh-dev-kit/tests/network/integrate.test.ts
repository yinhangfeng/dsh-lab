import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  FORK_SESSION_TOOL,
  integrateNetwork,
  NETWORK_STATE_TOOL,
  SWITCH_MACHINE_TOOL,
} from '../../src/network/index.js'
import {
  NETWORK_DIRECTORY_ROUTE,
  NETWORK_FORK_ROUTE,
  NETWORK_HEALTH_ROUTE,
  NETWORK_WORKSPACES_ROUTE,
  NETWORK_RPC_ROUTE,
  NETWORK_STATE_ROUTE,
  type NetworkConfig,
} from '../../src/network/types.js'

function fakeContext() {
  const routes = new Map<string, unknown>()
  const tools = new Map<string, unknown>()
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const releases: Array<() => void> = []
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
      register: (definition: { path: string }) => {
        routes.set(definition.path, definition)
        return () => {
          routes.delete(definition.path)
        }
      },
    },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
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
            open: async () => {
              opens += 1
              return {
                loadAll: async () => ({ tables: {} }),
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
    opens: () => opens,
    closes: () => closes,
    emit: (name: string, ...args: unknown[]) => {
      for (const listener of listeners.get(name) ?? []) listener(...args)
    },
  }
}

const enabled: NetworkConfig = {
  enabled: true,
  nodeId: 'win11',
  displayName: 'Win11 WSL',
  token: 'secret',
  advertiseUrl: '',
  hubUrl: '',
  peers: [],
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
    let current: NetworkConfig = enabled
    const fake = fakeContext()
    const dispose = await integrateNetwork(fake.ctx, {
      readConfig: () => current,
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    expect(fake.opens()).toBe(2)
    expect([...fake.routes.keys()].sort()).toEqual(
      [
        NETWORK_DIRECTORY_ROUTE,
        NETWORK_FORK_ROUTE,
        NETWORK_HEALTH_ROUTE,
        NETWORK_RPC_ROUTE,
        NETWORK_STATE_ROUTE,
        NETWORK_WORKSPACES_ROUTE,
      ].sort(),
    )
    expect(fake.tools.has(NETWORK_STATE_TOOL)).toBe(true)
    expect(fake.tools.has(SWITCH_MACHINE_TOOL)).toBe(true)
    expect(fake.tools.has(FORK_SESSION_TOOL)).toBe(true)

    current = { ...enabled, enabled: false }
    fake.emit('loader/volatile-update', [['network']])
    await vi.waitFor(() => expect(fake.routes.size).toBe(1))
    expect(fake.routes.has(NETWORK_WORKSPACES_ROUTE)).toBe(true)
    expect(fake.tools.has(NETWORK_STATE_TOOL)).toBe(false)
    expect(fake.tools.has(SWITCH_MACHINE_TOOL)).toBe(false)
    expect(fake.closes()).toBe(1)

    current = enabled
    fake.emit('loader/volatile-update', [['network', 'peers']])
    await vi.waitFor(() => expect(fake.routes.size).toBe(6))
    expect(fake.opens()).toBe(3)
    expect(fake.tools.has(NETWORK_STATE_TOOL)).toBe(true)
    expect(fake.tools.has(SWITCH_MACHINE_TOOL)).toBe(true)
    expect(fake.tools.has(FORK_SESSION_TOOL)).toBe(true)

    await dispose()
    expect(fake.routes.size).toBe(0)
    expect(fake.closes()).toBe(3)
  })
})
