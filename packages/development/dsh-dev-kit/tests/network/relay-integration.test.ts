import { mkdtemp, rm } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Duplex, Writable } from 'node:stream'
import type { IncomingMessage } from 'node:http'
import { PeerListener } from '../../src/network/listener.js'
import { openExecChannel } from '../../src/network/native-exec.js'
import { RelayClient } from '../../src/network/relay-client.js'
import { RelayHub } from '../../src/network/relay-hub.js'
import { NetworkService, type WorkspaceRegistryEntry } from '../../src/network/service.js'
import { NETWORK_PLUGIN_VERSION } from '../../src/network/version.js'
import type { WorkspaceShareProvider } from '../../src/network/workspace-shares.js'
import type { NetworkConfig } from '../../src/network/types.js'

const TOKEN = '0123456789abcdef0123456789abcdef'

function memoryStore() {
  const sessions = new Map<string, { mode: 'auto' | 'fixed'; activeNode: string; updatedAt: number }>()
  const calls: Array<Record<string, unknown>> = []
  return {
    getSession: (sessionId: string) => sessions.get(sessionId),
    setSession: async (sessionId: string, state: { mode: 'auto' | 'fixed'; activeNode: string; updatedAt: number }) => {
      sessions.set(sessionId, state)
      return state
    },
    recordCall: async (entry: Record<string, unknown>) => {
      calls.push(entry)
      return entry
    },
    listCalls: (sessionId: string) => calls.filter((call) => call.sessionId === sessionId),
    getForkImport: () => undefined,
    recordForkImport: async (record: unknown) => record,
    removeForkImport: async () => {},
    listSourceForks: () => [],
    recordSourceFork: async (record: unknown) => record,
  }
}

function shareProvider(entries: Record<string, string>): WorkspaceShareProvider {
  const records = Object.entries(entries).map(([workspaceId, sharedId]) => ({ workspaceId, sharedId }))
  return {
    list: () => records,
    sharedIdFor: (workspaceId) => entries[workspaceId],
    hasSharedId: (sharedId, exceptWorkspaceId) =>
      records.some((record) => record.sharedId === sharedId && record.workspaceId !== exceptWorkspaceId),
    subscribe: () => () => {},
  }
}

function nodeContext(options: {
  workspaces: WorkspaceRegistryEntry[]
  cwd: string
  agents?: unknown
  sessionQuery?: unknown
}): Context {
  const registry = { list: () => options.workspaces }
  return {
    get: (name: string) => (name === 'workspaceRegistry' ? registry : undefined),
    workspaceRegistry: registry,
    sessions: { get: () => ({ header: { cwd: options.cwd } }) },
    sessionQuery: options.sessionQuery,
    agents: options.agents,
    tools: { getAll: () => [] },
  } as unknown as Context
}

