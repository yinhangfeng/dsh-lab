import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ExecHostHandle } from '@deepseek-ai/dsh-exec-host'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  createNetworkHostRegistry,
  NetworkExecBridge,
  openExecChannel,
  resolveDshPackage,
  type NativeExecTransport,
} from '../../src/network/native-exec.js'
import {
  decodeExecFramePayload,
  decodeV8FramePayload,
  encodeExecFrame,
  encodeV8Frame,
  ExecFrameDecoder,
} from '../../src/network/exec-wire.js'
import { PeerStream, type PeerStreamHooks } from '../../src/network/peer-stream.js'
import type { NetworkConfig } from '../../src/network/types.js'

const NODE_ID = '0123456789abcdef'

function baseConfig(overrides: Partial<NetworkConfig> = {}): NetworkConfig {
  return {
    enabled: true,
    displayName: 'Workstation',
    description: '',
    role: 'member',
    gatewayUrl: 'http://127.0.0.1:39871',
    networkId: 'a'.repeat(32),
    joinKey: 'A'.repeat(43),
    gatewayBindHost: '127.0.0.1',
    gatewayPort: 39871,
    pendingApproval: false,
    ...overrides,
  }
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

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

const ECHO_FRAME_DAEMON = [
  'const { stdin, stdout } = process',
  'let buffer = Buffer.alloc(0)',
  "stdin.on('data', (chunk) => {",
  '  buffer = Buffer.concat([buffer, chunk])',
  '  while (buffer.length >= 4) {',
  '    const size = buffer.readUInt32BE(0)',
  '    if (buffer.length < 4 + size) break',
  '    const frame = buffer.subarray(0, 4 + size)',
  '    buffer = buffer.subarray(4 + size)',
  '    stdout.write(frame)',
  '  }',
  '})',
].join('\n')

function pairedStreams(id = 1): { client: PeerStream; server: PeerStream } {
  const noop = (): void => undefined
  const clientHooks: PeerStreamHooks = { sendData: noop, sendFin: noop, sendRst: noop, onClosed: noop }
  const serverHooks: PeerStreamHooks = { sendData: noop, sendFin: noop, sendRst: noop, onClosed: noop }
  const client = new PeerStream(id, 'exec', clientHooks)
  const server = new PeerStream(id, 'exec', serverHooks)
  clientHooks.sendData = (_id, chunk) => server.pushData(chunk)
  clientHooks.sendFin = () => server.pushEnd()
  clientHooks.sendRst = () => server.pushReset()
  serverHooks.sendData = (_id, chunk) => client.pushData(chunk)
  serverHooks.sendFin = () => client.pushEnd()
  serverHooks.sendRst = () => client.pushReset()
  return { client, server }
}

describe('network execution host registry', () => {
  it('routes bound tools to the selected node and leaves non-bound tools untouched', () => {
    const service = {
      localNodeId: 'workstation',
      sessionState: () => ({ mode: 'fixed' as const, activeNode: 'mac', updatedAt: 1 }),
      workspaceFor: (_session: string, node: string) => (node === 'mac' ? '/work/dsh-lab' : null),
    }
    const registry = createNetworkHostRegistry(service as never)
    const bound = tool('bound')
    const independent = tool('independent')
    const localOnly = tool(undefined)
    registry.include({
      get: (name: string) =>
        name === 'bash' ? bound : name === 'web' ? independent : name === 'switch_machine' ? localOnly : undefined,
      getAll: () => [bound, independent, localOnly],
    } as never)
    const view = registry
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
      cwd: '/work/dsh-lab',
    })
    expect(view.getAll().map((definition) => definition.name)).toEqual(['sample', 'sample', 'sample'])
    expect(view.get('bash')).toBe(offeredBound)
  })

  it('returns local for the local node and fails workspace tools without a shared workspace match', () => {
    let node = 'workstation'
    const service = {
      localNodeId: 'workstation',
      sessionState: () => ({ mode: 'auto' as const, activeNode: node, updatedAt: 1 }),
      workspaceFor: () => (node === 'mac' ? null : '/work/dsh-lab'),
    }
    const registry = createNetworkHostRegistry(service as never)
    registry.include({ get: () => tool('bound'), getAll: () => [tool('bound')] } as never)
    const definition = registry.get('bash')!
    const exec = { agent: { session: { id: 's1' } } } as never
    expect(definition.resolveHost?.({}, exec)).toBeUndefined()
    expect(definition.resolveHost?.({}, {} as never)).toBeUndefined()
    node = 'mac'
    expect(() => definition.resolveHost?.({}, exec)).toThrow(/shared workspace/i)
    expect(() => definition.resolveHost?.({}, exec)).toThrow(
      expect.objectContaining({ code: 'workspace-share-missing' }),
    )
  })
})

