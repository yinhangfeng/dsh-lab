import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { PeerListener } from '../../src/network/listener.js'
import type { NetworkService } from '../../src/network/service.js'
import type { NetworkConfig, NetworkHealth } from '../../src/network/types.js'

const TOKEN = '0123456789abcdef0123456789abcdef'
const ADVERTISE = {
  url: 'http://192.0.2.10:39871',
  host: '192.0.2.10',
  source: 'manual' as const,
  candidates: ['192.0.2.10'],
}

function baseConfig(overrides: Partial<NetworkConfig> = {}): NetworkConfig {
  return {
    enabled: true,
    nodeId: 'node-a',
    displayName: 'Node A',
    token: TOKEN,
    advertiseUrl: ADVERTISE.url,
    hubUrl: '',
    bindHost: '127.0.0.1',
    port: 39871,
    peers: [],
    ...overrides,
  }
}

function health(): NetworkHealth {
  return {
    schemaVersion: 3,
    ok: true,
    nodeId: 'node-a',
    displayName: 'Node A',
    workspaces: [{ sharedId: 'dsh-lab', path: '/work/dsh-lab' }],
    protocolVersion: 4,
    pluginVersion: '0.4.4-next.0',
    capabilities: [
      'health',
      'directory',
      'rpc.ping',
      'tools.catalog',
      'fork.import',
      'exec.upgrade',
      'relay.control',
      'relay.data',
      'relay.forward',
      'relay.forward',
    ],
  }
}

function fakeService(initial = baseConfig()) {
  const holder = { config: initial }
  const service = {
    get config() {
      return holder.config
    },
    health,
    directory: () => ({ ...health(), advertiseUrl: ADVERTISE.url, peers: [] }),
    advertiseInfo: () => ADVERTISE,
    toolCatalog: () => [],
  } as unknown as NetworkService
  return { service, holder }
}

const listeners: PeerListener[] = []
const servers: Server[] = []
const sockets: Duplex[] = []

afterEach(async () => {
  for (const listener of listeners.splice(0)) await listener.close()
  for (const socket of sockets.splice(0)) socket.destroy()
  for (const server of servers.splice(0)) {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

async function started(service: NetworkService, options: { port?: number; bindHost?: string; exec?: boolean } = {}) {
  const listener = new PeerListener(service, undefined, {
    port: options.port ?? 0,
    bindHost: options.bindHost ?? '127.0.0.1',
    advertise: () => ADVERTISE,
  })
  listeners.push(listener)
  await listener.start()
  return listener
}

function upgradeRequest(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ statusCode: number; headers: IncomingHttpHeaders; socket?: Duplex }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      headers: { Connection: 'Upgrade', ...headers },
    })
    request.once('upgrade', (response, socket) => {
      sockets.push(socket)
      resolve({ statusCode: response.statusCode ?? 0, headers: response.headers, socket })
    })
    request.once('response', (response) => {
      response.resume()
      resolve({ statusCode: response.statusCode ?? 0, headers: response.headers })
    })
    request.once('error', reject)
    request.end()
  })
}

