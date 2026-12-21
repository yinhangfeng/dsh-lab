import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import type { Writable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ExecHostHandle } from '@deepseek-ai/dsh-exec-host'
import type { ToolDefinition, ToolRegistry } from '@deepseek-ai/dsh-tools'
import {
  createNetworkHostRegistry,
  NetworkExecBridge,
  openExecChannel,
  resolveDshPackage,
  type NativeExecTransport,
} from '../../src/network/native-exec.js'
import { NetworkService } from '../../src/network/service.js'
import { NETWORK_EXEC_ROUTE, type NetworkConfig } from '../../src/network/types.js'

const TOKEN = '0123456789abcdef0123456789abcdef'
const CAPS = [
  'health',
  'directory',
  'rpc.ping',
  'tools.catalog',
  'fork.import',
  'exec.upgrade',
  'relay.control',
  'relay.data',
  'relay.forward',
]

const baseConfig: NetworkConfig = {
  enabled: true,
  nodeId: 'win11',
  displayName: 'Win11',
  token: TOKEN,
  advertiseUrl: '',
  hubUrl: '',
  bindHost: '127.0.0.1',
  port: 39871,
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
  const probe = createNetServer()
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

function healthResponse(): Response {
  return new Response(
    JSON.stringify({
      schemaVersion: 3,
      ok: true,
      nodeId: 'mac',
      displayName: 'MacBook',
      workspaces: [],
      protocolVersion: 4,
      pluginVersion: '0.4.3',
      capabilities: CAPS,
    }),
    { status: 200 },
  )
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
  it('upgrades over HTTP, rejects bad auth/upgrade, preserves head output and unregisters offline peers', async () => {
    const port = await freePort()
    const origin = `http://127.0.0.1:${port}`
    const config = {
      ...baseConfig,
      port,
      advertiseUrl: 'http://192.0.2.20:39871',
      peers: [{ url: origin }],
    }
    let online = true
    const service = new NetworkService({} as Context, {
      readConfig: () => config,
      store: dummyStore as never,
      fetch: (async () =>
        online ? healthResponse() : new Response('down', { status: 503 })) as typeof globalThis.fetch,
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
        args: ['-e', "process.stdout.write('ready-banner\\n'); process.stdin.pipe(process.stdout)"],
      }),
      setHosts: () => () => undefined,
      log: () => undefined,
    })
    cleanups.push(() => bridge.close())
    await bridge.sync()
    expect(registrations).toEqual(['mac'])

    const server: Server = createServer((_request, response) => {
      response.writeHead(426)
      response.end()
    })
    server.on('upgrade', (request, socket, head) => bridge.handleUpgrade(request, socket, head))
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))

    const plain = await fetch(`${origin}${NETWORK_EXEC_ROUTE}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    })
    expect(plain.status).toBe(426)

    await expect(
      openExecChannel(origin, 'ffffffffffffffffffffffffffffffff', new AbortController().signal),
    ).rejects.toThrow()

    const aborter = new AbortController()
    const channel = await transports.get('mac')!.open({ signal: aborter.signal, killGraceMs: 1000 })
    cleanups.push(() => channel.close())
    let output = ''
    const waitFor = (needle: string): Promise<void> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ${needle}: ${output}`)), 5000)
        const onData = (chunk: Buffer | string): void => {
          output += chunk.toString()
          if (output.includes(needle)) {
            clearTimeout(timer)
            channel.output.off('data', onData)
            resolve()
          }
        }
        channel.output.on('data', onData)
        onData('')
      })
    await waitFor('ready-banner')
    const echo = waitFor('hello-exec-host')
    channel.output.write('')
    ;(channel.input as unknown as Writable).write('hello-exec-host\n')
    await echo
    expect(output).toContain('hello-exec-host')

    // An offline peer loses its execution-host registration on the next sync.
    online = false
    await service.refreshHealth()
    await bridge.sync()
    expect(registrations).toEqual([])
    await bridge.close()
    expect(registrations).toEqual([])
    await service.dispose()
  })

  it('caps concurrent authenticated exec upgrade connections and frees a slot after close', async () => {
    const port = await freePort()
    const origin = `http://127.0.0.1:${port}`
    const service = new NetworkService({} as Context, {
      readConfig: () => ({ ...baseConfig, port, peers: [] }),
      store: dummyStore as never,
      fetch: (async () => healthResponse()) as typeof globalThis.fetch,
    })
    const fakeRegistry = {
      handle: (value: string) => value as unknown as ExecHostHandle,
      register: () => () => undefined,
      list: () => [],
    }
    const bridge = new NetworkExecBridge({} as Context, service, {
      loadRegistry: async () => fakeRegistry,
      resolveDaemon: () => ({
        command: process.execPath,
        args: ['-e', "process.stdout.write('ready-banner\\n'); process.stdin.pipe(process.stdout)"],
      }),
      setHosts: () => () => undefined,
      maxExecConnections: 1,
      log: () => undefined,
    })
    cleanups.push(() => bridge.close())
    await bridge.sync()
    const server: Server = createServer((_request, response) => {
      response.writeHead(426)
      response.end()
    })
    server.on('upgrade', (request, socket, head) => bridge.handleUpgrade(request, socket, head))
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.()
          server.close(() => resolve())
        }),
    )

    const first = await openExecChannel(origin, TOKEN, new AbortController().signal)
    cleanups.push(() => first.close())
    await expect(openExecChannel(origin, TOKEN, new AbortController().signal)).rejects.toThrow(/HTTP 503/)
    first.close()
    await new Promise((resolve) => setTimeout(resolve, 50))
    const third = await openExecChannel(origin, TOKEN, new AbortController().signal)
    cleanups.push(() => third.close())
    await service.dispose()
  })

  it('retries when the exec-host registry and tool host registry mount late', async () => {
    let registryAvailable = false
    let hostsAvailable = false
    let daemonAvailable = false
    const service = new NetworkService({} as Context, {
      readConfig: () => baseConfig,
      store: dummyStore as never,
      fetch: (async () => healthResponse()) as typeof globalThis.fetch,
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
      resolveDaemon: () => (daemonAvailable ? { command: process.execPath, args: ['-e', ''] } : undefined),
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
    await vi.waitFor(() =>
      expect(bridge.diagnostics()).toMatchObject({
        lastError: 'daemon-unavailable',
        retryScheduled: true,
      }),
    )
    daemonAvailable = true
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
    await service.dispose()
  })

  it('resolves DSH package exports through symlinked install paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dev-kit-resolve-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const real = join(root, 'real-install')
    await mkdir(join(real, 'node_modules', 'dev-kit-test-pkg'), { recursive: true })
    await writeFile(join(real, 'package.json'), JSON.stringify({ name: 'root', private: true }))
    await writeFile(
      join(real, 'node_modules', 'dev-kit-test-pkg', 'package.json'),
      JSON.stringify({ name: 'dev-kit-test-pkg', version: '1.0.0', main: 'index.js' }),
    )
    await writeFile(join(real, 'node_modules', 'dev-kit-test-pkg', 'index.js'), 'module.exports = 1\n')
    const link = join(root, 'linked-install')
    await symlink(real, link)
    const previous = process.env.DSH_INSTALL_PATH
    process.env.DSH_INSTALL_PATH = link
    try {
      const resolved = resolveDshPackage('dev-kit-test-pkg')
      expect(resolved).toBeDefined()
      expect(resolved).toContain('real-install')
      expect(resolved).toContain('dev-kit-test-pkg')
    } finally {
      if (previous === undefined) delete process.env.DSH_INSTALL_PATH
      else process.env.DSH_INSTALL_PATH = previous
    }
  })
})