describe('encrypted exec channels', () => {
  it('pipes bytes through a peer stream, closes on abort and validates arguments', async () => {
    const aborted = new AbortController()
    aborted.abort(new Error('already-aborted'))
    await expect(openExecChannel({ openExecStream: vi.fn() } as never, 'mac', aborted.signal)).rejects.toThrow(
      'already-aborted',
    )
    const abortedString = new AbortController()
    abortedString.abort('stop')
    await expect(openExecChannel({ openExecStream: vi.fn() } as never, 'mac', abortedString.signal)).rejects.toThrow(
      'aborted',
    )
    await expect(
      openExecChannel(
        {
          openExecStream: async () => {
            throw 'offline'
          },
        } as never,
        'mac',
        new AbortController().signal,
      ),
    ).rejects.toThrow('offline')

    const pair = pairedStreams()
    const service = { openExecStream: async () => pair.client }
    const controller = new AbortController()
    const channel = await openExecChannel(service as never, 'mac', controller.signal)
    const request = { type: 'request', id: 1, method: 'echo', params: { text: 'ls' } }
    const response = { type: 'result', id: 1, value: { text: 'ok' } }
    const received: unknown[] = []
    const fromPeer = new ExecFrameDecoder()
    pair.server.onData((chunk) => {
      for (const payload of fromPeer.push(chunk)) received.push(decodeExecFramePayload(payload))
    })
    const frames: unknown[] = []
    const fromHost = new ExecFrameDecoder()
    channel.input.on('data', (chunk: Buffer) => {
      for (const payload of fromHost.push(chunk)) frames.push(decodeV8FramePayload(payload))
    })
    const ended = channel.ended.catch((error: Error) => error)
    channel.output.write(encodeV8Frame(request))
    await vi.waitFor(() => expect(received).toEqual([request]))
    pair.server.write(encodeExecFrame(response))
    await vi.waitFor(() => expect(frames).toEqual([response]))
    channel.output.end()
    await vi.waitFor(() => expect(pair.server.isRemoteEnded).toBe(true))
    pair.server.end()
    await vi.waitFor(() => expect(pair.client.isClosed).toBe(true))
    expect((await ended).message).toBe('execution host connection closed')
    channel.close()
    expect(pair.client.isClosed).toBe(true)
    expect(pair.client.isClosed).toBe(true)

    const pair2 = pairedStreams(2)
    const controller2 = new AbortController()
    const channel2 = await openExecChannel(
      { openExecStream: async () => pair2.client } as never,
      'mac',
      controller2.signal,
    )
    const error2 = channel2.ended.catch((e: Error) => e)
    controller2.abort(new Error('cancelled'))
    expect((await error2).message).toBe('exec-channel-closed')
    expect(pair2.client.isClosed).toBe(true)
  })

  it('pauses exec frame forwarding until writeAsync drains on a slow peer stream', async () => {
    const pending: Array<{ chunk: Buffer; resolve: () => void }> = []
    const hooks: PeerStreamHooks = {
      sendData: (_id, chunk) =>
        new Promise<void>((resolve) => {
          pending.push({ chunk: Buffer.from(chunk), resolve })
        }),
      sendFin: () => undefined,
      sendRst: () => undefined,
      onClosed: () => undefined,
    }
    const slow = new PeerStream(1, 'exec', hooks)
    const controller = new AbortController()
    const channel = await openExecChannel({ openExecStream: async () => slow } as never, 'mac', controller.signal)
    const ended = channel.ended.catch((error: Error) => error)
    const isPaused = (): boolean => (channel.output as unknown as { isPaused(): boolean }).isPaused()
    const first = { type: 'request', id: 1, method: 'echo', params: { text: 'one' } }
    const second = { type: 'request', id: 2, method: 'echo', params: { text: 'two' } }
    const third = { type: 'request', id: 3, method: 'echo', params: { text: 'three' } }

    channel.output.write(encodeV8Frame(first))
    await vi.waitFor(() => expect(pending).toHaveLength(1))
    expect(isPaused()).toBe(true)
    channel.output.write(encodeV8Frame(second))
    pending[0]!.resolve()
    await vi.waitFor(() => expect(pending).toHaveLength(2))
    expect(isPaused()).toBe(true)
    pending[1]!.resolve()
    await vi.waitFor(() => expect(isPaused()).toBe(false))
    channel.output.write(encodeV8Frame(third))
    await vi.waitFor(() => expect(pending).toHaveLength(3))
    expect(isPaused()).toBe(true)
    pending[2]!.resolve()
    await vi.waitFor(() => expect(isPaused()).toBe(false))

    const decoder = new ExecFrameDecoder()
    const frames: unknown[] = []
    for (const entry of pending) {
      for (const payload of decoder.push(entry.chunk)) frames.push(decodeExecFramePayload(payload))
    }
    expect(frames).toEqual([first, second, third])
    channel.close()
    await ended
  })
})

