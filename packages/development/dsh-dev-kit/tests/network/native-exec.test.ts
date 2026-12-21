import { createServer, connect as netConnect } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ExecHostHandle } from '@deepseek-ai/dsh-exec-host'
import type { ToolDefinition, ToolRegistry } from '@deepseek-ai/dsh-tools'
import {
  createNetworkHostRegistry,
  ExecBridgeServer,
  NetworkExecBridge,
  type NativeExecTransport,
} from '../../src/network/native-exec.js'
import { NetworkService } from '../../src/network/service.js'
import type { NetworkConfig } from '../../src/network/types.js'

const baseConfig: NetworkConfig = {
  enabled: true,
  nodeId: 'win11',
  displayName: 'Win11',
  token: 'secret',
  advertiseUrl: '',
  hubUrl: '',
  execPort: 39871,
  peers: [{ url: 'http://192.168.1.3:3080' }],
}

const dummyStore = {
  getSession: () => undefined,
  setSession: async (_id: string, state: unknown) => state,
  recordCall: async (entry: unknown) => entry,
  listCalls: () => [],
  getForkImport: () => undefined,
  recordForkImport: async (record: unknown) => record,
  removeForkImport: async () => {},
  listSourceForks: () => [],
  recordSourceFork: async (record: unknown) => record,
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const address = probe.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

function tool(host: ToolDefinition['host']): ToolDefinition {
  return {
    name: 'sample',
    description: 'sample',
    parameters: { type: 'object', properties: {} },
    ...(host === undefined ? {} : { host }),
    output: {
      schema: { type: 'object', properties: {} },
      render: () => [],
    },
    execute: async () => ({}),
  } as unknown as ToolDefinition
}

describe('network execution host registry', () => {
  it('routes bound tools to the selected node and leaves non-bound tools untouched', () => {
    const service = {
      localNodeId: 'win11',
      sessionState: () => ({ mode: 'fixed' as const, activeNode: 'mac', updatedAt: 1 }),
      workspaceFor: (_session: string, node: string) => (node === 'mac' ? '/Users/yinhf/work/dsh-lab' : null),
    }
    const registry = createNetworkHostRegistry(service as never)
    const bound = tool('bound')
    const independent = tool('independent')
    const localOnly = tool(undefined)
    let view: Pick<ToolRegistry, 'get' | 'getAll'> | undefined
    registry.include({
      get: (name: string) =>
        name === 'bash' ? bound : name === 'web' ? independent : name === 'switch_machine' ? localOnly : undefined,
      getAll: () => [bound, independent, localOnly],
    } as never)
    view = registry
    const offeredBound = view.get('bash')!
    const offeredIndependent = view.get('web')!
    const offeredLocalOnly = view.get('switch_machine')!
    expect(offeredBound).not.toBe(bound)
    expect(offeredBound.origin).toBe(bound)
    expect(offeredIndependent).toBe(independent)
    expect(offeredLocalOnly).toBe(localOnly)
    expect(offeredLocalOnly.resolveHost).toBeUndefined()
    expect(offeredBound.resolveHost?.({}, { agent: { session: { id: 's1' } } } as never)).toEqual({
      id: 'mac',
      cwd: '/Users/yinhf/work/dsh-lab',
    })
    expect(view.getAll().map((definition) => definition.name)).toEqual(['sample', 'sample', 'sample'])
  })

  it('returns local for the local node and fails workspace tools without a shared workspace match', () => {
    let node = 'win11'
    const service = {
      localNodeId: 'win11',
      sessionState: () => ({ mode: 'auto' as const, activeNode: node, updatedAt: 1 }),
      workspaceFor: () => (node === 'mac' ? null : '/home/yinhf/work/dsh-lab'),
    }
    const registry = createNetworkHostRegistry(service as never)
    registry.include({ get: () => tool('bound'), getAll: () => [tool('bound')] } as never)
    const definition = registry.get('bash')!
    const exec = { agent: { session: { id: 's1' } } } as never
    expect(definition.resolveHost?.({}, exec)).toBeUndefined()
    node = 'mac'
    expect(() => definition.resolveHost?.({}, exec)).toThrow(/shared workspace/i)
  })
})

describe('authenticated exec host bridge', () => {
  it('rejects a wrong shared token and echoes through an authenticated channel', async () => {
    const port = await freePort()
    const config = {
      ...baseConfig,
      execPort: port,
      peers: [{ url: 'http://127.0.0.1:3080' }],
    }
    let online = true
    const service = new NetworkService({} as Context, {
      readConfig: () => config,
      store: dummyStore as never,
      fetch: (async () =>
        online
          ? new Response(
              JSON.stringify({
                schemaVersion: 1,
                ok: true,
                nodeId: 'mac',
                displayName: 'MacBook',
                workspaces: [],
                protocolVersion: 2,
                pluginVersion: '0.4.3',
                capabilities: [
                  'health',
                  'directory',
                  'rpc.ping',
                  'tools.catalog',
                  'fork.import',
                  'diagnostics',
                  'events',
                ],
              }),
              { status: 200 },
            )
          : new Response('down', { status: 503 })) as typeof globalThis.fetch,
    })
    await service.refreshHealth()
    const transports = new Map<string, NativeExecTransport>()
    const registrations: string[] = []
    const fakeRegistry = {
      handle: (value: string) => value as unknown as ExecHostHandle,
      register: (info: { handle: ExecHostHandle; displayName: string }, transport: NativeExecTransport) => {
        const id = String(info.handle)
        transports.set(id, transport)
        registrations.push(id)
        return () => {
          transports.delete(id)
          registrations.splice(registrations.indexOf(id), 1)
        }
      },
      list: () => [],
    }
    const bridge = new NetworkExecBridge({} as Context, service, {
      loadRegistry: async () => fakeRegistry,
      resolveDaemon: () => ({
        command: process.execPath,
        args: ['-e', 'process.stdin.pipe(process.stdout)'],
      }),
      setHosts: () => () => undefined,
      log: () => undefined,
    })
    cleanups.push(() => bridge.close())
    await bridge.sync()
    expect(registrations).toEqual(['mac'])

    const raw = netConnect({ host: '127.0.0.1', port })
    await new Promise<void>((resolve, reject) => {
      raw.once('connect', () => resolve())
      raw.once('error', reject)
    })
    raw.write(`${JSON.stringify({ magic: 'dev-kit-exec-host/1', token: 'wrong' })}\n`)
    const denial = await new Promise<string>((resolve) => raw.once('data', (chunk) => resolve(chunk.toString('utf8'))))
    expect(JSON.parse(denial)).toMatchObject({ ok: false, error: 'unauthorized' })
    raw.destroy()

    const channel = await transports.get('mac')!.open({ signal: new AbortController().signal, killGraceMs: 1000 })
    const echoed = new Promise<string>((resolve) => {
      channel.input.once('data', (chunk) => resolve(chunk.toString('utf8')))
    })
    channel.output.write('hello-exec-host\n')
    expect(await echoed).toBe('hello-exec-host\n')
    channel.close()

    // An offline peer loses its execution-host registration on the next sync.
    online = false
    await service.refreshHealth()
    await bridge.sync()
    expect(registrations).toEqual([])
  })

  it('closes its listener and unregisters peers on close', async () => {
    const port = await freePort()
    const server = new ExecBridgeServer({
      host: '127.0.0.1',
      port,
      getToken: () => 'token',
      launch: { command: process.execPath, args: ['-e', 'process.stdin.pipe(process.stdout)'] },
      log: () => undefined,
    })
    expect(await server.listen()).toBe(port)
    await server.close()
    await expect(
      new Promise<void>((resolve, reject) => {
        const socket = netConnect({ host: '127.0.0.1', port })
        socket.once('connect', () => {
          socket.destroy()
          reject(new Error('expected refused connection'))
        })
        socket.once('error', () => resolve())
      }),
    ).resolves.toBeUndefined()
  })
  it('retries when the exec-host registry and tool host registry mount late', async () => {
    let registryAvailable = false
    let hostsAvailable = false
    const service = new NetworkService({} as Context, {
      readConfig: () => ({ ...baseConfig, execPort: 39871 }),
      store: dummyStore as never,
      fetch: (async () =>
        new Response(
          JSON.stringify({
            schemaVersion: 1,
            ok: true,
            nodeId: 'mac',
            displayName: 'MacBook',
            workspaces: [],
            protocolVersion: 2,
            pluginVersion: '0.4.3',
            capabilities: ['health', 'directory', 'rpc.ping', 'tools.catalog', 'fork.import', 'diagnostics', 'events'],
          }),
          { status: 200 },
        )) as typeof globalThis.fetch,
    })
    await service.refreshHealth()
    const registrations: string[] = []
    const fakeRegistry = {
      handle: (value: string) => value as unknown as ExecHostHandle,
      register: (info: { handle: ExecHostHandle }) => {
        const id = String(info.handle)
        registrations.push(id)
        return () => {
          registrations.splice(registrations.indexOf(id), 1)
        }
      },
      list: () => [],
    }
    const logs: string[] = []
    const context = {
      tools: {
        get setHosts() {
          return hostsAvailable ? () => () => undefined : undefined
        },
      },
    } as unknown as Context
    const bridge = new NetworkExecBridge(context, service, {
      loadRegistry: async () => (registryAvailable ? fakeRegistry : undefined),
      resolveDaemon: () => undefined,
      retryMs: 10,
      log: (message) => logs.push(message),
    })
    cleanups.push(() => bridge.close())
    await bridge.sync()
    expect(bridge.diagnostics()).toMatchObject({
      available: false,
      registeredIds: [],
      lastError: 'registry-unavailable',
      retryScheduled: true,
    })

    registryAvailable = true
    await vi.waitFor(() =>
      expect(bridge.diagnostics()).toMatchObject({
        lastError: 'tool-registry-unavailable',
        retryScheduled: true,
      }),
    )
    expect(registrations).toEqual([])

    hostsAvailable = true
    await vi.waitFor(
      () =>
        expect(bridge.diagnostics()).toMatchObject({
          available: true,
          registeredIds: ['mac'],
          lastError: null,
          retryScheduled: false,
        }),
      { timeout: 1000 },
    )
    expect(registrations).toEqual(['mac'])
    expect(logs.filter((line) => line.includes('unavailable: @deepseek-ai/dsh-exec-host'))).toHaveLength(1)
  })
})
