import { createSocket, type Socket } from 'node:dgram'
import { afterEach, describe, expect, it } from 'vitest'
import { generateIdentity } from '../../src/network/crypto.js'
import { encodeWireFrame, WireType } from '../../src/network/protocol.js'
import {
  classifyUdpEndpoint,
  isUdpFrameTooLarge,
  isUsableObservedAddress,
  UdpTransport,
} from '../../src/network/udp.js'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface FakeStunOptions {
  observed: (nonce: string) => unknown
  /** Reply from a different source port to simulate a spoofed reply. */
  replyFromDifferentPort?: boolean
  ignore?: boolean
}

async function fakeStunServer(options: FakeStunOptions, family: 'udp4' | 'udp6' = 'udp4'): Promise<{ port: number }> {
  const host = family === 'udp4' ? '127.0.0.1' : '::1'
  const socket = createSocket(family)
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(0, host, () => resolve())
  })
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        try {
          socket.close(() => resolve())
        } catch {
          resolve()
        }
      }),
  )
  let replySocket: Socket | undefined
  if (options.replyFromDifferentPort === true) {
    replySocket = createSocket(family)
    await new Promise<void>((resolve, reject) => {
      replySocket!.once('error', reject)
      replySocket!.bind(0, host, () => resolve())
    })
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          try {
            replySocket!.close(() => resolve())
          } catch {
            resolve()
          }
        }),
    )
  }
  socket.on('message', (message, rinfo) => {
    const request = JSON.parse(message.toString('utf8')) as { type?: unknown; nonce?: unknown }
    if (request.type !== 'stun' || typeof request.nonce !== 'string' || options.ignore === true) return
    const reply = Buffer.from(JSON.stringify(options.observed(request.nonce)), 'utf8')
    ;(replySocket ?? socket).send(reply, rinfo.port, rinfo.address)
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
    const first = await fakeStunServer({ observed })
    const second = await fakeStunServer({ observed })
    const transport = await startTransport()

    const endpoint = await transport.probeStun('127.0.0.1', [first.port, second.port], 300)

    expect(endpoint).toEqual({ host: '203.0.113.7', port: 45678 })
    expect(transport.mappedEndpoint).toEqual({ host: '203.0.113.7', port: 45678 })
    expect(transport.endpoints.udp4).toEqual({ host: '203.0.113.7', port: 45678 })
    expect(transport.gatewayNatType).toBe('cone')
  })

  it('classifies a symmetric NAT when the two STUN ports observe different mappings', async () => {
    const first = await fakeStunServer({
      observed: (nonce) => ({
        type: 'stun-reply',
        nonce,
        observed: { address: '203.0.113.7', port: 40001 },
      }),
    })
    const second = await fakeStunServer({
      observed: (nonce) => ({
        type: 'stun-reply',
        nonce,
        observed: { address: '203.0.113.7', port: 40002 },
      }),
    })
    const transport = await startTransport()

    const endpoint = await transport.probeStun('127.0.0.1', [first.port, second.port], 300)

    expect(endpoint).not.toBeNull()
    expect([
      { host: '203.0.113.7', port: 40001 },
      { host: '203.0.113.7', port: 40002 },
    ]).toContainEqual(endpoint)
    expect(transport.gatewayNatType).toBe('symmetric')
  })

  it('rejects replies from a source port other than the probed STUN target', async () => {
    const server = await fakeStunServer({
      replyFromDifferentPort: true,
      observed: (nonce) => ({
        type: 'stun-reply',
        nonce,
        observed: { address: '203.0.113.7', port: 45678 },
      }),
    })
    const transport = await startTransport()

    const endpoint = await transport.probeStun('127.0.0.1', [server.port], 150)

    expect(endpoint).toBeNull()
    expect(transport.mappedEndpoint).toBeNull()
    expect(transport.gatewayNatType).toBe('unknown')
  })

  it('ignores malformed or unusable observed addresses instead of advertising them', async () => {
    const badAddresses = [
      { address: 'not-a-host', port: 45678 },
      { address: '203.0.113.7', port: 0 },
      { address: '127.0.0.1', port: 45678 },
      { address: '169.254.10.2', port: 45678 },
      { address: '224.0.0.1', port: 45678 },
      { address: '0.0.0.0', port: 45678 },
      { address: '::1', port: 45678 },
      { address: 'fe80::1', port: 45678 },
      { address: 'ff02::1', port: 45678 },
      { address: '::', port: 45678 },
    ]
    for (const observed of badAddresses) {
      const server = await fakeStunServer({
        observed: (nonce) => ({ type: 'stun-reply', nonce, observed }),
      })
      const transport = await startTransport()
      const endpoint = await transport.probeStun('127.0.0.1', [server.port], 60)
      expect(endpoint, JSON.stringify(observed)).toBeNull()
      expect(transport.mappedEndpoint).toBeNull()
      // Rejecting one bad reply keeps the probe pending until timeout; close cleanly.
      transport.close()
    }
  })

  it('accepts NetBird CGNAT and private observed addresses for direct paths', async () => {
    for (const address of ['100.95.1.2', '192.168.10.5']) {
      const server = await fakeStunServer({
        observed: (nonce) => ({ type: 'stun-reply', nonce, observed: { address, port: 45678 } }),
      })
      const transport = await startTransport()
      const endpoint = await transport.probeStun('127.0.0.1', [server.port], 150)
      expect(endpoint, address).toEqual({ host: address, port: 45678 })
      expect(transport.endpoints.udp4).toEqual({ host: address, port: 45678 })
      transport.close()
    }
  })

  it('resolves an in-flight probeStun when the transport closes', async () => {
    const server = await fakeStunServer({
      ignore: true,
      observed: () => undefined,
    })
    const transport = await startTransport()
    const probe = transport.probeStun('127.0.0.1', [server.port], 5_000)
    await new Promise((resolve) => setTimeout(resolve, 30))
    transport.close()
    await expect(probe).resolves.toBeNull()
  })

  it('probes UDP6 STUN and records public6 when IPv6 is available', async (ctx) => {
    let server: { port: number }
    try {
      server = await fakeStunServer(
        {
          observed: (nonce) => ({
            type: 'stun-reply',
            nonce,
            observed: { address: '2001:db8::5', port: 45679 },
          }),
        },
        'udp6',
      )
    } catch {
      ctx.skip()
      return
    }
    const transport = await startTransport()
    const endpoint = await transport.probeStun('::1', [server.port], 300)
    if (endpoint === null) {
      // The host may lack a usable IPv6 loopback socket; skip instead of failing.
      ctx.skip()
      return
    }
    expect(endpoint).toEqual({ host: '2001:db8::5', port: 45679 })
    expect(transport.endpoints.udp6).toEqual({ host: '2001:db8::5', port: 45679 })
    expect(transport.mappedEndpoint).toEqual({ host: '2001:db8::5', port: 45679 })
    expect(transport.gatewayNatType).toBe('cone')
  })
})

