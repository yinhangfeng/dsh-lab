import { createSocket, type Socket } from 'node:dgram'
import { createServer, connect as connectTcp, type Server } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  gatewayAuthMessage,
  generateIdentity,
  joinKeyProof,
  signHex,
  stunMessage,
  type IdentityKeyPair,
} from '../../src/network/crypto.js'
import { GatewayServer } from '../../src/network/gateway.js'
import { NETWORK_GATEWAY_WS_ROUTE } from '../../src/network/protocol.js'
import { NetworkStore } from '../../src/network/store.js'
import { NETWORK_CAPABILITIES, NETWORK_PROTOCOL_VERSION } from '../../src/network/types.js'
import { connectWebSocket, type MiniWebSocket } from '../../src/network/ws.js'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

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
  identity: IdentityKeyPair
}> {
  const store = new NetworkStore(memoryUnit() as never)
  await store.load()
  const identity = await store.ensureIdentity()
  return { store, identity }
}

function freeTcpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server: Server = createServer()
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

function canBindUdp(port: number, family: 'udp4' | 'udp6' = 'udp4'): Promise<boolean> {
  const socket = createSocket(family)
  return new Promise((resolve) => {
    socket.once('error', () => resolve(false))
    socket.bind(port, family === 'udp4' ? '127.0.0.1' : '::1', () => {
      socket.close(() => resolve(true))
    })
  })
}

async function freeGatewayPort(): Promise<number> {
  for (let attempt = 0; attempt < 30; attempt++) {
    const port = await freeTcpPort()
    if (port >= 65535) continue
    if ((await canBindUdp(port)) && (await canBindUdp(port + 1))) return port
  }
  throw new Error('could not find free TCP+UDP gateway port pair')
}

interface Inbox {
  nextMessage: (
    predicate?: (message: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>
  nextClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>
  messages: Record<string, unknown>[]
}

function trackSocket(ws: MiniWebSocket): Inbox {
  const messages: Record<string, unknown>[] = []
  const pending: Record<string, unknown>[] = []
  const closes: Array<{ code: number; reason: string }> = []
  const messageWaiters: Array<{
    predicate: (message: Record<string, unknown>) => boolean
    resolve: (message: Record<string, unknown>) => void
  }> = []
  const closeWaiters: Array<(value: { code: number; reason: string }) => void> = []
  ws.on('message', (data: string | Buffer) => {
    if (typeof data !== 'string') return
    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      return
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
    const message = parsed as Record<string, unknown>
    messages.push(message)
    const index = messageWaiters.findIndex((waiter) => waiter.predicate(message))
    if (index >= 0) {
      const [waiter] = messageWaiters.splice(index, 1)
      waiter!.resolve(message)
    } else {
      pending.push(message)
    }
  })
  ws.on('close', (code: number, reason: string) => {
    closes.push({ code, reason })
    while (closeWaiters.length > 0) closeWaiters.shift()!({ code, reason })
  })
  return {
    messages,
    nextMessage: (predicate = () => true, timeoutMs = 2_000) => {
      const existingIndex = pending.findIndex(predicate)
      if (existingIndex >= 0) {
        const [existing] = pending.splice(existingIndex, 1)
        return Promise.resolve(existing!)
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = messageWaiters.indexOf(waiter)
          if (index >= 0) messageWaiters.splice(index, 1)
          reject(new Error('timeout waiting for gateway message'))
        }, timeoutMs)
        timer.unref?.()
        const waiter = {
          predicate,
          resolve: (message: Record<string, unknown>) => {
            clearTimeout(timer)
            resolve(message)
          },
        }
        messageWaiters.push(waiter)
      })
    },
    nextClose: (timeoutMs = 2_000) => {
      if (closes.length > 0) return Promise.resolve(closes[0]!)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for gateway close')), timeoutMs)
        timer.unref?.()
        closeWaiters.push((value) => {
          clearTimeout(timer)
          resolve(value)
        })
      })
    },
  }
}

async function openClient(url: string, headers?: Record<string, string>): Promise<{ ws: MiniWebSocket; inbox: Inbox }> {
  const ws = await connectWebSocket(url, headers === undefined ? {} : { headers })
  cleanups.push(() => {
    ws.destroy()
  })
  return { ws, inbox: trackSocket(ws) }
}