describe('NetworkExecBridge', () => {
  function makeService(peers: Array<{ id: string; name: string }>, config = baseConfig()) {
    const listeners = new Set<() => void>()
    return {
      config,
      localNodeId: NODE_ID,
      execPeers: () => peers,
      onPeersChanged: (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      emit: () => {
        for (const listener of Array.from(listeners)) listener()
      },
      listenerCount: () => listeners.size,
    }
  }

  it('registers exec peers, unregisters removed peers and reacts to peer changes', async () => {
    const peers = [{ id: 'mac', name: 'MacBook' }]
    const service = makeService(peers)
    const registrations = new Map<string, { displayName: string; transport: NativeExecTransport }>()
    const fakeRegistry = {
      handle: (value: string) => value as unknown as ExecHostHandle,
      register: (info: { handle: ExecHostHandle; displayName: string }, transport: NativeExecTransport) => {
        const id = String(info.handle)
        registrations.set(id, { displayName: info.displayName, transport })
        return () => {
          if (registrations.get(id)?.transport === transport) registrations.delete(id)
        }
      },
      list: () => [],
    }
    const bridge = new NetworkExecBridge({} as Context, service as never, {
      loadRegistry: async () => fakeRegistry,
      resolveDaemon: () => ({ command: process.execPath, args: ['-e', ECHO_FRAME_DAEMON] }),
      setHosts: () => () => undefined,
      log: () => undefined,
    })
    cleanups.push(() => bridge.close())
    await bridge.sync()
    expect([...registrations.keys()]).toEqual(['mac'])
    expect(bridge.diagnostics()).toEqual({
      available: true,
      registeredIds: ['mac'],
      lastError: null,
      retryScheduled: false,
    })
    peers[0] = { id: 'mac', name: 'Mac Renamed' }
    service.emit()
    await vi.waitFor(() => expect(registrations.get('mac')?.displayName).toBe('Mac Renamed'))
    peers.length = 0
    service.emit()
    await vi.waitFor(() => expect(registrations.size).toBe(0))

    const pair = pairedStreams(3)
    await expect(registrations.size).toBe(0)
    expect(bridge.handleExecStream('other', pair.server)).toBe(true)
    const received: unknown[] = []
    const decoder = new ExecFrameDecoder()
    pair.client.onData((chunk) => {
      for (const payload of decoder.push(chunk)) received.push(decodeExecFramePayload(payload))
    })
    const message = { type: 'request', id: 7, method: 'echo', params: { text: 'echo-me' } }
    pair.client.write(encodeExecFrame(message))
    await vi.waitFor(() => expect(received).toEqual([message]))
    pair.client.end()
    await vi.waitFor(() => expect(pair.client.isClosed).toBe(true))

    service.config.enabled = false
    await bridge.sync()
    expect(bridge.handleExecStream('other', pairedStreams(4).server)).toBe(false)
    await bridge.close()
    await bridge.close()
    expect(service.listenerCount()).toBe(0)
  })

  it('caps concurrent exec streams and rejects when the daemon is unavailable', async () => {
    const service = makeService([])
    const bridge = new NetworkExecBridge({} as Context, service as never, {
      loadRegistry: async () => ({
        handle: (value: string) => value as unknown as ExecHostHandle,
        register: () => () => undefined,
        list: () => [],
      }),
      resolveDaemon: () => ({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] }),
      setHosts: () => () => undefined,
      maxExecConnections: 1,
      log: () => undefined,
    })
    cleanups.push(() => bridge.close())
    await bridge.sync()
    const first = pairedStreams(5).server
    expect(bridge.handleExecStream('mac', first)).toBe(true)
    expect(bridge.handleExecStream('mac', pairedStreams(6).server)).toBe(false)
    first.destroy(new Error('done'))

    const noDaemonService = makeService([])
    const noDaemon = new NetworkExecBridge({} as Context, noDaemonService as never, {
      loadRegistry: async () => ({
        handle: (value: string) => value as unknown as ExecHostHandle,
        register: () => () => undefined,
        list: () => [],
      }),
      resolveDaemon: () => undefined,
      setHosts: () => () => undefined,
      log: () => undefined,
    })
    cleanups.push(() => noDaemon.close())
    await noDaemon.sync()
    expect(noDaemon.diagnostics().lastError).toBe('daemon-unavailable')
    expect(noDaemon.handleExecStream('mac', pairedStreams(7).server)).toBe(false)
    noDaemonService.config.enabled = false
    expect(noDaemon.handleExecStream('mac', pairedStreams(8).server)).toBe(false)
  })

  it('uses the default 16-stream concurrency cap', () => {
    const service = makeService([])
    const bridge = new NetworkExecBridge({} as Context, service as never, {
      loadRegistry: async () => undefined,
      resolveDaemon: () => undefined,
    })
    cleanups.push(() => bridge.close())
    expect((bridge as unknown as { maxExecConnections: number }).maxExecConnections).toBe(16)
  })

  it('escalates SIGTERM to SIGKILL for a daemon that ignores SIGTERM', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dev-kit-sig-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const pidFile = join(root, 'daemon.pid')
    const script = [
      "const fs = require('node:fs')",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))`,
      "process.on('SIGTERM', () => process.stderr.write('sigterm-ignored\\n'))",
      "process.stderr.write('ready\\n')",
      'setInterval(() => {}, 1000)',
    ].join(';')
    const service = makeService([])
    const logs: string[] = []
    const bridge = new NetworkExecBridge({} as Context, service as never, {
      loadRegistry: async () => ({
        handle: (value: string) => value as unknown as ExecHostHandle,
        register: () => () => undefined,
        list: () => [],
      }),
      resolveDaemon: () => ({ command: process.execPath, args: ['-e', script] }),
      setHosts: () => () => undefined,
      killGraceMs: 100,
      log: (message) => logs.push(message),
    })
    cleanups.push(() => bridge.close())
    await bridge.sync()
    const stream = pairedStreams(91).server
    expect(bridge.handleExecStream('mac', stream)).toBe(true)
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true))
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    await vi.waitFor(() => expect(logs.join('\n')).toContain('ready'))

    stream.destroy(new Error('terminate'))
    await vi.waitFor(() => expect(logs.join('\n')).toContain('sigterm-ignored'), { timeout: 2_000 })
    await vi.waitFor(
      () => {
        let alive = true
        try {
          process.kill(pid, 0)
        } catch {
          alive = false
        }
        expect(alive).toBe(false)
      },
      { timeout: 3_000, interval: 50 },
    )
  })

  it('retries when registries and daemon mount late and reports unavailable tools', async () => {
    let registryAvailable = false
    let hostsAvailable = false
    let daemonAvailable = false
    const service = makeService([])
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
    const bridge = new NetworkExecBridge(context, service as never, {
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
      expect(bridge.diagnostics()).toMatchObject({ lastError: 'tool-registry-unavailable', retryScheduled: true }),
    )
    hostsAvailable = true
    await vi.waitFor(() =>
      expect(bridge.diagnostics()).toMatchObject({ lastError: 'daemon-unavailable', retryScheduled: true }),
    )
    daemonAvailable = true
    await vi.waitFor(() =>
      expect(bridge.diagnostics()).toMatchObject({
        available: true,
        registeredIds: [],
        lastError: null,
        retryScheduled: false,
      }),
    )
    expect(registrations).toEqual([])
    expect(logs.filter((line) => line.includes('unavailable: @deepseek-ai/dsh-exec-host'))).toHaveLength(1)
    await bridge.close()
  })

  it('logs register failures, tool registry failures and daemon stderr', async () => {
    const service = makeService([{ id: 'mac', name: 'MacBook' }])
    const logs: string[] = []
    let failRegister = true
    const context = {
      tools: {
        setHosts: () => {
          throw new Error('bad tools')
        },
      },
      logger: { warn: vi.fn() },
    } as unknown as Context
    const bridge = new NetworkExecBridge(context, service as never, {
      loadRegistry: async () => ({
        handle: (value: string) => value as unknown as ExecHostHandle,
        register: () => {
          if (failRegister) throw new Error('already registered')
          return () => undefined
        },
        list: () => [],
      }),
      resolveDaemon: () => ({
        command: process.execPath,
        args: ['-e', "process.stderr.write('daemon-warning\\n'); setTimeout(() => process.exit(0), 20)"],
      }),
      retryMs: 5,
      log: (message) => logs.push(message),
    })
    cleanups.push(() => bridge.close())
    await bridge.sync()
    expect(logs.join('\n')).toContain('could not install the execution-host tool registry')
    expect(bridge.diagnostics().lastError).toMatch(/^tool-registry:/)

    const bridge2 = new NetworkExecBridge(context, service as never, {
      loadRegistry: async () => ({
        handle: (value: string) => value as unknown as ExecHostHandle,
        register: () => {
          if (failRegister) throw new Error('already registered')
          return () => undefined
        },
        list: () => [],
      }),
      resolveDaemon: () => ({ command: process.execPath, args: ['-e', ''] }),
      setHosts: () => () => undefined,
      retryMs: 5,
      log: (message) => logs.push(message),
    })
    cleanups.push(() => bridge2.close())
    await bridge2.sync()
    expect(logs.join('\n')).toContain('could not register execution host "mac": already registered')
    failRegister = false
    service.emit()
    await vi.waitFor(() => expect(bridge2.diagnostics().registeredIds).toEqual(['mac']))

    const childBridge = new NetworkExecBridge({} as Context, service as never, {
      loadRegistry: async () => ({
        handle: (value: string) => value as unknown as ExecHostHandle,
        register: () => () => undefined,
        list: () => [],
      }),
      resolveDaemon: () => ({
        command: process.execPath,
        args: ['-e', "process.stderr.write('daemon-warning\\n'); setTimeout(() => process.exit(0), 20)"],
      }),
      setHosts: () => () => undefined,
      log: (message) => logs.push(message),
    })
    cleanups.push(() => childBridge.close())
    await childBridge.sync()
    const stream = pairedStreams(9).server
    expect(childBridge.handleExecStream('mac', stream)).toBe(true)
    await vi.waitFor(() => expect(logs.join('\n')).toContain('daemon-warning'))
    stream.destroy(new Error('stop'))
    const stream2 = pairedStreams(10).server
    expect(childBridge.handleExecStream('mac', stream2)).toBe(true)
    await vi.waitFor(() => expect(stream2.isClosed).toBe(true))
  })
})

describe('resolveDshPackage', () => {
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