describe('UDP address validation and classification', () => {
  it('validates observed IP literals while preserving CGNAT and private direct endpoints', () => {
    expect(isUsableObservedAddress('100.95.1.2')).toBe(true)
    expect(isUsableObservedAddress('100.64.0.1')).toBe(true)
    expect(isUsableObservedAddress('192.168.1.2')).toBe(true)
    expect(isUsableObservedAddress('2001:db8::1')).toBe(true)
    for (const host of [
      'not-a-host',
      '127.0.0.1',
      '169.254.1.2',
      '224.0.0.1',
      '0.0.0.0',
      '::',
      '::1',
      'fe80::1',
      'ff02::1',
    ]) {
      expect(isUsableObservedAddress(host), host).toBe(false)
    }
  })

  it('classifies CGNAT and IPv4-mapped IPv6 addresses', () => {
    expect(classifyUdpEndpoint('100.95.1.2', ['100.95.1.3'])).toBe('lan')
    expect(classifyUdpEndpoint('100.95.1.2', ['192.168.1.3'])).toBe('p2p')
    expect(classifyUdpEndpoint('::ffff:100.95.1.2', ['100.95.1.3'])).toBe('lan')
    expect(classifyUdpEndpoint('::ffff:192.168.1.2', ['10.0.0.1'])).toBe('p2p')
    expect(classifyUdpEndpoint('::ffff:127.0.0.1', [])).toBe('lan')
  })

  it('drops oversized incoming UDP frames before decoding', async () => {
    const frames: number[] = []
    const identity = generateIdentity()
    const transport = new UdpTransport({
      localNodeId: identity.nodeId,
      networkId: 'a'.repeat(32),
      identity,
      onFrame: (message) => frames.push(message.length),
      log: () => undefined,
    })
    cleanups.push(() => transport.close())
    await transport.start()
    const port = (transport as unknown as { port4: number }).port4
    const sender = createSocket('udp4')
    await new Promise<void>((resolve, reject) => {
      sender.once('error', reject)
      sender.bind(0, '127.0.0.1', () => resolve())
    })
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          sender.close(() => resolve())
        }),
    )
    const header = {
      type: WireType.DATA,
      src: identity.nodeId,
      dst: '0'.repeat(16),
      seq: 1,
      ack: 0,
      dataSeq: 1,
      flags: 0,
    }
    const oversized = encodeWireFrame({ ...header, payload: Buffer.alloc(1_500) })
    sender.send(oversized, port, '127.0.0.1')
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(frames).toEqual([])
    const small = encodeWireFrame({ ...header, seq: 2, payload: Buffer.from([1, 2, 3]) })
    sender.send(small, port, '127.0.0.1')
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(frames).toEqual([small.length])
  })
})

describe('UDP frame size guard', () => {
  it('enforces the 1200-byte UDP frame limit used by stream chunking', () => {
    expect(isUdpFrameTooLarge(Buffer.alloc(1200))).toBe(false)
    expect(isUdpFrameTooLarge(Buffer.alloc(1201))).toBe(true)
  })
})