function authPayload(
  identity: IdentityKeyPair,
  networkId: string,
  challenge: string,
  joinKey: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const ts = Date.now()
  const base = {
    type: 'auth',
    challenge,
    ts,
    networkId,
    nodeId: identity.nodeId,
    publicKeyHex: identity.publicKeyHex,
    signature: signHex(gatewayAuthMessage(networkId, identity.nodeId, challenge, ts), identity),
    protocolVersion: NETWORK_PROTOCOL_VERSION,
    capabilities: [...NETWORK_CAPABILITIES],
    displayName: 'Member',
    pluginVersion: '0.4.4',
    workspaces: [],
    endpoints: { udp4: null, udp6: null, lan: [] },
    natType: 'unknown',
    joinKeyProof: joinKeyProof(joinKey, networkId, identity.nodeId, challenge),
    ...overrides,
  }
  if (
    overrides.signature === undefined &&
    (overrides.nodeId !== undefined || overrides.networkId !== undefined || overrides.ts !== undefined)
  ) {
    const nodeId = String(base.nodeId)
    const network = String(base.networkId)
    base.signature = signHex(gatewayAuthMessage(network, nodeId, challenge, Number(base.ts)), identity)
  }
  return base
}

async function setupGateway(options: { pendingApproval?: boolean } = {}) {
  const { store, identity } = await createStore()
  const port = await freeGatewayPort()
  const networkId = 'a'.repeat(32)
  const joinKey = 'A'.repeat(43)
  const gateway = new GatewayServer({
    networkId,
    joinKey,
    bindHost: '127.0.0.1',
    port,
    pendingApproval: options.pendingApproval ?? false,
    identity,
    store,
    log: () => undefined,
  })
  await gateway.start()
  cleanups.push(() => gateway.stop())
  const wsUrl = `ws://127.0.0.1:${port}${NETWORK_GATEWAY_WS_ROUTE}`
  return { gateway, store, identity, port, networkId, joinKey, wsUrl }
}

describe('GatewayServer handshake rejection branches', () => {
  it('rejects malformed, expired and unauthorized auth messages with the expected codes', async () => {
    const { gateway, networkId, joinKey, wsUrl } = await setupGateway()
    const client = generateIdentity()
    const cases: Array<{ expected: string; overrides: (challenge: string) => Record<string, unknown> }> = [
      { expected: 'challenge-invalid', overrides: () => ({ challenge: '0'.repeat(32) }) },
      { expected: 'auth-expired', overrides: () => ({ ts: Date.now() - 10 * 60_000 }) },
      { expected: 'network-mismatch', overrides: () => ({ networkId: 'c'.repeat(32) }) },
      {
        expected: 'identity-invalid',
        overrides: () => ({ nodeId: '0'.repeat(16), publicKeyHex: 'cd'.repeat(32) }),
      },
      { expected: 'signature-invalid', overrides: () => ({ signature: '0'.repeat(128) }) },
      { expected: 'protocol-mismatch', overrides: () => ({ protocolVersion: NETWORK_PROTOCOL_VERSION + 1 }) },
      { expected: 'capabilities-mismatch', overrides: () => ({ capabilities: [] }) },
      {
        expected: 'presence-invalid',
        overrides: () => ({ endpoints: { udp4: { host: 'not-an-ip', port: 1 }, udp6: null, lan: [] } }),
      },
      { expected: 'join-key-required', overrides: () => ({ joinKeyProof: '0'.repeat(64) }) },
    ]
    for (const entry of cases) {
      const { ws, inbox } = await openClient(wsUrl)
      const challengeMessage = await inbox.nextMessage((message) => message.type === 'challenge')
      const challenge = String(challengeMessage.challenge)
      ws.sendText(JSON.stringify(authPayload(client, networkId, challenge, joinKey, entry.overrides(challenge))))
      const error = await inbox.nextMessage((message) => message.type === 'error')
      expect(error.code, entry.expected).toBe(entry.expected)
      const closed = await inbox.nextClose()
      expect(closed.code).toBe(4003)
    }
    expect(gateway.members().some((member) => member.nodeId === client.nodeId)).toBe(false)
  })
})

