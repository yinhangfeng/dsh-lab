import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { GatewayServer } from '../../src/network/gateway.js'
import { PeerEngine } from '../../src/network/engine.js'
import type { PeerStream } from '../../src/network/peer-stream.js'
import { NetworkService, type WorkspaceRegistryEntry } from '../../src/network/service.js'
import { NetworkStore } from '../../src/network/store.js'
import { UdpTransport } from '../../src/network/udp.js'
import type { WorkspaceShareProvider } from '../../src/network/workspace-shares.js'
import type { NetworkConfig } from '../../src/network/types.js'

/**
 * Two real nodes connected through the embedded gateway: the member authenticates with
 * join-key proof, both nodes settle peer sessions over the gateway relay with E2EE,
 * switch selection, fork over the encrypted RPC stream and retry idempotently.
 */

function memoryUnit() {
  const records = new Map<string, unknown>()
  return {
    records,
    loadAll: async () => {
      const tables: Record<string, Record<string, unknown>> = {}
      for (const [compound, value] of records) {
        const [table, key] = compound.split('\u0000') as [string, string]
        tables[table] ??= {}
        tables[table]![key] = value
      }
      return { tables }
    },
    putRecord: async (table: string, key: string, value: unknown) => {
      records.set(`${table}\u0000${key}`, structuredClone(value))
    },
    close: async () => {},
  }
}

async function createStore(): Promise<{
  store: NetworkStore
  identity: Awaited<ReturnType<NetworkStore['ensureIdentity']>>
}> {
  const store = new NetworkStore(memoryUnit() as never)
  await store.load()
  const identity = await store.ensureIdentity()
  return { store, identity }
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

/**
 * Build a Host 0.4 workspace registry: workspace records carry no legacy
 * `path`; their directory lives on the default environment instead.
 */
function nodeContext(options: {
  workspaces: WorkspaceRegistryEntry[]
  environments?: Record<string, string>
  cwd: string
  agents?: unknown
  sessionData?: unknown
  sessionQuery?: unknown
}) {
  const registry = {
    list: () => options.workspaces,
    ...(options.environments === undefined
      ? {}
      : {
          environments: {
            mainDirectory: (id: string) => {
              const directory = options.environments?.[id]
              if (directory === undefined) throw new Error(`unknown environment: ${id}`)
              return directory
            },
          },
        }),
  }
  const sessionData = options.sessionData ?? {
    create: async (id: string, meta: Record<string, unknown>) => ({
      header: { id, ...meta },
      close: async () => undefined,
    }),
  }
  return {
    get: (name: string) => {
      if (name === 'workspaceRegistry') return registry
      if (name === 'sessionData') return sessionData
      return undefined
    },
    workspaceRegistry: registry,
    sessions: { get: () => ({ header: { cwd: options.cwd } }) },
    sessionQuery: options.sessionQuery,
    sessionData,
    agents: options.agents,
    tools: { getAll: () => [{ name: 'bash', description: 'shell', parameters: { type: 'object' } }] },
    logger: { warn: () => undefined },
  } as unknown as Context
}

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

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
})

function echoExecHandler(_peer: string, stream: PeerStream): boolean {
  stream.onData((chunk) => stream.write(chunk))
  stream.onEnd(() => stream.end())
  return true
}