describe('PeerListener', () => {
  it('serves authenticated health/RPC, rejects wrong token and unknown routes, and sets no-store/nosniff headers', async () => {
    const { service } = fakeService()
    const listener = await started(service)
    expect(listener.port).toBeGreaterThan(0)
    expect(listener.diagnostics()).toMatchObject({
      listening: true,
      bindHost: '127.0.0.1',
      port: listener.port,
      advertiseUrl: ADVERTISE.url,
      advertiseSource: 'manual',
      advertiseCandidates: ['192.0.2.10'],
      lastError: null,
    })
    const base = `http://127.0.0.1:${listener.port}/dev-kit/api/network`
    const unauthorized = await fetch(`${base}/health`)
    expect(unauthorized.status).toBe(401)
    expect(unauthorized.headers.get('cache-control')).toBe('no-store')
    expect(unauthorized.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await unauthorized.json()).toEqual({ error: 'unauthorized' })

    const authorized = await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    expect(authorized.status).toBe(200)
    expect(authorized.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await authorized.json()).toMatchObject({ ok: true, nodeId: 'node-a' })

    const head = await fetch(`${base}/health`, { method: 'HEAD', headers: { Authorization: `Bearer ${TOKEN}` } })
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')

    const method = await fetch(`${base}/health`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` } })
    expect(method.status).toBe(405)
    expect(method.headers.get('allow')).toBe('GET, HEAD')
    expect(method.headers.get('cache-control')).toBe('no-store')

    const missing = await fetch(`${base}/nope`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    expect(missing.status).toBe(404)
    expect(missing.headers.get('x-content-type-options')).toBe('nosniff')

    const upgradeRequired = await fetch(`${base}/exec`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
    })
    expect(upgradeRequired.status).toBe(426)
    expect(await upgradeRequired.json()).toEqual({ error: 'upgrade-required' })

    const ping = await fetch(`${base}/rpc`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'ping' }),
    })
    expect(ping.status).toBe(200)
    expect(await ping.json()).toMatchObject({ ok: true, result: { nodeId: 'node-a' } })
  })

  it('authenticates upgrades and routes exec/relay upgrades by Upgrade token', async () => {
    const { service } = fakeService()
    const calls: string[] = []
    const hub = {
      handleControlUpgrade: (_request: unknown, socket: Duplex) => {
        calls.push('control')
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
      },
      handleDataUpgrade: (_request: unknown, socket: Duplex, _head: unknown, url: URL) => {
        calls.push(`data:${url.search}`)
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: dev-kit-relay/1\r\nConnection: Upgrade\r\n\r\n')
      },
    }
    const listener = new PeerListener(service, hub as never, {
      port: 0,
      bindHost: '127.0.0.1',
      advertise: () => ADVERTISE,
    })
    listeners.push(listener)
    await listener.start()
    const port = listener.port

    const denied = await upgradeRequest(port, '/dev-kit/api/network/exec', { Upgrade: 'dev-kit-exec/1' })
    expect(denied.statusCode).toBe(401)
    expect(denied.headers['cache-control']).toBe('no-store')
    expect(denied.headers['x-content-type-options']).toBe('nosniff')

    const wrongUpgrade = await upgradeRequest(port, '/dev-kit/api/network/exec', {
      Upgrade: 'websocket',
      Authorization: `Bearer ${TOKEN}`,
    })
    expect(wrongUpgrade.statusCode).toBe(426)
    wrongUpgrade.socket?.destroy()

    const missingHandler = await upgradeRequest(port, '/dev-kit/api/network/exec', {
      Upgrade: 'dev-kit-exec/1',
      Authorization: `Bearer ${TOKEN}`,
    })
    expect(missingHandler.statusCode).toBe(503)

    let execCalls = 0
    listener.setExecHandler((_request, socket) => {
      execCalls += 1
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: dev-kit-exec/1\r\nConnection: Upgrade\r\n\r\n')
    })
    const exec = await upgradeRequest(port, '/dev-kit/api/network/exec', {
      Upgrade: 'dev-kit-exec/1',
      Authorization: `Bearer ${TOKEN}`,
    })
    expect(exec.statusCode).toBe(101)
    expect(execCalls).toBe(1)

    const control = await upgradeRequest(port, '/dev-kit/api/network/relay/control', {
      Upgrade: 'websocket',
      Authorization: `Bearer ${TOKEN}`,
    })
    expect(control.statusCode).toBe(101)
    control.socket?.destroy()

    const data = await upgradeRequest(port, '/dev-kit/api/network/relay/data?id=req-1', {
      Upgrade: 'dev-kit-relay/1',
      Authorization: `Bearer ${TOKEN}`,
    })
    expect(data.statusCode).toBe(101)
    data.socket?.destroy()
    expect(calls).toEqual(['control', 'data:?id=req-1'])

    const unknown = await upgradeRequest(port, '/dev-kit/api/network/nope', {
      Upgrade: 'websocket',
      Authorization: `Bearer ${TOKEN}`,
    })
    expect(unknown.statusCode).toBe(404)
  })

  it('returns 503 relay-unavailable when no hub is attached and destroys upgraded sockets on close', async () => {
    const { service } = fakeService()
    const listener = await started(service)
    const relay = await upgradeRequest(listener.port, '/dev-kit/api/network/relay/control', {
      Upgrade: 'websocket',
      Authorization: `Bearer ${TOKEN}`,
      'Sec-WebSocket-Key': Buffer.alloc(16, 1).toString('base64'),
      'Sec-WebSocket-Version': '13',
    })
    expect(relay.statusCode).toBe(503)

    listener.setExecHandler((_request, socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: dev-kit-exec/1\r\nConnection: Upgrade\r\n\r\n')
    })
    const exec = await upgradeRequest(listener.port, '/dev-kit/api/network/exec', {
      Upgrade: 'dev-kit-exec/1',
      Authorization: `Bearer ${TOKEN}`,
    })
    expect(exec.statusCode).toBe(101)
    const socket = exec.socket!
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
    await listener.close()
    await closed
    expect(listener.diagnostics().listening).toBe(false)
    expect(new Set(listeners).delete(listener)).toBe(true)
  })

  it('reports EADDRINUSE diagnostics and succeeds on a later start retry', async () => {
    const blocker = createServer()
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    servers.push(blocker)
    const address = blocker.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    const { service } = fakeService()
    const listener = new PeerListener(service, undefined, {
      port: address.port,
      bindHost: '127.0.0.1',
      advertise: () => ADVERTISE,
    })
    listeners.push(listener)
    await expect(listener.start()).rejects.toMatchObject({ code: 'EADDRINUSE' })
    expect(listener.diagnostics()).toMatchObject({ listening: false, lastError: expect.stringContaining('EADDRINUSE') })
    await new Promise<void>((resolve) => blocker.close(() => resolve()))
    servers.splice(servers.indexOf(blocker), 1)
    await listener.start()
    expect(listener.diagnostics()).toMatchObject({ listening: true, lastError: null })
    await listener.start()
    expect(listener.port).toBe(address.port)
  })

  it('uses the current configured token for later requests', async () => {
    const { service, holder } = fakeService()
    const listener = await started(service)
    const nextToken = 'fedcba9876543210fedcba9876543210'
    holder.config = baseConfig({ token: nextToken })
    const old = await fetch(`http://127.0.0.1:${listener.port}/dev-kit/api/network/health`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    })
    expect(old.status).toBe(401)
    const current = await fetch(`http://127.0.0.1:${listener.port}/dev-kit/api/network/health`, {
      headers: { Authorization: `Bearer ${nextToken}` },
    })
    expect(current.status).toBe(200)
  })
})