async function freePort(): Promise<number> {
  const probe = createNetServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const address = probe.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

async function waitUntil<T>(probe: () => T | undefined | false, timeoutMs = 5_000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = probe()
    if (value !== undefined && value !== false) return value
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

describe('two-instance relay integration', () => {
  it('probes, forks, runs exec and updates heartbeat when the node advertise URL changes while unreachable directly', async () => {
    const rootHub = await mkdtemp(join(tmpdir(), 'dev-kit-relay-hub-'))
    const rootNode = await mkdtemp(join(tmpdir(), 'dev-kit-relay-node-'))
    cleanups.push(() => rm(rootHub, { recursive: true, force: true }))
    cleanups.push(() => rm(rootNode, { recursive: true, force: true }))

    const hubPort = await freePort()
    const nodePort = await freePort()
    const nodeId = 'node-node'
    const hubConfig: NetworkConfig = {
      enabled: true,
      nodeId: 'hub-node',
      displayName: 'Hub Node',
      token: TOKEN,
      advertiseUrl: 'http://192.0.2.20:39871',
      hubUrl: '',
      bindHost: '127.0.0.1',
      port: hubPort,
      peers: [],
    }
    let nodeIp = '192.0.2.99'
    const nodeConfig: NetworkConfig = {
      enabled: true,
      nodeId,
      displayName: 'Node Node',
      token: TOKEN,
      advertiseUrl: '',
      hubUrl: `http://127.0.0.1:${hubPort}`,
      bindHost: '0.0.0.0',
      port: nodePort,
      peers: [],
    }

    const events = [
      { seq: 0, type: 'turn/start', time: 1, data: {} },
      { seq: 1, type: 'turn/end', time: 2, data: {} },
    ] as never[]
    const created: Array<{ sessionId: string; meta: { cwd: string }; inheritedEventCount: number; seed: unknown[] }> =
      []
    const nodeService = new NetworkService(
      nodeContext({
        workspaces: [{ id: 'ws-node', path: rootNode, title: 'dsh-lab' }],
        cwd: rootNode,
        agents: {
          create: async (options: (typeof created)[number]) => {
            created.push(options)
            return { agent: { session: { id: 'child-node' } }, dispose: async () => {} }
          },
        },
      }),
      {
        readConfig: () => nodeConfig,
        store: memoryStore() as never,
        workspaceShares: shareProvider({ 'ws-node': 'dsh-lab' }),
        advertiseDeps: {
          networkInterfaces: () => ({}),
          probeUdpSource: async () => nodeIp,
        },
      },
    )

    const hubFetchUrls: string[] = []
    const hubService = new NetworkService(
      nodeContext({
        workspaces: [{ id: 'ws-hub', path: rootHub, title: 'dsh-lab', sessionIds: ['s1'] }],
        cwd: rootHub,
        sessionQuery: { readSession: async () => ({ events, session: { agentPreset: 'coding' } }) },
      }),
      {
        readConfig: () => hubConfig,
        store: memoryStore() as never,
        workspaceShares: shareProvider({ 'ws-hub': 'dsh-lab' }),
        fetch: ((input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          hubFetchUrls.push(url)
          // Simulate an unreachable node advertise URL so direct-first falls back immediately.
          if (url.startsWith('http://192.0.2.')) return Promise.resolve(new Response('unreachable', { status: 503 }))
          return globalThis.fetch(input, init)
        }) as typeof fetch,
      },
    )
    const relayHub = new RelayHub({
      pluginVersion: NETWORK_PLUGIN_VERSION,
      selfNodeId: () => hubService.localNodeId,
      selfDisplayName: () => hubService.config.displayName,
    })
    hubService.setRelayHub(relayHub)
    const hubListener = new PeerListener(hubService, relayHub, {
      port: hubPort,
      bindHost: '127.0.0.1',
    })
    await hubListener.start()
    cleanups.push(() => hubListener.close())
    cleanups.push(() => relayHub.closeAll(1008, 'test-cleanup'))
    cleanups.push(() => hubService.dispose())

    let nodeListener: PeerListener | undefined
    let nodeClient: RelayClient | undefined
    const makeClient = (): RelayClient =>
      new RelayClient({
        pluginVersion: NETWORK_PLUGIN_VERSION,
        enabled: () => nodeConfig.enabled,
        hubUrl: () => nodeConfig.hubUrl,
        token: () => nodeConfig.token,
        nodeId: () => nodeService.localNodeId,
        displayName: () => nodeService.config.displayName,
        advertiseUrl: () => nodeService.effectiveAdvertiseUrl(),
        port: () => nodeConfig.port,
        bindHost: () => nodeConfig.bindHost,
        workspaces: () => nodeService.sharedWorkspaces(),
        heartbeatIntervalMs: 5_000,
        pingIntervalMs: 80,
        pongTimeoutMs: 1_000,
        keepaliveIntervalMs: 20,
        welcomeTimeoutMs: 500,
        dataTimeoutMs: 1_000,
        backoffMs: [20],
      })
    const execHandler = (_request: IncomingMessage, socket: Duplex, head: Buffer): void => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: dev-kit-exec/1\r\nConnection: Upgrade\r\n\r\nREADY:')
      if (head.length > 0) socket.write(`HEAD:${head.toString()}`)
      socket.on('error', () => {})
      socket.on('data', (chunk: Buffer) => {
        socket.write(`ECHO:${chunk.toString()}`)
      })
    }
    const startNode = async (): Promise<void> => {
      nodeListener = new PeerListener(nodeService, undefined, { port: nodePort, bindHost: '0.0.0.0' })
      nodeListener.setExecHandler(execHandler)
      await nodeListener.start()
      await nodeService.refreshAdvertise()
      nodeClient = makeClient()
      nodeService.setRelayClient(nodeClient)
      nodeClient.start()
    }
    cleanups.push(async () => {
      nodeClient?.stop()
      await nodeListener?.close()
      await nodeService.dispose()
    })

    await startNode()
    await nodeService.refreshHealth()
    expect(nodeService.advertiseInfo()).toMatchObject({
      url: `http://192.0.2.99:${nodePort}`,
      source: 'hub-route',
    })
    const registered = await waitUntil(() => {
      const member = relayHub.membersInfo()[0]
      return member !== undefined && nodeClient?.diagnostics().connected ? member : undefined
    })
    expect(registered).toMatchObject({
      nodeId,
      displayName: 'Node Node',
      advertiseUrl: `http://192.0.2.99:${nodePort}`,
      workspaces: [{ sharedId: 'dsh-lab', path: rootNode, title: 'dsh-lab' }],
    })
    expect(nodeClient!.diagnostics()).toMatchObject({ connected: true, lastError: null })

    // Direct is tried first; when the advertise URL is unreachable the hub falls back to relay.
    hubFetchUrls.length = 0
    await hubService.refreshHealth()
    expect(hubFetchUrls).toEqual([
      `http://192.0.2.99:${nodePort}/dev-kit/api/network/health`,
      `${registered.relayOrigin}/dev-kit/api/network/health`,
    ])
    expect(hubService.runtimePeers()).toEqual([
      expect.objectContaining({
        key: `relay:${nodeId}`,
        url: `http://192.0.2.99:${nodePort}`,
        endpointOrigin: registered.relayOrigin,
        transport: 'relay',
        id: nodeId,
        name: 'Node Node',
        status: 'online',
        known: true,
        compatible: true,
      }),
    ])
    expect(hubService.execPeers()).toEqual([{ id: nodeId, name: 'Node Node', origin: registered.relayOrigin }])
    expect(hubService.diagnostics().peers).toEqual([
      expect.objectContaining({
        key: `relay:${nodeId}`,
        source: 'relay',
        transport: 'relay',
        status: 'online',
      }),
    ])

    // The node reaches its hub at config.hubUrl (not the hub's advertise URL) and stays online.
    await nodeService.refreshHealth()
    const nodePeers = nodeService.runtimePeers()
    expect(nodePeers).toEqual([
      expect.objectContaining({
        key: `direct:http://127.0.0.1:${hubPort}`,
        url: 'http://192.0.2.20:39871',
        endpointOrigin: `http://127.0.0.1:${hubPort}`,
        transport: 'direct',
        id: 'hub-node',
        status: 'online',
      }),
    ])

    const forked = await hubService.forkToNode('s1', nodeId)
    expect(forked).toEqual({
      targetNode: nodeId,
      targetSessionId: 'child-node',
      cwd: rootNode,
      atSeq: 1,
    })
    expect(created).toHaveLength(1)

    // An exec HTTP Upgrade also traverses the relay, preserving early bytes from both directions.
    const aborter = new AbortController()
    const channel = await openExecChannel(registered.relayOrigin, TOKEN, aborter.signal)
    cleanups.push(() => channel.close())
    let output = ''
    const waitOutput = (needle: string): Promise<void> =>
      new Promise((resolve, reject) => {
        if (output.includes(needle)) {
          resolve()
          return
        }
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ${needle}: ${output}`)), 5_000)
        const onData = (chunk: Buffer | string): void => {
          output += chunk.toString()
          if (output.includes(needle)) {
            clearTimeout(timer)
            channel.output.off('data', onData)
            resolve()
          }
        }
        channel.output.on('data', onData)
      })
    await waitOutput('READY:')
    const echoed = waitOutput('ECHO:ping\n')
    ;(channel.input as unknown as Writable).write('ping\n')
    await echoed
    expect(output).toContain('READY:ECHO:ping\n')
    channel.close()

    // IP change updates the advertised URL via heartbeat, without touching hub configuration.
    nodeIp = '192.0.2.150'
    const changed = await nodeService.refreshAdvertise()
    expect(changed).toMatchObject({
      url: `http://192.0.2.150:${nodePort}`,
      source: 'hub-route',
    })
    const heartbeat = await waitUntil(() => {
      const member = relayHub.membersInfo()[0]
      return member?.advertiseUrl === `http://192.0.2.150:${nodePort}` ? member : undefined
    })
    expect(heartbeat.relayOrigin).toBe(registered.relayOrigin)
    hubFetchUrls.length = 0
    await hubService.refreshHealth()
    expect(hubFetchUrls).toEqual([
      `http://192.0.2.150:${nodePort}/dev-kit/api/network/health`,
      `${heartbeat.relayOrigin}/dev-kit/api/network/health`,
    ])
    expect(hubService.runtimePeers()).toEqual([
      expect.objectContaining({
        key: `relay:${nodeId}`,
        url: `http://192.0.2.150:${nodePort}`,
        endpointOrigin: heartbeat.relayOrigin,
        transport: 'relay',
        status: 'online',
      }),
    ])

    // Restarting the node runtime drops the relay member and reconnects cleanly.
    nodeClient!.stop()
    await nodeListener!.close()
    await waitUntil(() => (relayHub.membersInfo().length === 0 ? true : undefined))
    await hubService.refreshHealth()
    expect(hubService.runtimePeers()).toEqual([])
    expect(hubService.diagnostics().peers).toEqual([])

    await startNode()
    const reconnected = await waitUntil(() => {
      const member = relayHub.membersInfo()[0]
      return member !== undefined && nodeClient?.diagnostics().connected ? member : undefined
    })
    expect(reconnected.nodeId).toBe(nodeId)
    expect(reconnected.advertiseUrl).toBe(`http://192.0.2.150:${nodePort}`)
    hubFetchUrls.length = 0
    await hubService.refreshHealth()
    expect(hubFetchUrls).toEqual([
      `http://192.0.2.150:${nodePort}/dev-kit/api/network/health`,
      `${reconnected.relayOrigin}/dev-kit/api/network/health`,
    ])
    expect(hubService.runtimePeers()).toEqual([
      expect.objectContaining({
        key: `relay:${nodeId}`,
        transport: 'relay',
        status: 'online',
      }),
    ])
  })

  it('relays leaf-to-leaf health, RPC fork and exec through the hub after direct probing fails', async () => {
    const rootHub = await mkdtemp(join(tmpdir(), 'dev-kit-leaf-hub-'))
    const rootA = await mkdtemp(join(tmpdir(), 'dev-kit-leaf-a-'))
    const rootB = await mkdtemp(join(tmpdir(), 'dev-kit-leaf-b-'))
    cleanups.push(() => rm(rootHub, { recursive: true, force: true }))
    cleanups.push(() => rm(rootA, { recursive: true, force: true }))
    cleanups.push(() => rm(rootB, { recursive: true, force: true }))

    const hubPort = await freePort()
    const leafAPort = await freePort()
    const leafBPort = await freePort()
    const hubConfig: NetworkConfig = {
      enabled: true,
      nodeId: 'hub-node',
      displayName: 'Hub Node',
      token: TOKEN,
      advertiseUrl: 'http://192.0.2.20:39871',
      hubUrl: '',
      bindHost: '127.0.0.1',
      port: hubPort,
      peers: [],
    }
    const leafAConfig: NetworkConfig = {
      enabled: true,
      nodeId: 'leaf-a',
      displayName: 'Leaf A',
      token: TOKEN,
      advertiseUrl: '',
      hubUrl: `http://127.0.0.1:${hubPort}`,
      bindHost: '0.0.0.0',
      port: leafAPort,
      peers: [],
    }
    const leafBConfig: NetworkConfig = {
      enabled: true,
      nodeId: 'leaf-b',
      displayName: 'Leaf B',
      token: TOKEN,
      advertiseUrl: '',
      hubUrl: `http://127.0.0.1:${hubPort}`,
      bindHost: '0.0.0.0',
      port: leafBPort,
      peers: [],
    }

    const sourceEvents = [
      { seq: 0, type: 'turn/start', time: 1, data: {} },
      { seq: 1, type: 'turn/end', time: 2, data: {} },
    ] as never[]
    const createdB: Array<{ sessionId: string; meta: { cwd: string }; inheritedEventCount: number; seed: unknown[] }> =
      []

    const hubService = new NetworkService(
      nodeContext({ workspaces: [{ id: 'ws-hub', path: rootHub, title: 'Hub' }], cwd: rootHub }),
      {
        readConfig: () => hubConfig,
        store: memoryStore() as never,
        workspaceShares: shareProvider({}),
      },
    )
    const aCalls: string[] = []
    const bCalls: string[] = []
    const leafAService = new NetworkService(
      nodeContext({
        workspaces: [{ id: 'ws-a', path: rootA, title: 'dsh-lab', sessionIds: ['s1'] }],
        cwd: rootA,
        sessionQuery: { readSession: async () => ({ events: sourceEvents, session: { agentPreset: 'coding' } }) },
      }),
      {
        readConfig: () => leafAConfig,
        store: memoryStore() as never,
        workspaceShares: shareProvider({ 'ws-a': 'dsh-lab' }),
        advertiseDeps: {
          networkInterfaces: () => ({}),
          probeUdpSource: async () => '192.0.2.101',
        },
        fetch: ((input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          aCalls.push(url)
          // Neither leaf can reach the other leaf's reported LAN address directly.
          if (url.startsWith('http://192.0.2.')) return Promise.resolve(new Response('unreachable', { status: 503 }))
          return globalThis.fetch(input, init)
        }) as typeof fetch,
      },
    )
    const leafBService = new NetworkService(
      nodeContext({
        workspaces: [{ id: 'ws-b', path: rootB, title: 'dsh-lab' }],
        cwd: rootB,
        agents: {
          create: async (options: (typeof createdB)[number]) => {
            createdB.push(options)
            return { agent: { session: { id: 'child-b' } }, dispose: async () => {} }
          },
        },
      }),
      {
        readConfig: () => leafBConfig,
        store: memoryStore() as never,
        workspaceShares: shareProvider({ 'ws-b': 'dsh-lab' }),
        advertiseDeps: {
          networkInterfaces: () => ({}),
          probeUdpSource: async () => '192.0.2.102',
        },
        fetch: ((input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          bCalls.push(url)
          if (url.startsWith('http://192.0.2.')) return Promise.resolve(new Response('unreachable', { status: 503 }))
          return globalThis.fetch(input, init)
        }) as typeof fetch,
      },
    )

    const relayHub = new RelayHub({
      pluginVersion: NETWORK_PLUGIN_VERSION,
      selfNodeId: () => hubService.localNodeId,
      selfDisplayName: () => hubService.config.displayName,
    })
    hubService.setRelayHub(relayHub)
    const hubListener = new PeerListener(hubService, relayHub, { port: hubPort, bindHost: '127.0.0.1' })
    await hubListener.start()

    const execHandler = (_request: IncomingMessage, socket: Duplex, head: Buffer): void => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: dev-kit-exec/1\r\nConnection: Upgrade\r\n\r\nREADY:')
      if (head.length > 0) socket.write(`HEAD:${head.toString()}`)
      socket.on('error', () => {})
      socket.on('data', (chunk: Buffer) => {
        socket.write(`ECHO:${chunk.toString()}`)
      })
    }
    const aListener = new PeerListener(leafAService, undefined, { port: leafAPort, bindHost: '0.0.0.0' })
    const bListener = new PeerListener(leafBService, undefined, { port: leafBPort, bindHost: '0.0.0.0' })
    bListener.setExecHandler(execHandler)

    const makeClient = (service: NetworkService, config: NetworkConfig): RelayClient =>
      new RelayClient({
        pluginVersion: NETWORK_PLUGIN_VERSION,
        enabled: () => config.enabled,
        hubUrl: () => config.hubUrl,
        token: () => config.token,
        nodeId: () => service.localNodeId,
        displayName: () => service.config.displayName,
        advertiseUrl: () => service.effectiveAdvertiseUrl(),
        port: () => config.port,
        bindHost: () => config.bindHost,
        workspaces: () => service.sharedWorkspaces(),
        heartbeatIntervalMs: 5_000,
        pingIntervalMs: 80,
        pongTimeoutMs: 1_000,
        keepaliveIntervalMs: 20,
        welcomeTimeoutMs: 500,
        dataTimeoutMs: 1_000,
        backoffMs: [20],
      })
    await aListener.start()
    await bListener.start()
    await leafAService.refreshAdvertise()
    await leafBService.refreshAdvertise()
    const aClient = makeClient(leafAService, leafAConfig)
    const bClient = makeClient(leafBService, leafBConfig)
    leafAService.setRelayClient(aClient)
    leafBService.setRelayClient(bClient)
    aClient.start()
    bClient.start()
    cleanups.push(async () => {
      aClient.stop()
      bClient.stop()
      await relayHub.closeAll(1008, 'test-cleanup')
      await aListener.close()
      await bListener.close()
      await hubListener.close()
      await leafAService.dispose()
      await leafBService.dispose()
      await hubService.dispose()
    })

    await waitUntil(() => {
      const members = relayHub.membersInfo()
      return members.length === 2 &&
        members.some((member) => member.nodeId === 'leaf-a') &&
        members.some((member) => member.nodeId === 'leaf-b') &&
        aClient.diagnostics().connected &&
        bClient.diagnostics().connected
        ? members
        : undefined
    })
    expect(leafAService.effectiveAdvertiseUrl()).toBe(`http://192.0.2.101:${leafAPort}`)

    await leafAService.refreshHealth()
    const bPeer = await waitUntil(() => {
      const peer = leafAService.runtimePeers().find((item) => item.id === 'leaf-b')
      return peer?.status === 'online' ? peer : undefined
    })
    expect(bPeer).toMatchObject({
      key: 'relay:leaf-b',
      url: `http://192.0.2.102:${leafBPort}`,
      transport: 'relay',
      status: 'online',
      known: true,
      compatible: true,
      workspaces: [{ sharedId: 'dsh-lab', path: rootB, title: 'dsh-lab' }],
    })
    const bRelayOrigin = bPeer.endpointOrigin
    expect(bRelayOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(leafAService.execPeers()).toEqual(
      expect.arrayContaining([{ id: 'leaf-b', name: 'Leaf B', origin: bRelayOrigin }]),
    )
    expect(leafAService.diagnostics().peers).toContainEqual(
      expect.objectContaining({
        key: 'relay:leaf-b',
        url: `http://192.0.2.102:${leafBPort}`,
        source: 'relay',
        transport: 'relay',
        status: 'online',
      }),
    )
    const directBHealth = `http://192.0.2.102:${leafBPort}/dev-kit/api/network/health`
    const relayBHealth = `${bRelayOrigin}/dev-kit/api/network/health`
    expect(aCalls).toContain(directBHealth)
    expect(aCalls).toContain(relayBHealth)
    expect(aCalls.indexOf(directBHealth)).toBeLessThan(aCalls.indexOf(relayBHealth))

    const forked = await leafAService.forkToNode('s1', 'leaf-b')
    expect(forked).toEqual({
      targetNode: 'leaf-b',
      targetSessionId: 'child-b',
      cwd: rootB,
      atSeq: 1,
    })
    expect(createdB).toHaveLength(1)
    expect(aCalls).toContain(`${bRelayOrigin}/dev-kit/api/network/rpc`)

    const aborter = new AbortController()
    const channel = await openExecChannel(bRelayOrigin, TOKEN, aborter.signal)
    cleanups.push(() => channel.close())
    let output = ''
    const waitOutput = (needle: string): Promise<void> =>
      new Promise((resolve, reject) => {
        if (output.includes(needle)) {
          resolve()
          return
        }
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ${needle}: ${output}`)), 5_000)
        const onData = (chunk: Buffer | string): void => {
          output += chunk.toString()
          if (output.includes(needle)) {
            clearTimeout(timer)
            channel.output.off('data', onData)
            resolve()
          }
        }
        channel.output.on('data', onData)
      })
    await waitOutput('READY:')
    const echoed = waitOutput('ECHO:ping\n')
    ;(channel.input as unknown as Writable).write('ping\n')
    await echoed
    expect(output).toContain('READY:ECHO:ping\n')
    channel.close()
  })
})
