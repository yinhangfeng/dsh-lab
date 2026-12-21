import { EventEmitter } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import { connect as netConnect, createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { RelayClient } from '../../src/network/relay-client.js'
import { RelayForwarder } from '../../src/network/relay-forwarder.js'
import { RelayHub, type RelayHubOptions } from '../../src/network/relay-hub.js'
import { currentHandshake } from '../../src/network/handshake.js'
import { PeerListener } from '../../src/network/listener.js'
import type { NetworkService } from '../../src/network/service.js'
import { acceptWebSocket, connectWebSocket, MiniWebSocket } from '../../src/network/ws.js'
import {
  NETWORK_RELAY_CONTROL_ROUTE,
  NETWORK_RELAY_DATA_ROUTE,
  NETWORK_RELAY_FORWARD_ROUTE,
  type NetworkConfig,
  type NetworkHealth,
  type NetworkRelayHello,
  type NetworkRelayWelcome,
  type NetworkSharedWorkspace,
} from '../../src/network/types.js'

const PLUGIN = '0.4.4-next.0'
const TOKEN = '0123456789abcdef0123456789abcdef'
const NEXT_TOKEN = 'fedcba9876543210fedcba9876543210'
const ADVERTISE = {
  url: 'http://192.0.2.10:39871',
  host: '192.0.2.10',
  source: 'manual' as const,
  candidates: ['192.0.2.10'],
}
const WORKSPACES: NetworkSharedWorkspace[] = [{ sharedId: 'dsh-lab', path: '/work/dsh-lab', title: 'dsh-lab' }]

type Cleanup = () => Promise<void> | void
const cleanups: Cleanup[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function waitFor<T extends unknown[]>(emitter: EventEmitter, event: string, timeoutMs = 1_500): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${event}`)), timeoutMs)
    emitter.once(event, (...args: unknown[]) => {
      clearTimeout(timer)
      resolve(args as T)
    })
  })
}

async function waitUntil<T>(probe: () => T | undefined | false, timeoutMs = 2_000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = probe()
    if (value !== undefined && value !== false) return value
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function health(): NetworkHealth {
  return {
    schemaVersion: 3,
    ok: true,
    nodeId: 'hub-node',
    displayName: 'Hub',
    workspaces: [],
    ...currentHandshake(PLUGIN),
  }
}

function baseConfig(overrides: Partial<NetworkConfig> = {}): NetworkConfig {
  return {
    enabled: true,
    nodeId: 'hub-node',
    displayName: 'Hub',
    token: TOKEN,
    advertiseUrl: ADVERTISE.url,
    hubUrl: '',
    bindHost: '127.0.0.1',
    port: 39871,
    peers: [],
    ...overrides,
  }
}

interface HubHarness {
  hub: RelayHub
  listener: PeerListener
  service: NetworkService
  holder: { config: NetworkConfig }
  events: string[]
  url: string
  wsUrl: string
}

async function startHub(options: Partial<RelayHubOptions> = {}, config = baseConfig()): Promise<HubHarness> {
  const holder = { config }
  const service = {
    get config() {
      return holder.config
    },
    health: () => ({ ...health(), nodeId: holder.config.nodeId, displayName: holder.config.displayName }),
    advertiseInfo: () => ADVERTISE,
  } as unknown as NetworkService
  const events: string[] = []
  const hub = new RelayHub({
    pluginVersion: PLUGIN,
    selfNodeId: () => holder.config.nodeId,
    selfDisplayName: () => holder.config.displayName,
    log: () => {},
    onChange: () => events.push('change'),
    ...options,
  })
  const listener = new PeerListener(service, hub, {
    port: 0,
    bindHost: '127.0.0.1',
    advertise: () => ADVERTISE,
  })
  await listener.start()
  cleanups.push(async () => {
    await hub.closeAll(1008, 'test-cleanup')
    await listener.close()
  })
  const url = `http://127.0.0.1:${listener.port}`
  return { hub, listener, service, holder, events, url, wsUrl: url.replace('http://', 'ws://') }
}

async function connectControl(hub: HubHarness, nodeId: string, token = TOKEN): Promise<MiniWebSocket> {
  const ws = await connectWebSocket(`${hub.wsUrl}${NETWORK_RELAY_CONTROL_ROUTE}`, {
    headers: { Authorization: `Bearer ${token}`, 'X-Dev-Kit-Node-Id': nodeId },
    timeoutMs: 1_000,
  })
  cleanups.push(() => {
    ws.destroy()
  })
  return ws
}

function hello(nodeId: string, overrides: Partial<NetworkRelayHello> = {}): NetworkRelayHello {
  return {
    type: 'hello',
    nodeId,
    displayName: `Node ${nodeId}`,
    advertiseUrl: 'http://192.0.2.99:39871',
    port: 39871,
    workspaces: WORKSPACES,
    ...currentHandshake(PLUGIN),
    ...overrides,
  }
}

async function nextMessage(ws: MiniWebSocket): Promise<Record<string, unknown>> {
  const [data] = await waitFor<[string]>(ws, 'message')
  return JSON.parse(data) as Record<string, unknown>
}

async function registerRaw(
  hub: HubHarness,
  nodeId: string,
  overrides: Partial<NetworkRelayHello> = {},
): Promise<{ ws: MiniWebSocket; welcome: NetworkRelayWelcome }> {
  const ws = await connectControl(hub, nodeId)
  ws.sendText(JSON.stringify(hello(nodeId, overrides)))
  const welcome = (await nextMessage(ws)) as unknown as NetworkRelayWelcome
  expect(welcome.type).toBe('welcome')
  return { ws, welcome }
}

function upgradeStatus(
  url: string,
  headers: Record<string, string>,
): Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { headers: { Connection: 'Upgrade', ...headers } })
    request.once('upgrade', (response, socket) => {
      socket.destroy()
      resolve({ statusCode: response.statusCode ?? 0, headers: response.headers })
    })
    request.once('response', (response) => {
      response.resume()
      resolve({ statusCode: response.statusCode ?? 0, headers: response.headers })
    })
    request.once('error', reject)
    request.end()
  })
}