describe('two-node encrypted network flow through the gateway', () => {
  it('authenticates, switches, forks over E2EE RPC, retries idempotently and releases the session', async () => {
    const rootA = await mkdtemp(join(tmpdir(), 'dev-kit-net-a-'))
    const rootB = await mkdtemp(join(tmpdir(), 'dev-kit-net-b-'))
    cleanups.push(() => rm(rootA, { recursive: true, force: true }))
    cleanups.push(() => rm(rootB, { recursive: true, force: true }))
    const port = await freePort()
    const networkId = 'b'.repeat(32)
    const joinKey = 'B'.repeat(43)

    const events = [
      { seq: 0, type: 'turn/start', time: 1, data: {} },
      { seq: 1, type: 'turn/end', time: 2, data: {} },
    ] as never[]
    const created: Array<{
      sessionId: string
      meta: { cwd: string; isSeeded?: boolean; agentPreset?: string }
      inheritedEventCount: number
      seed: unknown[]
    }> = []
    const dispose = vi.fn(async () => {})
    const bCtx = nodeContext({
      workspaces: [{ id: 'ws-b', defaultEnvironmentId: 'env-b', title: 'dsh-lab' }],
      environments: { 'env-b': rootB },
      cwd: rootB,
      sessionData: {
        create: async (
          sessionId: string,
          meta: { cwd: string; isSeeded?: boolean; agentPreset?: string },
          options: { inheritedEventCount: number; seed: unknown[] },
        ) => {
          created.push({ sessionId, meta, ...options })
          return { header: { id: sessionId, ...meta }, close: async () => undefined }
        },
      },
      agents: {
        createFromData: vi.fn(
          async (data: { header: { id: string } }, creation?: { setup?: (ctx: unknown) => Promise<void> }) => {
            await creation?.setup?.({ on: vi.fn(() => () => undefined) })
            return { agent: { session: { id: 'child-session', header: data.header } }, dispose }
          },
        ),
      },
    })
    const aCtx = nodeContext({
      workspaces: [{ id: 'ws-a', defaultEnvironmentId: 'env-a', title: 'dsh-lab', sessionIds: ['s1'] }],
      environments: { 'env-a': rootA },
      cwd: rootA,
      sessionQuery: { readSession: async () => ({ events, session: { agentPreset: 'coding' } }) },
    })

    const { store: storeA, identity: identityA } = await createStore()
    const { store: storeB, identity: identityB } = await createStore()

    const configA: NetworkConfig = {
      enabled: true,
      displayName: 'Workstation WSL',
      description: '',
      role: 'gateway',
      gatewayUrl: '',
      networkId,
      joinKey,
      gatewayBindHost: '127.0.0.1',
      gatewayPort: port,
      pendingApproval: false,
    }
    const configB: NetworkConfig = {
      enabled: true,
      displayName: 'MacBook Pro',
      description: '',
      role: 'member',
      gatewayUrl: `http://127.0.0.1:${port}`,
      networkId,
      joinKey,
      gatewayBindHost: '127.0.0.1',
      gatewayPort: 39871,
      pendingApproval: false,
    }

    let engineA: PeerEngine | undefined
    let engineB: PeerEngine | undefined
    const serviceA = new NetworkService(aCtx, {
      readConfig: () => configA,
      store: storeA,
      identity: identityA,
      workspaceShares: shareProvider({ 'ws-a': 'dsh-lab' }),
      hostname: () => 'workstation',
      log: () => undefined,
    })
    const serviceB = new NetworkService(bCtx, {
      readConfig: () => configB,
      store: storeB,
      identity: identityB,
      workspaceShares: shareProvider({ 'ws-b': 'dsh-lab' }),
      hostname: () => 'mac',
      log: () => undefined,
    })

    expect(serviceA.sharedWorkspaces()).toEqual([{ sharedId: 'dsh-lab', path: rootA, title: 'dsh-lab' }])
    expect(serviceB.sharedWorkspaces()).toEqual([{ sharedId: 'dsh-lab', path: rootB, title: 'dsh-lab' }])

    const gateway = new GatewayServer({
      networkId,
      joinKey,
      bindHost: '127.0.0.1',
      port,
      pendingApproval: false,
      identity: identityA,
      store: storeA,
      log: () => undefined,
    })
    engineA = new PeerEngine({
      config: configA,
      identity: identityA,
      store: storeA,
      pluginVersion: '0.4.4',
      gateway,
      getWorkspaces: () => serviceA.sharedWorkspaces(),
      onRpcStream: (peer, stream) => serviceA.handleRpcStream(peer, stream),
      onExecStream: () => false,
      onPeersChanged: () => serviceA.notifyPeersChanged(),
      log: () => undefined,
    })
    engineB = new PeerEngine({
      config: configB,
      identity: identityB,
      store: storeB,
      pluginVersion: '0.4.4',
      getWorkspaces: () => serviceB.sharedWorkspaces(),
      onRpcStream: (peer, stream) => serviceB.handleRpcStream(peer, stream),
      onExecStream: echoExecHandler,
      onPeersChanged: () => serviceB.notifyPeersChanged(),
      log: () => undefined,
    })
    serviceA.setEngine(engineA)
    serviceB.setEngine(engineB)
    cleanups.push(() => serviceA.dispose())
    cleanups.push(() => serviceB.dispose())
    await engineA.start()
    await engineB.start()

    await vi.waitFor(
      () => {
        expect(serviceA.nodes('s1').find((node) => node.id === identityB.nodeId)).toMatchObject({
          status: 'online',
          compatible: true,
        })
        expect(serviceB.nodes(undefined).find((node) => node.id === identityA.nodeId)).toMatchObject({
          status: 'online',
          compatible: true,
        })
        expect(engineA!.peers().find((peer) => peer.nodeId === identityB.nodeId)?.sessionStatus).toBe('open')
        expect(engineB!.peers().find((peer) => peer.nodeId === identityA.nodeId)?.sessionStatus).toBe('open')
      },
      { timeout: 15_000, interval: 100 },
    )
    expect(gateway.members().map((member) => member.state)).toEqual(expect.arrayContaining(['authorized']))

    await serviceA.setSelection('s1', { mode: 'auto' })
    const switched = await serviceA.switchByAgent('s1', identityB.nodeId)
    expect(switched).toMatchObject({ activeNode: identityB.nodeId, targetCwd: rootB, workspaceLinked: true })

    const forked = await serviceA.forkToNode('s1', identityB.nodeId)
    expect(forked).toEqual({
      targetNode: identityB.nodeId,
      targetSessionId: 'child-session',
      cwd: rootB,
      atSeq: 1,
    })
    expect(created).toHaveLength(1)
    expect(created[0]).toMatchObject({
      meta: { cwd: rootB, isSeeded: true, agentPreset: 'coding' },
      inheritedEventCount: 2,
    })
    expect(created[0]!.seed).toHaveLength(3)

    const retried = await serviceA.forkToNode('s1', identityB.nodeId)
    expect(retried).toEqual(forked)
    expect(created).toHaveLength(1)

    await serviceB.releaseForkSession('child-session')
    expect(dispose).toHaveBeenCalledOnce()

    const execStream = await serviceA.openExecStream(identityB.nodeId, 5_000)
    const echoed: Buffer[] = []
    execStream.onData((chunk) => echoed.push(chunk))
    execStream.write('encrypted-exec')
    await vi.waitFor(() => expect(Buffer.concat(echoed).toString('utf8')).toBe('encrypted-exec'))
    execStream.end()
    await vi.waitFor(() => expect(execStream.isClosed).toBe(true))
  })

  it('carries raw image and file tool results over two real encrypted nodes without base64', async () => {
    const rootA = await mkdtemp(join(tmpdir(), 'dev-kit-bin-a-'))
    const rootB = await mkdtemp(join(tmpdir(), 'dev-kit-bin-b-'))
    cleanups.push(() => rm(rootA, { recursive: true, force: true }))
    cleanups.push(() => rm(rootB, { recursive: true, force: true }))
    const port = await freePort()
    const networkId = 'e'.repeat(32)
    const joinKey = 'E'.repeat(43)
    const imageBytes = Buffer.alloc(64 * 1024 + 123)
    for (let index = 0; index < imageBytes.length; index += 1) imageBytes[index] = index % 251
    const fileBytes = Buffer.from('remote-report-bytes')
    const remoteImage = {
      attachmentId: 'remote-image',
      mediaType: 'image/png',
      bytes: imageBytes.length,
      width: 640,
      height: 480,
      name: 'cua-shot.png',
    }
    const remoteFile = { attachmentId: 'remote-file', name: 'report.txt', bytes: fileBytes.length }
    let savedImage: { data: Uint8Array; mediaType: string; name?: string } | undefined
    let savedFile: { data: Uint8Array; name?: string } | undefined

    const bCtxBase = nodeContext({
      workspaces: [{ id: 'ws-b', defaultEnvironmentId: 'env-b', title: 'dsh-lab' }],
      environments: { 'env-b': rootB },
      cwd: rootB,
    }) as unknown as Record<string, unknown>
    Object.assign(bCtxBase, {
      tools: {
        getAll: () => [
          {
            name: 'capture',
            description: 'capture raw binary result',
            parameters: { type: 'object' },
            remoteCallable: true,
            approval: 'none',
            availability: 'ready',
          },
        ],
        execute: async () => ({
          results: [
            {
              result: {
                isError: false,
                value: { ok: true },
                content: [
                  { type: 'text', text: 'captured' },
                  { type: 'image', attachment: remoteImage },
                  { type: 'file', attachment: remoteFile },
                ],
              },
            },
          ],
        }),
      },
      attachments: {
        readImage: async () => ({ ref: remoteImage, data: imageBytes }),
        readFileStream: async function* () {
          yield fileBytes.subarray(0, 5)
          yield fileBytes.subarray(5)
        },
      },
    })
    const aCtxBase = nodeContext({
      workspaces: [{ id: 'ws-a', defaultEnvironmentId: 'env-a', title: 'dsh-lab', sessionIds: ['s1'] }],
      environments: { 'env-a': rootA },
      cwd: rootA,
      sessionQuery: { readSession: async () => ({ events: [], session: { agentPreset: 'coding' } }) },
    }) as unknown as Record<string, unknown>
    Object.assign(aCtxBase, {
      attachments: {
        saveImages: async (
          inputs: readonly { data: Uint8Array; mediaType: 'image/png'; name?: string }[],
        ): Promise<unknown[]> =>
          inputs.map((input, index) => {
            savedImage = input
            return {
              attachmentId: `local-image-${String(index)}`,
              mediaType: input.mediaType,
              bytes: input.data.byteLength,
              width: 640,
              height: 480,
              ...(input.name === undefined ? {} : { name: input.name }),
            }
          }),
        saveFile: async (input: { data: Uint8Array; name?: string }) => {
          savedFile = input
          return { attachmentId: 'local-file', name: input.name ?? 'file', bytes: input.data.byteLength }
        },
      },
    })

    const { store: storeA, identity: identityA } = await createStore()
    const { store: storeB, identity: identityB } = await createStore()
    const configA: NetworkConfig = {
      enabled: true,
      displayName: 'Workstation WSL',
      description: '',
      role: 'gateway',
      gatewayUrl: '',
      networkId,
      joinKey,
      gatewayBindHost: '127.0.0.1',
      gatewayPort: port,
      pendingApproval: false,
    }
    const configB: NetworkConfig = {
      enabled: true,
      displayName: 'MacBook Pro',
      description: '',
      role: 'member',
      gatewayUrl: `http://127.0.0.1:${port}`,
      networkId,
      joinKey,
      gatewayBindHost: '127.0.0.1',
      gatewayPort: 39871,
      pendingApproval: false,
    }
    const serviceA = new NetworkService(aCtxBase as unknown as Context, {
      readConfig: () => configA,
      store: storeA,
      identity: identityA,
      workspaceShares: shareProvider({ 'ws-a': 'dsh-lab' }),
      hostname: () => 'workstation',
      log: () => undefined,
    })
    const serviceB = new NetworkService(bCtxBase as unknown as Context, {
      readConfig: () => configB,
      store: storeB,
      identity: identityB,
      workspaceShares: shareProvider({ 'ws-b': 'dsh-lab' }),
      hostname: () => 'mac',
      log: () => undefined,
    })
    const gateway = new GatewayServer({
      networkId,
      joinKey,
      bindHost: '127.0.0.1',
      port,
      pendingApproval: false,
      identity: identityA,
      store: storeA,
      log: () => undefined,
    })
    const engineA = new PeerEngine({
      config: configA,
      identity: identityA,
      store: storeA,
      pluginVersion: '0.4.4',
      gateway,
      getWorkspaces: () => serviceA.sharedWorkspaces(),
      onRpcStream: (peer, stream) => serviceA.handleRpcStream(peer, stream),
      onExecStream: () => false,
      onPeersChanged: () => serviceA.notifyPeersChanged(),
      log: () => undefined,
    })
    const engineB = new PeerEngine({
      config: configB,
      identity: identityB,
      store: storeB,
      pluginVersion: '0.4.4',
      getWorkspaces: () => serviceB.sharedWorkspaces(),
      onRpcStream: (peer, stream) => serviceB.handleRpcStream(peer, stream),
      onExecStream: () => false,
      onPeersChanged: () => serviceB.notifyPeersChanged(),
      log: () => undefined,
    })
    serviceA.setEngine(engineA)
    serviceB.setEngine(engineB)
    cleanups.push(() => serviceA.dispose())
    cleanups.push(() => serviceB.dispose())
    await engineA.start()
    await engineB.start()

    await vi.waitFor(
      () => {
        expect(serviceA.nodes('s1').find((node) => node.id === identityB.nodeId)).toMatchObject({
          status: 'online',
          compatible: true,
        })
        expect(engineA.peers().find((peer) => peer.nodeId === identityB.nodeId)?.sessionStatus).toBe('open')
        expect(engineB.peers().find((peer) => peer.nodeId === identityA.nodeId)?.sessionStatus).toBe('open')
      },
      { timeout: 15_000, interval: 100 },
    )
    await serviceA.setSelection('s1', { mode: 'auto' })
    await serviceA.switchByAgent('s1', identityB.nodeId)

    const result = await serviceA.callNodeTool('s1', {
      toolName: 'capture',
      arguments: {},
      nodeId: identityB.nodeId,
      timeoutMs: 10_000,
      callId: 'call-binary-e2e',
    })
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('expected successful tool result')
    expect(result).toMatchObject({
      nodeId: identityB.nodeId,
      toolName: 'capture',
      execution: 'proxy',
      isError: false,
      value: { ok: true },
      text: 'captured',
    })
    expect(result.content?.[1]).toEqual({
      type: 'image',
      attachment: {
        attachmentId: 'local-image-0',
        mediaType: 'image/png',
        bytes: imageBytes.length,
        width: 640,
        height: 480,
        name: 'cua-shot.png',
      },
    })
    expect(result.content?.[2]).toEqual({
      type: 'file',
      attachment: { attachmentId: 'local-file', name: 'report.txt', bytes: fileBytes.length },
    })
    expect(savedImage?.data).toBeDefined()
    expect(Buffer.compare(Buffer.from(savedImage!.data), imageBytes)).toBe(0)
    expect(savedFile?.data).toBeDefined()
    expect(Buffer.compare(Buffer.from(savedFile!.data), fileBytes)).toBe(0)
    expect(JSON.stringify(result)).not.toContain(imageBytes.subarray(0, 32).toString('base64'))
    expect(JSON.stringify(result)).not.toContain('remote-image')
  })
})