describe('GatewayServer member lifecycle', () => {
  it('enforces pending approval, approve/pause/revoke/remove and revoked reconnects', async () => {
    const { gateway, networkId, joinKey, wsUrl } = await setupGateway({ pendingApproval: true })
    const client = generateIdentity()
    const { ws, inbox } = await openClient(wsUrl)
    const challenge = String((await inbox.nextMessage((message) => message.type === 'challenge')).challenge)
    ws.sendText(JSON.stringify(authPayload(client, networkId, challenge, joinKey)))

    const welcome = await inbox.nextMessage((message) => message.type === 'welcome')
    expect(welcome.state).toBe('pending')
    expect(gateway.members().find((member) => member.nodeId === client.nodeId)).toMatchObject({
      state: 'pending',
      online: true,
      presence: null,
    })

    await gateway.approveMember(client.nodeId)
    expect((await inbox.nextMessage((message) => message.type === 'state')).state).toBe('authorized')
    expect(gateway.members().find((member) => member.nodeId === client.nodeId)).toMatchObject({
      state: 'authorized',
      online: true,
    })
    expect(gateway.members().find((member) => member.nodeId === client.nodeId)?.presence).not.toBeNull()

    await gateway.pauseMember(client.nodeId)
    expect((await inbox.nextMessage((message) => message.type === 'state')).state).toBe('paused')
    expect(gateway.members().find((member) => member.nodeId === client.nodeId)).toMatchObject({
      state: 'paused',
      presence: null,
    })
    expect(ws.open).toBe(true)

    await gateway.approveMember(client.nodeId)
    expect((await inbox.nextMessage((message) => message.type === 'state')).state).toBe('authorized')

    await gateway.revokeMember(client.nodeId)
    expect((await inbox.nextMessage((message) => message.type === 'state')).state).toBe('revoked')
    const closed = await inbox.nextClose()
    expect(closed).toMatchObject({ code: 4003, reason: 'revoked' })

    const revokedConnection = await openClient(wsUrl)
    const revokedChallenge = String(
      (await revokedConnection.inbox.nextMessage((message) => message.type === 'challenge')).challenge,
    )
    revokedConnection.ws.sendText(JSON.stringify(authPayload(client, networkId, revokedChallenge, joinKey)))
    expect((await revokedConnection.inbox.nextMessage((message) => message.type === 'state')).state).toBe('revoked')
    expect((await revokedConnection.inbox.nextMessage((message) => message.type === 'error')).code).toBe('revoked')

    await gateway.removeMember(client.nodeId)
    const rejoined = await openClient(wsUrl)
    const rejoinChallenge = String(
      (await rejoined.inbox.nextMessage((message) => message.type === 'challenge')).challenge,
    )
    rejoined.ws.sendText(JSON.stringify(authPayload(client, networkId, rejoinChallenge, joinKey)))
    const rejoinWelcome = await rejoined.inbox.nextMessage((message) => message.type === 'welcome')
    expect(rejoinWelcome.state).toBe('pending')

    await expect(gateway.approveMember(gateway.members()[0]!.nodeId)).rejects.toThrow('cannot-change-self')
    await expect(gateway.removeMember('0'.repeat(16))).rejects.toThrow('member-not-found')
  })

  it('replaces a duplicate member connection with 4001', async () => {
    const { gateway, networkId, joinKey, wsUrl } = await setupGateway()
    const client = generateIdentity()
    const first = await openClient(wsUrl)
    const firstChallenge = String((await first.inbox.nextMessage((message) => message.type === 'challenge')).challenge)
    first.ws.sendText(JSON.stringify(authPayload(client, networkId, firstChallenge, joinKey)))
    expect((await first.inbox.nextMessage((message) => message.type === 'welcome')).state).toBe('authorized')

    const second = await openClient(wsUrl)
    const secondChallenge = String(
      (await second.inbox.nextMessage((message) => message.type === 'challenge')).challenge,
    )
    second.ws.sendText(JSON.stringify(authPayload(client, networkId, secondChallenge, joinKey)))
    expect((await second.inbox.nextMessage((message) => message.type === 'welcome')).state).toBe('authorized')
    expect(await first.inbox.nextClose()).toMatchObject({ code: 4001, reason: 'replaced' })
    expect(gateway.members().find((member) => member.nodeId === client.nodeId)?.online).toBe(true)
  })
})