describe('RelayHub control protocol', () => {
  it('requires hello first, rejects token mismatch, and validates hello identity and handshake', async () => {
    const hub = await startHub()
    const unauthorized = await upgradeStatus(`${hub.url}${NETWORK_RELAY_CONTROL_ROUTE}`, {
      Upgrade: 'websocket',
      Authorization: 'Bearer wrong-token',
      'X-Dev-Kit-Node-Id': 'node-a',
    })
    expect(unauthorized.statusCode).toBe(401)

    const wrongFirst = await connectControl(hub, 'node-a')
    const wrongFirstClosed = waitFor<[number, string]>(wrongFirst, 'close')
    wrongFirst.sendText(JSON.stringify({ type: 'heartbeat', advertiseUrl: ADVERTISE.url, workspaces: [], at: 1 }))
    expect(await wrongFirstClosed).toEqual([1008, 'expected-hello'])

    const badJson = await connectControl(hub, 'node-a')
    const badJsonClosed = waitFor<[number, string]>(badJson, 'close')
    badJson.sendText('{not-json')
    expect(await badJsonClosed).toEqual([1008, 'invalid-json'])

    const cases: Array<{ id: string; message: unknown; header?: string }> = [
      { id: 'node-a', message: hello('node-b') },
      { id: 'node-a', message: hello('node-a', { nodeId: 'bad id' }) },
      { id: 'hub-node', message: hello('hub-node') },
      { id: 'node-a', message: hello('node-a', { displayName: ' ' }) },
      { id: 'node-a', message: hello('node-a', { advertiseUrl: 'ftp://192.0.2.99' }) },
      { id: 'node-a', message: hello('node-a', { port: 0 }) },
      { id: 'node-a', message: hello('node-a', { workspaces: [{ sharedId: '', path: '' }] }) },
      { id: 'node-a', message: hello('node-a', { protocolVersion: 2 }) },
      { id: 'node-a', message: hello('node-a', { capabilities: ['health'] }) },
    ]
    for (const item of cases) {
      const ws = await connectControl(hub, item.header ?? item.id)
      const messages: Record<string, unknown>[] = []
      ws.on('message', (data) => messages.push(JSON.parse(String(data)) as Record<string, unknown>))
      const closed = waitFor<[number, string]>(ws, 'close')
      ws.sendText(JSON.stringify(item.message))
      expect(await closed, JSON.stringify(item.message)).toEqual([1008, 'invalid-hello'])
      expect(messages[0]).toEqual({ type: 'error', code: 'incompatible-or-invalid-hello' })
    }
    expect(hub.hub.membersInfo()).toEqual([])
  })

  it('registers a member, returns the symmetric welcome handshake, and applies heartbeats', async () => {
    let now = 1_000
    const hub = await startHub({ now: () => now })
    const { ws, welcome } = await registerRaw(hub, 'node-a')
    expect(welcome).toMatchObject({
      type: 'welcome',
      hubNodeId: 'hub-node',
      hubDisplayName: 'Hub',
      protocolVersion: 4,
      pluginVersion: PLUGIN,
    })
    expect(welcome.capabilities).toContain('relay.data')
    const member = hub.hub.membersInfo()[0]!
    expect(member).toMatchObject({
      nodeId: 'node-a',
      displayName: 'Node node-a',
      advertiseUrl: 'http://192.0.2.99:39871',
      port: 39871,
      workspaces: WORKSPACES,
      handshake: { protocolVersion: 4, pluginVersion: PLUGIN },
    })
    expect(member.relayOrigin).toBe(`http://127.0.0.1:${member.relayPort}`)
    expect(hub.hub.memberDiagnostics()).toEqual([
      {
        nodeId: 'node-a',
        displayName: 'Node node-a',
        advertiseUrl: 'http://192.0.2.99:39871',
        lastSeen: 1_000,
        relayPort: member.relayPort,
      },
    ])
    expect(hub.events.length).toBeGreaterThan(0)

    now = 2_000
    ws.sendText(
      JSON.stringify({
        type: 'heartbeat',
        advertiseUrl: 'http://192.0.2.100:39871',
        workspaces: [{ sharedId: 'dsh-lab', path: '/work/dsh-lab' }],
        at: now,
      }),
    )
    const updated = await waitUntil(() => {
      const current = hub.hub.membersInfo()[0]
      return current?.advertiseUrl === 'http://192.0.2.100:39871' ? current : undefined
    })
    expect(updated.lastSeen).toBe(2_000)
    expect(updated.workspaces).toEqual([{ sharedId: 'dsh-lab', path: '/work/dsh-lab' }])

    const missingAt = waitFor<[number, string]>(ws, 'close')
    ws.sendText(JSON.stringify({ type: 'heartbeat', advertiseUrl: 'http://192.0.2.100:39871', workspaces: [] }))
    expect(await missingAt).toEqual([1008, 'invalid-heartbeat'])
    await waitUntil(() => (hub.hub.membersInfo().length === 0 ? true : undefined))
  })

  it('rejects duplicate hello, unknown messages are ignored, and duplicate nodeId replaces the old member', async () => {
    const hub = await startHub()
    const first = await registerRaw(hub, 'node-a')
    const oldPort = hub.hub.membersInfo()[0]!.relayPort
    first.ws.sendText(JSON.stringify(hello('node-a', { advertiseUrl: 'http://192.0.2.99:39871' })))
    const firstClosed = waitFor<[number, string]>(first.ws, 'close')
    first.ws.sendText(JSON.stringify({ type: 'future-extension', data: 1 }))
    expect(await firstClosed).toEqual([1008, 'duplicate-hello'])
    await waitUntil(() => (hub.hub.membersInfo().length === 0 ? true : undefined))

    const old = await registerRaw(hub, 'node-a')
    const replacement = await registerRaw(hub, 'node-a', {
      displayName: 'Replacement',
      advertiseUrl: 'http://192.0.2.101:39871',
    })
    expect(replacement.welcome.type).toBe('welcome')
    const members = hub.hub.membersInfo()
    expect(members).toHaveLength(1)
    expect(members[0]).toMatchObject({ displayName: 'Replacement', advertiseUrl: 'http://192.0.2.101:39871' })
    expect(members[0]!.relayPort).not.toBe(oldPort)
    // The old member relay listener is closed; the old control socket is closed by the hub.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(old.ws.open).toBe(false)
    void hub
  })

  it('enforces control connection limits and expires silent members after the heartbeat TTL', async () => {
    const limited = await startHub({ maxControlConnections: 1 })
    await registerRaw(limited, 'node-a')
    const rejected = await upgradeStatus(`${limited.url}${NETWORK_RELAY_CONTROL_ROUTE}`, {
      Upgrade: 'websocket',
      Authorization: `Bearer ${TOKEN}`,
      'X-Dev-Kit-Node-Id': 'node-b',
      'Sec-WebSocket-Key': Buffer.alloc(16, 1).toString('base64'),
      'Sec-WebSocket-Version': '13',
    })
    expect(rejected.statusCode).toBe(409)

    const expiring = await startHub({ ttlMs: 80 })
    const { ws } = await registerRaw(expiring, 'node-b')
    const closed = waitFor<[number, string]>(ws, 'close')
    expect(await closed).toEqual([1008, 'heartbeat-timeout'])
    await waitUntil(() => (expiring.hub.membersInfo().length === 0 ? true : undefined))
  })

  it('destroys pending connections after timeout and enforces the pending limit', async () => {
    const hub = await startHub({ pendingTimeoutMs: 100, maxPending: 1, ttlMs: 5_000 })
    const { ws } = await registerRaw(hub, 'node-a')
    const opens: string[] = []
    ws.on('message', (data) => {
      const message = JSON.parse(String(data)) as { type?: string; id?: string }
      if (message.type === 'open' && message.id !== undefined) opens.push(message.id)
    })
    const relayPort = hub.hub.membersInfo()[0]!.relayPort
    const first = netConnect(relayPort, '127.0.0.1')
    first.on('error', () => {})
    const firstClosed = waitFor(first, 'close')
    first.write('GET /one HTTP/1.1\r\nHost: relay\r\n\r\n')
    await waitUntil(() => (opens.length === 1 ? true : undefined))
    // While the first connection waits, another is rejected by maxPending=1.
    const second = netConnect(relayPort, '127.0.0.1')
    second.on('error', () => {})
    const secondClosed = waitFor(second, 'close')
    await waitFor(second, 'connect')
    second.write('GET /two HTTP/1.1\r\nHost: relay\r\n\r\n')
    await secondClosed
    expect(opens).toHaveLength(1)
    // The pending connection times out and is destroyed.
    await firstClosed
    expect(opens).toHaveLength(1)
  })
  it('validates /relay/forward upgrades and splices a forwarder stream to the target dial-back', async () => {
    const hub = await startHub({ ttlMs: 5_000 })
    const plain = await fetch(`${hub.url}${NETWORK_RELAY_FORWARD_ROUTE}?target=node-a`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    })
    expect(plain.status).toBe(426)
    const unauthorized = await upgradeStatus(`${hub.url}${NETWORK_RELAY_FORWARD_ROUTE}?target=node-a`, {
      Upgrade: 'dev-kit-relay/1',
      Authorization: 'Bearer wrong-token',
    })
    expect(unauthorized.statusCode).toBe(401)
    const wrongUpgrade = await upgradeStatus(`${hub.url}${NETWORK_RELAY_FORWARD_ROUTE}?target=node-a`, {
      Upgrade: 'websocket',
      Authorization: `Bearer ${TOKEN}`,
    })
    expect(wrongUpgrade.statusCode).toBe(426)
    const invalidTarget = await upgradeStatus(`${hub.url}${NETWORK_RELAY_FORWARD_ROUTE}?target=bad%20id`, {
      Upgrade: 'dev-kit-relay/1',
      Authorization: `Bearer ${TOKEN}`,
    })
    expect(invalidTarget.statusCode).toBe(400)
    const duplicateTarget = await upgradeStatus(
      `${hub.url}${NETWORK_RELAY_FORWARD_ROUTE}?target=node-a&target=node-b`,
      { Upgrade: 'dev-kit-relay/1', Authorization: `Bearer ${TOKEN}` },
    )
    expect(duplicateTarget.statusCode).toBe(400)
    const unknownTarget = await upgradeStatus(`${hub.url}${NETWORK_RELAY_FORWARD_ROUTE}?target=node-a`, {
      Upgrade: 'dev-kit-relay/1',
      Authorization: `Bearer ${TOKEN}`,
    })
    expect(unknownTarget.statusCode).toBe(404)

    const { ws } = await registerRaw(hub, 'node-a')
    const opens: string[] = []
    ws.on('message', (data) => {
      const message = JSON.parse(String(data)) as { type?: string; id?: string }
      if (message.type === 'open' && message.id !== undefined) opens.push(message.id)
    })

    const forwardReq = httpRequest(`${hub.url}${NETWORK_RELAY_FORWARD_ROUTE}?target=node-a`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Connection: 'Upgrade',
        Upgrade: 'dev-kit-relay/1',
      },
    })
    const callerUpgrade = new Promise<Duplex>((resolve, reject) => {
      forwardReq.once('upgrade', (_response, socket) => resolve(socket))
      forwardReq.once('response', (response) => reject(new Error(`unexpected ${response.statusCode}`)))
      forwardReq.once('error', reject)
    })
    forwardReq.end()
    const [callerSocket] = await Promise.all([
      callerUpgrade,
      waitUntil(() => (opens.length === 1 ? opens[0] : undefined)),
    ])
    cleanups.push(() => {
      callerSocket.destroy()
    })
    expect(callerSocket).toBeDefined()

    const dataReq = httpRequest(`${hub.url}${NETWORK_RELAY_DATA_ROUTE}?id=${opens[0]}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'X-Dev-Kit-Node-Id': 'node-a',
        Connection: 'Upgrade',
        Upgrade: 'dev-kit-relay/1',
      },
    })
    const dataUpgrade = new Promise<Duplex>((resolve, reject) => {
      dataReq.once('upgrade', (_response, socket) => resolve(socket))
      dataReq.once('response', (response) => reject(new Error(`unexpected ${response.statusCode}`)))
      dataReq.once('error', reject)
    })
    dataReq.end()
    const dataSocket = await dataUpgrade
    cleanups.push(() => {
      dataSocket.destroy()
    })

    const nextChunk = (socket: Duplex): Promise<string> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for tunnel data')), 1_500)
        socket.once('data', (chunk: Buffer) => {
          clearTimeout(timer)
          resolve(chunk.toString())
        })
      })
    const fromCaller = nextChunk(dataSocket)
    callerSocket.write('ping-through-forwarder')
    expect(await fromCaller).toBe('ping-through-forwarder')
    const fromTarget = nextChunk(callerSocket)
    dataSocket.write('pong-from-member')
    expect(await fromTarget).toBe('pong-from-member')
  })
})

interface ClientState {
  enabled: boolean
  hubUrl: string
  token: string
  nodeId: string
  displayName: string
  advertiseUrl: string
  port: number
  bindHost: string
  workspaces: NetworkSharedWorkspace[]
}

function startClient(
  hubUrl: string,
  target: () => { host: string; port: number },
  overrides: Partial<ConstructorParameters<typeof RelayClient>[0]> = {},
) {
  const state: ClientState = {
    enabled: true,
    hubUrl,
    token: TOKEN,
    nodeId: 'node-a',
    displayName: 'Node A',
    advertiseUrl: 'http://192.0.2.99:39871',
    port: 39871,
    bindHost: '127.0.0.1',
    workspaces: WORKSPACES,
  }
  const logs: Array<{ message: string; detail?: unknown }> = []
  const client = new RelayClient({
    pluginVersion: PLUGIN,
    enabled: () => state.enabled,
    hubUrl: () => state.hubUrl,
    token: () => state.token,
    nodeId: () => state.nodeId,
    displayName: () => state.displayName,
    advertiseUrl: () => state.advertiseUrl,
    port: () => state.port,
    bindHost: () => state.bindHost,
    workspaces: () => state.workspaces,
    localTarget: target,
    log: (message, detail) => logs.push({ message, detail }),
    heartbeatIntervalMs: 50,
    pingIntervalMs: 80,
    pongTimeoutMs: 1_000,
    keepaliveIntervalMs: 20,
    welcomeTimeoutMs: 300,
    dataTimeoutMs: 500,
    backoffMs: [15],
    random: () => 0.5,
    ...overrides,
  })
  cleanups.push(() => client.stop())
  return { client, state, logs }
}

async function httpTarget(): Promise<{ port: number }> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      response.writeHead(200, { 'Content-Type': 'text/plain' })
      response.end(
        `target ${request.method} ${request.url} auth=${String(request.headers.authorization ?? '')} body=${Buffer.concat(chunks).toString()}`,
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  )
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  return { port: address.port }
}

describe('RelayClient and data tunnels', () => {
  it('registers, relays HTTP through the hub, applies heartbeats and reconnects on config changes', async () => {
    const hub = await startHub({ ttlMs: 5_000 })
    const target = await httpTarget()
    const { client, state } = startClient(hub.url, () => ({ host: '127.0.0.1', port: target.port }))
    state.advertiseUrl = 'http://192.0.2.99:39871'
    client.start()
    const member = await waitUntil(() => {
      const current = hub.hub.membersInfo()[0]
      return current !== undefined && client.diagnostics().connected ? current : undefined
    })
    expect(member).toMatchObject({
      nodeId: 'node-a',
      displayName: 'Node A',
      advertiseUrl: 'http://192.0.2.99:39871',
      workspaces: WORKSPACES,
    })
    expect(client.diagnostics()).toMatchObject({
      connected: true,
      hubUrl: hub.url,
      lastError: null,
      reconnectAttempt: 0,
    })
    expect(client.diagnostics().lastConnectedAt).toBeTypeOf('number')

    const response = await fetch(`${member.relayOrigin}/hello?x=1`, {
      headers: { Authorization: 'Bearer inner' },
    })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('target GET /hello?x=1 auth=Bearer inner body=')

    state.advertiseUrl = 'http://192.0.2.150:39871'
    state.workspaces = [{ sharedId: 'dsh-lab', path: '/work/other' }]
    client.update()
    const updated = await waitUntil(() => {
      const current = hub.hub.membersInfo()[0]
      return current?.advertiseUrl === 'http://192.0.2.150:39871' ? current : undefined
    })
    expect(updated.workspaces).toEqual([{ sharedId: 'dsh-lab', path: '/work/other' }])

    state.displayName = 'Node A Renamed'
    client.update()
    const renamed = await waitUntil(() => {
      const current = hub.hub.membersInfo()[0]
      return current?.displayName === 'Node A Renamed' && client.diagnostics().connected ? current : undefined
    })
    expect(renamed.nodeId).toBe('node-a')

    client.stop()
    await waitUntil(() => (hub.hub.membersInfo().length === 0 ? true : undefined))
    expect(client.diagnostics()).toMatchObject({ connected: false, lastError: null, reconnectAttempt: 0 })

    client.start()
    await waitUntil(() => (hub.hub.membersInfo().length === 1 && client.diagnostics().connected ? true : undefined))

    state.enabled = false
    client.update()
    await waitUntil(() => (hub.hub.membersInfo().length === 0 ? true : undefined))
    expect(client.diagnostics().connected).toBe(false)
  })

  it('reconnects after the hub drops the control socket and after token rotation', async () => {
    const hub = await startHub({ ttlMs: 5_000 })
    const target = await httpTarget()
    const { client, state } = startClient(hub.url, () => ({ host: '127.0.0.1', port: target.port }))
    client.start()
    await waitUntil(() => (hub.hub.membersInfo().length === 1 && client.diagnostics().connected ? true : undefined))

    await hub.hub.closeAll(1008, 'drop')
    await waitUntil(() => (hub.hub.membersInfo().length === 0 ? true : undefined))
    await waitUntil(() => (hub.hub.membersInfo().length === 1 && client.diagnostics().connected ? true : undefined))

    hub.holder.config = { ...hub.holder.config, token: NEXT_TOKEN }
    state.token = NEXT_TOKEN
    client.update()
    await waitUntil(() => {
      const member = hub.hub.membersInfo()[0]
      return member !== undefined && client.diagnostics().connected ? true : undefined
    })
    expect(hub.hub.membersInfo()).toHaveLength(1)
  })

  it('rejects incompatible hub welcomes and reports hub errors', async () => {
    const makeFakeHub = async (welcome: Record<string, unknown> | { type: 'error'; code: string }) => {
      const server = createServer((_request, response) => {
        response.writeHead(404)
        response.end()
      })
      server.on('upgrade', (request, socket, head) => {
        const ws = acceptWebSocket(request, socket as Duplex, head)
        if (ws === undefined) return
        ws.on('error', () => {})
        ws.on('message', () => {
          ws.sendText(JSON.stringify(welcome))
        })
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      cleanups.push(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections?.()
            server.close(() => resolve())
          }),
      )
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('no address')
      return `http://127.0.0.1:${address.port}`
    }

    const incompatibleUrl = await makeFakeHub({
      type: 'welcome',
      hubNodeId: 'hub-node',
      hubDisplayName: 'Hub',
      protocolVersion: 2,
      pluginVersion: '0.4.3',
      capabilities: currentHandshake(PLUGIN).capabilities,
    })
    const incompatible = startClient(incompatibleUrl, () => ({ host: '127.0.0.1', port: 1 }), {
      backoffMs: [5_000],
    })
    incompatible.client.start()
    await waitUntil(() =>
      incompatible.client.diagnostics().lastError === 'hub-incompatible:protocol-mismatch' ? true : undefined,
    )
    expect(incompatible.client.diagnostics().connected).toBe(false)
    expect(incompatible.logs.some((entry) => entry.message === 'relay-client-protocol-error')).toBe(true)
    incompatible.client.stop()

    const errorUrl = await makeFakeHub({ type: 'error', code: 'invalid-hello' })
    const errored = startClient(errorUrl, () => ({ host: '127.0.0.1', port: 1 }), { backoffMs: [5_000] })
    errored.client.start()
    await waitUntil(() => (errored.client.diagnostics().lastError === 'hub-error:invalid-hello' ? true : undefined))
    errored.client.stop()
  })

  it('times out a silent hub and backs off on refused connections', async () => {
    const silent = createServer((_request, response) => {
      response.writeHead(404)
      response.end()
    })
    silent.on('upgrade', (request, socket, head) => {
      const ws = acceptWebSocket(request, socket as Duplex, head)
      if (ws === undefined) return
      ws.on('error', () => {})
    })
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          silent.closeAllConnections?.()
          silent.close(() => resolve())
        }),
    )
    const silentAddress = silent.address()
    if (silentAddress === null || typeof silentAddress === 'string') throw new Error('no address')
    const timedOut = startClient(`http://127.0.0.1:${silentAddress.port}`, () => ({ host: '127.0.0.1', port: 1 }), {
      welcomeTimeoutMs: 40,
      backoffMs: [5_000],
    })
    timedOut.client.start()
    await waitUntil(() => (timedOut.client.diagnostics().lastError === 'welcome-timeout' ? true : undefined))
    timedOut.client.stop()

    const probe = createNetServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const probeAddress = probe.address()
    if (probeAddress === null || typeof probeAddress === 'string') throw new Error('no address')
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    const refused = startClient(`http://127.0.0.1:${probeAddress.port}`, () => ({ host: '127.0.0.1', port: 1 }), {
      backoffMs: [10],
    })
    refused.client.start()
    await waitUntil(() => {
      const diagnostics = refused.client.diagnostics()
      return diagnostics.lastError !== null && diagnostics.reconnectAttempt >= 1 ? true : undefined
    })
    expect(refused.client.diagnostics().connected).toBe(false)
    refused.client.stop()
    expect(refused.client.diagnostics()).toMatchObject({ connected: false, lastError: null, reconnectAttempt: 0 })
  })

  it('forwards /relay/data head bytes both ways and destroys tunnels on stop', async () => {
    const hub = await startHub({ maxTunnels: 1, ttlMs: 5_000 })
    const { ws } = await registerRaw(hub, 'node-a')
    const opens: string[] = []
    ws.on('message', (data) => {
      const message = JSON.parse(String(data)) as { type?: string; id?: string }
      if (message.type === 'open' && message.id !== undefined) opens.push(message.id)
    })
    const relayPort = hub.hub.membersInfo()[0]!.relayPort
    const local = netConnect(relayPort, '127.0.0.1')
    local.on('error', () => {})
    const localData: Buffer[] = []
    local.on('data', (chunk: Buffer) => localData.push(chunk))
    await waitFor(local, 'connect')
    const firstOpen = await waitUntil(() => (opens.length === 1 ? opens[0] : undefined))
    local.write('PENDING')
    await new Promise((resolve) => setTimeout(resolve, 20))
    const data = netConnect(hub.listener.port, '127.0.0.1')
    data.on('error', () => {})
    const dataChunks: Buffer[] = []
    data.on('data', (chunk: Buffer) => dataChunks.push(chunk))
    data.write(
      `GET ${NETWORK_RELAY_DATA_ROUTE}?id=${firstOpen} HTTP/1.1\r\nHost: hub.example\r\nConnection: Upgrade\r\nUpgrade: dev-kit-relay/1\r\nAuthorization: Bearer ${TOKEN}\r\nX-Dev-Kit-Node-Id: node-a\r\n\r\nHEAD`,
    )
    await waitUntil(() => {
      const text = Buffer.concat(dataChunks).toString()
      return text.includes('101 Switching Protocols') ? true : undefined
    })
    await waitUntil(() => (Buffer.concat(localData).toString().includes('HEAD') ? true : undefined))
    data.write('FROM_DATA')
    await waitUntil(() => (Buffer.concat(localData).toString().includes('FROM_DATA') ? true : undefined))
    local.write('FROM_LOCAL')
    await waitUntil(() => (Buffer.concat(dataChunks).toString().includes('FROM_LOCAL') ? true : undefined))
    const localText = Buffer.concat(localData).toString()
    expect(localText).toContain('HEAD')
    expect(localText).toContain('FROM_DATA')
    await waitUntil(() => (Buffer.concat(dataChunks).toString().includes('FROM_LOCAL') ? true : undefined))
    const dataText = Buffer.concat(dataChunks).toString()
    expect(dataText).toContain('PENDING')
    expect(dataText).toContain('FROM_LOCAL')

    // maxTunnels=1: a second local connection is destroyed and never emits another open.
    const second = netConnect(relayPort, '127.0.0.1')
    second.on('error', () => {})
    const secondClosed = waitFor(second, 'close')
    await waitFor(second, 'connect')
    second.write('NOPE')
    await secondClosed
    expect(opens).toHaveLength(1)

    local.destroy()
    data.destroy()
    await hub.hub.closeAll(1008, 'test-cleanup')
    expect(hub.hub.membersInfo()).toEqual([])
  })

  it('forwards the data upgrade head from the hub to the local target and cleans up active tunnels on stop', async () => {
    // Raw local target: records received bytes and replies once the head arrives.
    const targetReceived: Buffer[] = []
    const targetSockets: Socket[] = []
    const targetServer: NetServer = createNetServer((socket) => {
      targetSockets.push(socket)
      socket.on('error', () => {})
      socket.on('data', (chunk: Buffer) => {
        targetReceived.push(chunk)
        if (chunk.toString().includes('HEADDATA')) socket.write('FROM_TARGET')
      })
    })
    await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve))
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const socket of targetSockets) socket.destroy()
          targetServer.close(() => resolve())
        }),
    )
    const targetAddress = targetServer.address()
    if (targetAddress === null || typeof targetAddress === 'string') throw new Error('no address')

    // Fake hub: accepts the control WS, sends a valid welcome, then emits an open for a data tunnel.
    const control: MiniWebSocket[] = []
    const dataSockets: Duplex[] = []
    const fakeHub = createServer((_request, response) => {
      response.writeHead(404)
      response.end()
    })
    fakeHub.on('upgrade', (request, socket, head) => {
      const url = new URL(request.url ?? '/', 'http://hub.invalid')
      if (url.pathname === NETWORK_RELAY_CONTROL_ROUTE) {
        const ws = acceptWebSocket(request, socket as Duplex, head)
        if (ws === undefined) return
        ws.on('error', () => {})
        control.push(ws)
        let greeted = false
        ws.on('message', () => {
          if (greeted) return
          greeted = true
          ws.sendText(
            JSON.stringify({
              type: 'welcome',
              hubNodeId: 'hub-node',
              hubDisplayName: 'Hub',
              ...currentHandshake(PLUGIN),
            }),
          )
          setTimeout(() => {
            ws.sendText(JSON.stringify({ type: 'open', id: 'tunnel-1' }))
          }, 10)
        })
        return
      }
      if (url.pathname === NETWORK_RELAY_DATA_ROUTE) {
        const remote = socket as Duplex
        dataSockets.push(remote)
        remote.on('error', () => {})
        remote.write(
          'HTTP/1.1 101 Switching Protocols\r\nUpgrade: dev-kit-relay/1\r\nConnection: Upgrade\r\n\r\nHEADDATA',
        )
        return
      }
      socket.destroy()
    })
    await new Promise<void>((resolve) => fakeHub.listen(0, '127.0.0.1', resolve))
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const ws of control) ws.destroy()
          for (const socket of dataSockets) socket.destroy()
          fakeHub.closeAllConnections?.()
          fakeHub.close(() => resolve())
        }),
    )
    const hubAddress = fakeHub.address()
    if (hubAddress === null || typeof hubAddress === 'string') throw new Error('no address')

    const { client } = startClient(
      `http://127.0.0.1:${hubAddress.port}`,
      () => ({ host: '127.0.0.1', port: targetAddress.port }),
      { backoffMs: [5_000] },
    )
    client.start()
    await waitUntil(() => (control.length === 1 && client.diagnostics().connected ? true : undefined))
    await waitUntil(() => (dataSockets.length === 1 ? true : undefined))
    await waitUntil(() => (targetReceived.length > 0 ? true : undefined))
    expect(Buffer.concat(targetReceived).toString()).toContain('HEADDATA')
    const reply = await new Promise<string>((resolve) => {
      const socket = dataSockets[0]!
      socket.once('data', (chunk: Buffer) => resolve(chunk.toString()))
    })
    expect(reply).toBe('FROM_TARGET')
    expect(targetSockets).toHaveLength(1)

    client.stop()
    await waitUntil(() => (targetSockets[0]?.destroyed ? true : undefined))
  })

  it('cleans up a live HTTP tunnel when the client stops', async () => {
    const hub = await startHub({ ttlMs: 5_000 })
    const targetSockets: Socket[] = []
    const target = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/plain' })
      response.write('OPEN')
    })
    target.on('connection', (socket) => {
      targetSockets.push(socket)
    })
    target.on('upgrade', (_request, socket) => {
      targetSockets.push(socket as Socket)
    })
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve))
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          target.closeAllConnections?.()
          target.close(() => resolve())
        }),
    )
    const address = target.address()
    if (address === null || typeof address === 'string') throw new Error('no address')
    const { client } = startClient(hub.url, () => ({ host: '127.0.0.1', port: address.port }))
    client.start()
    const member = await waitUntil(() => {
      const current = hub.hub.membersInfo()[0]
      return current !== undefined && client.diagnostics().connected ? current : undefined
    })
    const raw = netConnect(member.relayPort, '127.0.0.1')
    raw.on('error', () => {})
    const response = waitFor<[Buffer]>(raw, 'data')
    raw.write('GET /stream HTTP/1.1\r\nHost: relay.example\r\n\r\n')
    expect((await response)[0].toString()).toContain('OPEN')
    await waitUntil(() => (targetSockets.length === 1 ? true : undefined))

    client.stop()
    await waitUntil(() => (targetSockets[0]?.destroyed ? true : undefined))
    await waitUntil(() => (hub.hub.membersInfo().length === 0 ? true : undefined))
    raw.destroy()
  })

  it('RelayForwarder lazily proxies through the hub, reuses proxies, and resets on config changes or prune', async () => {
    const hub = await startHub({ ttlMs: 5_000 })
    const target = await httpTarget()
    const { client } = startClient(hub.url, () => ({ host: '127.0.0.1', port: target.port }))
    client.start()
    await waitUntil(() => (hub.hub.membersInfo().length === 1 && client.diagnostics().connected ? true : undefined))

    const forwarder = new RelayForwarder()
    cleanups.push(() => forwarder.close())
    const origin = await forwarder.ensure('node-a', hub.url, TOKEN)
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(await forwarder.ensure('node-a', hub.url, TOKEN)).toBe(origin)
    const response = await fetch(`${origin}/via-forward?x=1`, {
      method: 'POST',
      headers: { Authorization: 'Bearer inner' },
      body: 'forwarded-body',
    })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('target POST /via-forward?x=1 auth=Bearer inner body=forwarded-body')

    // A missing target is rejected by the Hub and tears down the local tunnel.
    const missingOrigin = await forwarder.ensure('missing-node', hub.url, TOKEN)
    await expect(fetch(`${missingOrigin}/health`)).rejects.toThrow()

    // Rotating credentials closes old proxies; ensuring again creates a proxy with the new config.
    const rotated = await forwarder.ensure('node-a', hub.url, NEXT_TOKEN)
    expect(rotated).not.toBe(origin)
    await expect(fetch(`${origin}/after-rotate`)).rejects.toThrow()
    await expect(fetch(`${rotated}/after-rotate`)).rejects.toThrow()

    const recreated = await forwarder.ensure('node-a', hub.url, TOKEN)
    expect(await (await fetch(`${recreated}/again`)).text()).toBe('target GET /again auth= body=')
    await forwarder.prune(new Set(['node-a']))
    expect((await fetch(`${recreated}/still-active`)).status).toBe(200)
    await forwarder.prune(new Set())
    await expect(fetch(`${recreated}/pruned`)).rejects.toThrow()
  })
})