describe('gateway relay fallback with UDP endpoints suppressed', () => {
  it('falls back to the encrypted gateway relay and still carries an exec stream', async () => {
    vi.spyOn(UdpTransport.prototype, 'endpoints', 'get').mockReturnValue({
      lan: [],
      udp4: null,
      udp6: null,
    })
    vi.spyOn(UdpTransport.prototype, 'probeStun').mockResolvedValue(null)
    const port = await freePort()
    const networkId = 'c'.repeat(32)
    const joinKey = 'C'.repeat(43)
    const { store: storeA, identity: identityA } = await createStore()
    const { store: storeB, identity: identityB } = await createStore()
    const configA: NetworkConfig = {
      enabled: true,
      displayName: 'Gateway A',
      description: '',
      role: 'gateway',
      gatewayUrl: '',
      networkId,
      joinKey,
      gatewayBindHost: '127.0.0.1',
      gatewayPort: port,
      pendingApproval: false,
    }
    const configB: NetworkConfig = {
      enabled: true,
      displayName: 'Member B',
      description: '',
      role: 'member',
      gatewayUrl: `http://127.0.0.1:${port}`,
      networkId,
      joinKey,
      gatewayBindHost: '127.0.0.1',
      gatewayPort: 39871,
      pendingApproval: false,
    }
    const gateway = new GatewayServer({
      networkId,
      joinKey,
      bindHost: '127.0.0.1',
      port,
      pendingApproval: false,
      identity: identityA,
      store: storeA,
      log: () => undefined,
    })
    const engineA = new PeerEngine({
      config: configA,
      identity: identityA,
      store: storeA,
      pluginVersion: '0.4.4',
      gateway,
      getWorkspaces: () => [],
      onRpcStream: () => false,
      onExecStream: echoExecHandler,
      log: () => undefined,
    })
    const engineB = new PeerEngine({
      config: configB,
      identity: identityB,
      store: storeB,
      pluginVersion: '0.4.4',
      getWorkspaces: () => [],
      onRpcStream: () => false,
      onExecStream: echoExecHandler,
      log: () => undefined,
    })
    cleanups.push(() => engineA.stop())
    cleanups.push(() => engineB.stop())
    await engineA.start()
    await engineB.start()
    await vi.waitFor(
      () => {
        expect(engineA.sessionFor(identityB.nodeId)?.isOpen).toBe(true)
        expect(engineB.sessionFor(identityA.nodeId)?.isOpen).toBe(true)
        expect(engineA.sessionFor(identityB.nodeId)?.transport).toBe('relay')
        expect(engineB.sessionFor(identityA.nodeId)?.transport).toBe('relay')
      },
      { timeout: 15_000, interval: 100 },
    )
    const stream = await engineA.openExecStream(identityB.nodeId, 5_000)
    const echoed: Buffer[] = []
    stream.onData((chunk) => echoed.push(chunk))
    stream.write('relay-fallback')
    await vi.waitFor(() => expect(Buffer.concat(echoed).toString('utf8')).toBe('relay-fallback'))
    stream.end()
    await vi.waitFor(() => expect(stream.isClosed).toBe(true))
  })
})
