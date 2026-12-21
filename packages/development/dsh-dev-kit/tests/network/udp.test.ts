import { createSocket } from 'node:dgram'
import { afterEach, describe, expect, it } from 'vitest'
import { generateIdentity } from '../../src/network/crypto.js'
import { UdpTransport } from '../../src/network/udp.js'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fakeStunServer(observed: (nonce: string) => unknown): Promise<{ port: number }> {
  const socket = createSocket('udp4')
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(0, '127.0.0.1', () => resolve())
  })
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        socket.close(() => resolve())
      }),
  )
  socket.on('message', (message, rinfo) => {
    const request = JSON.parse(message.toString('utf8')) as { type?: unknown; nonce?: unknown }
    if (request.type !== 'stun' || typeof request.nonce !== 'string') return
    socket.send(Buffer.from(JSON.stringify(observed(request.nonce)), 'utf8'), rinfo.port, rinfo.address)
  })
  const address = socket.address()
  if (typeof address === 'string') throw new Error('unexpected socket address')
  return { port: address.port }
}

async function startTransport(): Promise<UdpTransport> {
  const identity = generateIdentity()
  const transport = new UdpTransport({
    localNodeId: identity.nodeId,
    networkId: 'a'.repeat(32),
    identity,
    onFrame: () => undefined,
    log: () => undefined,
  })
  cleanups.push(() => transport.close())
  await transport.start()
  return transport
}

describe('UDP STUN probing', () => {
  it('uses the observed mapping from both STUN replies and classifies a cone NAT', async () => {
    const observed = (nonce: string) => ({
      type: 'stun-reply',
      nonce,
      observed: { address: '203.0.113.7', port: 45678 },
    })
    const first = await fakeStunServer(observed)
    const second = await fakeStunServer(observed)
    const transport = await startTransport()

    const endpoint = await transport.probeStun('127.0.0.1', [first.port, second.port], 300)

    expect(endpoint).toEqual({ host: '203.0.113.7', port: 45678 })
    expect(transport.mappedEndpoint).toEqual({ host: '203.0.113.7', port: 45678 })
    expect(transport.endpoints.udp4).toEqual({ host: '203.0.113.7', port: 45678 })
    expect(transport.gatewayNatType).toBe('cone')
  })

  it('classifies a symmetric NAT when the two STUN ports observe different mappings', async () => {
    const first = await fakeStunServer((nonce) => ({
      type: 'stun-reply',
      nonce,
      observed: { address: '203.0.113.7', port: 40001 },
    }))
    const second = await fakeStunServer((nonce) => ({
      type: 'stun-reply',
      nonce,
      observed: { address: '203.0.113.7', port: 40002 },
    }))
    const transport = await startTransport()

    const endpoint = await transport.probeStun('127.0.0.1', [first.port, second.port], 300)

    expect(endpoint).not.toBeNull()
    expect([
      { host: '203.0.113.7', port: 40001 },
      { host: '203.0.113.7', port: 40002 },
    ]).toContainEqual(endpoint)
    expect(transport.gatewayNatType).toBe('symmetric')
  })

  it('ignores malformed observed addresses instead of advertising the STUN server', async () => {
    const server = await fakeStunServer((nonce) => ({
      type: 'stun-reply',
      nonce,
      observed: { address: 'not-a-host', port: 0 },
    }))
    const transport = await startTransport()

    const endpoint = await transport.probeStun('127.0.0.1', [server.port], 100)

    expect(endpoint).toBeNull()
    expect(transport.mappedEndpoint).toBeNull()
    expect(transport.gatewayNatType).toBe('unknown')
  })
})