describe('GatewayServer upgrade and STUN boundaries', () => {
  it('validates WebSocket Upgrade Host and Origin headers', async () => {
    const { port, wsUrl } = await setupGateway()
    await expect(connectWebSocket(wsUrl, { headers: { Origin: 'http://evil.example' } })).rejects.toThrow(
      'websocket-upgrade-rejected:403',
    )
    const sameOrigin = await openClient(wsUrl, { Origin: `http://127.0.0.1:${port}` })
    expect(await sameOrigin.inbox.nextMessage((message) => message.type === 'challenge')).toBeDefined()

    const raw = await new Promise<string>((resolve, reject) => {
      const socket = connectTcp(port, '127.0.0.1')
      let data = ''
      socket.setTimeout(1_000, () => socket.destroy(new Error('timeout')))
      socket.on('connect', () => {
        socket.write(
          `GET ${NETWORK_GATEWAY_WS_ROUTE} HTTP/1.1\r\nHost: bad/host\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        )
      })
      socket.on('data', (chunk) => {
        data += chunk.toString('utf8')
        if (data.includes('\r\n\r\n')) socket.end()
      })
      socket.on('close', () => resolve(data))
      socket.on('error', reject)
    })
    expect(raw.startsWith('HTTP/1.1 403')).toBe(true)
  })

  it('answers STUN only for authorized gateway members', async () => {
    const { gateway, store, networkId } = await setupGateway()
    const clientIdentity = generateIdentity()
    const client = createSocket('udp4')
    await new Promise<void>((resolve, reject) => {
      client.once('error', reject)
      client.bind(0, '127.0.0.1', () => resolve())
    })
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          client.close(() => resolve())
        }),
    )
    const clientPort = client.address()
    if (typeof clientPort === 'string') throw new Error('unexpected socket address')
    const replies: Record<string, unknown>[] = []
    client.on('message', (message) => {
      try {
        replies.push(JSON.parse(message.toString('utf8')) as Record<string, unknown>)
      } catch {
        // ignore malformed
      }
    })
    const targetPort = gateway.boundUdpPorts[0]
    expect(targetPort).toBeDefined()
    const sendProbe = (nonce: string): void => {
      const ts = Date.now()
      const payload = {
        type: 'stun',
        networkId,
        nodeId: clientIdentity.nodeId,
        publicKeyHex: clientIdentity.publicKeyHex,
        nonce,
        ts,
        signature: signHex(stunMessage(networkId, clientIdentity.nodeId, nonce, ts), clientIdentity),
      }
      client.send(Buffer.from(JSON.stringify(payload), 'utf8'), targetPort, '127.0.0.1')
    }

    sendProbe('1'.repeat(32))
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(replies).toEqual([])

    await store.upsertGatewayMember({
      nodeId: clientIdentity.nodeId,
      displayName: 'Member',
      publicKeyHex: clientIdentity.publicKeyHex,
      state: 'authorized',
      joinedAt: Date.now(),
      updatedAt: Date.now(),
    })
    sendProbe('2'.repeat(32))
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for STUN reply')), 1_000)
      const wait = (): void => {
        if (replies.length > 0) {
          clearTimeout(timer)
          resolve()
          return
        }
        setTimeout(wait, 10)
      }
      wait()
    })
    expect(replies[0]).toEqual({
      type: 'stun-reply',
      nonce: '2'.repeat(32),
      observed: { address: '127.0.0.1', port: clientPort.port },
    })
  })
})

describe('GatewayServer lifecycle surface', () => {
  it('reports running, bound url and udp ports, and records a listen failure', async () => {
    const { gateway, port, identity, store, networkId, joinKey } = await setupGateway()
    expect(gateway.running).toBe(true)
    expect(gateway.boundUrl).toBe(`http://127.0.0.1:${port}`)
    expect(gateway.lastError).toBeNull()
    expect(gateway.boundUdpPorts.length).toBeGreaterThan(0)
    await gateway.start()
    expect(gateway.running).toBe(true)

    const blocked = new GatewayServer({
      networkId,
      joinKey,
      bindHost: '127.0.0.1',
      port,
      pendingApproval: false,
      identity,
      store,
      log: () => undefined,
    })
    await expect(blocked.start()).rejects.toThrow()
    expect(blocked.lastError).toMatch(/EADDRINUSE/)
    expect(blocked.running).toBe(false)
    expect(blocked.boundUrl).toBe(`http://127.0.0.1:${port}`)

    await gateway.stop()
    expect(gateway.running).toBe(false)
    await gateway.stop()
    expect(gateway.running).toBe(false)
  })
})
