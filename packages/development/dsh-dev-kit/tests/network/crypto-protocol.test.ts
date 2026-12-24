import { describe, expect, it } from 'vitest'
import {
  deriveNodeId,
  deriveSessionKeys,
  fingerprint,
  gatewayAuthMessage,
  generateEphemeralKeyPair,
  generateIdentity,
  handshakeMessage,
  joinKeyProof,
  normalizeNetworkId,
  normalizeNodeId,
  normalizePublicKeyHex,
  nonceFor,
  openPayload,
  randomHex,
  sealPayload,
  signHex,
  stunMessage,
  validIdentity,
  verifyHexSignature,
  verifyJoinKeyProof,
  verifySelfCertifyingNodeId,
} from '../../src/network/crypto.js'
import {
  ACK_FLAG_SACK,
  ARQ_RECEIVE_WINDOW_PACKETS,
  ARQ_SACK_BITMAP_BYTES,
  ARQ_SEQUENCE_HALF,
  ARQ_SEQUENCE_MODULUS,
  MAX_MUX_PAYLOAD_BYTES,
  MuxType,
  WireType,
  decodeMuxFrame,
  decodeWireFrame,
  decodeWireHeaderOnly,
  encodeHeader,
  encodeMuxFrame,
  arqSequenceDistance,
  encodeSackBitmap,
  decodeSackBitmap,
  encodeWireFrame,
  endpointKey,
  parseEndpoint,
  parseEndpointKey,
  parseHandshakeEnvelope,
  parsePeerPresence,
  peerEndpoints,
} from '../../src/network/protocol.js'
import { PeerStream } from '../../src/network/peer-stream.js'

const NETWORK_ID = '0123456789abcdef0123456789abcdef'

describe('crypto identity and session primitives', () => {
  it('generates self-certifying identities and validates storage shape', () => {
    const identity = generateIdentity()
    expect(identity.nodeId).toBe(deriveNodeId(identity.publicKeyHex))
    expect(normalizeNodeId(identity.nodeId.toUpperCase())).toBe(identity.nodeId)
    expect(normalizePublicKeyHex(identity.publicKeyHex.toUpperCase())).toBe(identity.publicKeyHex)
    expect(normalizeNetworkId(NETWORK_ID.toUpperCase())).toBe(NETWORK_ID)
    expect(normalizeNodeId(123)).toBeUndefined()
    expect(normalizeNodeId('xyz')).toBeUndefined()
    expect(validIdentity(identity)).toBe(true)
    expect(verifySelfCertifyingNodeId(identity.nodeId, identity.publicKeyHex)).toBe(true)
    expect(verifySelfCertifyingNodeId('0000000000000000', identity.publicKeyHex)).toBe(false)
    expect(verifySelfCertifyingNodeId('bad', identity.publicKeyHex)).toBe(false)
    expect(() => deriveNodeId('bad')).toThrow(TypeError)
    expect(validIdentity(null)).toBe(false)
    expect(validIdentity({ ...identity, nodeId: 'bad' })).toBe(false)
    expect(validIdentity({ ...identity, privateKeyHex: 'zz' })).toBe(false)
    expect(validIdentity({ ...identity, nodeId: '0000000000000000' })).toBe(false)
  })

  it('signs and verifies messages, rejecting malformed or altered signatures', () => {
    const identity = generateIdentity()
    const other = generateIdentity()
    const sig = signHex('hello', identity)
    expect(verifyHexSignature('hello', identity.publicKeyHex, sig)).toBe(true)
    expect(verifyHexSignature(Buffer.from('hello'), identity.publicKeyHex, sig)).toBe(true)
    expect(verifyHexSignature('hello!', identity.publicKeyHex, sig)).toBe(false)
    expect(verifyHexSignature('hello', other.publicKeyHex, sig)).toBe(false)
    expect(verifyHexSignature('hello', 'bad', sig)).toBe(false)
    expect(verifyHexSignature('hello', identity.publicKeyHex, 'bad')).toBe(false)
    expect(verifyHexSignature('hello', identity.publicKeyHex, 'a'.repeat(128))).toBe(false)
  })

  it('derives matching bidirectional keys and seals payloads with sequence and AAD binding', () => {
    const a = generateEphemeralKeyPair()
    const b = generateEphemeralKeyPair()
    const salt = Buffer.alloc(32, 7)
    const fromA = deriveSessionKeys({
      localEphemeral: a,
      peerEphemeralPublicKeyHex: b.publicKeyHex,
      networkId: NETWORK_ID,
      initiatorId: 'a',
      responderId: 'b',
      salt,
    })
    const fromB = deriveSessionKeys({
      localEphemeral: b,
      peerEphemeralPublicKeyHex: a.publicKeyHex,
      networkId: NETWORK_ID,
      initiatorId: 'a',
      responderId: 'b',
      salt,
    })
    expect(fromA.i2r.key.equals(fromB.i2r.key)).toBe(true)
    expect(fromA.r2i.key.equals(fromB.r2i.key)).toBe(true)
    const aad = Buffer.from('header')
    const sealed = sealPayload(fromA.i2r, 5, aad, Buffer.from('secret'))
    expect(sealed.subarray(0, -16).toString()).not.toContain('secret')
    expect(openPayload(fromB.i2r, 5, aad, sealed)?.toString()).toBe('secret')
    expect(openPayload(fromB.i2r, 6, aad, sealed)).toBeUndefined()
    expect(openPayload(fromB.i2r, 5, Buffer.from('other'), sealed)).toBeUndefined()
    expect(openPayload(fromB.i2r, 5, aad, Buffer.alloc(4))).toBeUndefined()
    expect(() =>
      deriveSessionKeys({
        localEphemeral: a,
        peerEphemeralPublicKeyHex: 'bad',
        networkId: NETWORK_ID,
        initiatorId: 'a',
        responderId: 'b',
        salt,
      }),
    ).toThrow(TypeError)
    const nonce = nonceFor(Buffer.from([1, 2, 3, 4]), 0x1_0000_0002)
    expect([...nonce]).toEqual([1, 2, 3, 4, 0, 0, 0, 2, 0, 0, 0, 1])
  })

  it('proves join keys, formats signed messages and fingerprints keys', () => {
    const proof = joinKeyProof('join-key', NETWORK_ID, 'node', 'challenge')
    expect(verifyJoinKeyProof('join-key', NETWORK_ID, 'node', 'challenge', proof)).toBe(true)
    expect(verifyJoinKeyProof('other', NETWORK_ID, 'node', 'challenge', proof)).toBe(false)
    expect(verifyJoinKeyProof('', NETWORK_ID, 'node', 'challenge', proof)).toBe(false)
    expect(verifyJoinKeyProof('join-key', NETWORK_ID, 'node', 'challenge', 'bad')).toBe(false)
    expect(randomHex(8)).toMatch(/^[0-9a-f]{16}$/)
    expect(gatewayAuthMessage('n', 'id', 'c', 1).toString()).toContain('dsh-net-gw-auth-v1|n|id|c|1')
    expect(stunMessage('n', 'id', 'nonce', 2).toString()).toContain('dsh-net-stun-v1|n|id|nonce|2')
    expect(
      handshakeMessage({
        kind: 'hello',
        networkId: 'n',
        fromId: 'a',
        toId: 'b',
        ephemeralPublicKeyHex: 'e',
        nonceHex: 'x',
        ts: 3,
      }).toString(),
    ).toContain('dsh-net-hs-v1|hello|n|a|b|e|x|3')
    const identity = generateIdentity()
    expect(fingerprint(identity.publicKeyHex)).toMatch(/^[0-9a-f]{16}$/)
    expect(fingerprint('raw')).toMatch(/^[0-9a-f]{16}$/)
  })
})

describe('wire, mux, handshake and presence codecs', () => {
  const src = '0123456789abcdef'
  const dst = 'fedcba9876543210'

  it('encodes and decodes wire frames and headers', () => {
    const header = encodeHeader({ type: WireType.DATA, src, dst, seq: 1, ack: 2, dataSeq: 3, flags: 4 })
    expect(header).toHaveLength(36)
    const frame = encodeWireFrame({
      type: WireType.HELLO,
      src,
      dst,
      seq: 1,
      ack: 2,
      dataSeq: 3,
      flags: 4,
      payload: Buffer.from('hi'),
    })
    const decoded = decodeWireFrame(frame)
    expect(decoded).toMatchObject({ type: WireType.HELLO, src, dst, seq: 1, ack: 2, dataSeq: 3, flags: 4 })
    expect(decoded?.payload.toString()).toBe('hi')
    expect(decodeWireHeaderOnly(frame.subarray(0, 36))).toMatchObject({ type: WireType.HELLO, src, dst })
    expect(decodeWireHeaderOnly(new Uint8Array(frame.subarray(0, 36)))).toMatchObject({ src })
    expect(decodeWireFrame(Buffer.alloc(4))).toBeUndefined()
    const badMagic = Buffer.from(frame)
    badMagic.writeUInt16BE(0, 0)
    expect(decodeWireFrame(badMagic)).toBeUndefined()
    expect(decodeWireHeaderOnly(badMagic)).toBeUndefined()
    const badType = Buffer.from(frame)
    badType.writeUInt8(99, 3)
    expect(decodeWireFrame(badType)).toBeUndefined()
    expect(decodeWireHeaderOnly(badType)).toBeUndefined()
    expect(decodeWireFrame(Buffer.alloc(70 * 1024))).toBeUndefined()
    expect(() => encodeHeader({ type: 1, src: 'bad', dst, seq: 0, ack: 0, dataSeq: 0, flags: 0 })).toThrow(TypeError)
    expect(() => encodeHeader({ type: 1, src, dst, seq: -1, ack: 0, dataSeq: 0, flags: 0 })).toThrow(RangeError)
  })

  it('encodes and decodes 32-byte SACK bitmaps within the receive window', () => {
    const seen = [6, 7, 205, 300, 1000]
    const bitmap = encodeSackBitmap(seen, 5)
    expect(bitmap.length).toBe(ARQ_SACK_BITMAP_BYTES)
    expect(ARQ_RECEIVE_WINDOW_PACKETS).toBe(ARQ_SACK_BITMAP_BYTES * 8)
    expect(decodeSackBitmap(bitmap, 5)).toEqual([6, 7, 205])
    expect(decodeSackBitmap(encodeSackBitmap([6, 261, 262], 5), 5)).toEqual([6, 261])
    expect(decodeSackBitmap(Buffer.alloc(31), 5)).toEqual([])
    expect(ACK_FLAG_SACK).toBe(1)

    // Sequence arithmetic wraps through 0 without emitting 0.
    expect(arqSequenceDistance(ARQ_SEQUENCE_MODULUS, 1)).toBe(1)
    expect(arqSequenceDistance(1, ARQ_SEQUENCE_MODULUS)).toBeGreaterThan(ARQ_SEQUENCE_HALF)
    const wrapped = encodeSackBitmap([1, 2, ARQ_SEQUENCE_MODULUS - 1], ARQ_SEQUENCE_MODULUS)
    expect(decodeSackBitmap(wrapped, ARQ_SEQUENCE_MODULUS)).toEqual([1, 2])
  })

  it('encodes and decodes mux frames within bounds', () => {
    const frame = encodeMuxFrame(MuxType.DATA, 7, Buffer.from('abc'))
    expect(decodeMuxFrame(frame)).toMatchObject({ type: MuxType.DATA, streamId: 7 })
    expect(decodeMuxFrame(frame)?.payload.toString()).toBe('abc')
    expect(decodeMuxFrame(Buffer.alloc(2))).toBeUndefined()
    const badType = Buffer.from(frame)
    badType.writeUInt8(0, 0)
    expect(decodeMuxFrame(badType)).toBeUndefined()
    expect(decodeMuxFrame(Buffer.alloc(2000))).toBeUndefined()
    expect(() => encodeMuxFrame(MuxType.DATA, 1, Buffer.alloc(MAX_MUX_PAYLOAD_BYTES + 1))).toThrow(RangeError)
  })

  it('parses signed handshake envelopes strictly', () => {
    const identity = generateIdentity()
    const envelope = {
      type: 'hello',
      networkId: NETWORK_ID,
      nodeId: identity.nodeId,
      publicKeyHex: identity.publicKeyHex,
      displayName: 'node',
      targetNodeId: src,
      ephemeralPublicKeyHex: 'aa'.repeat(32),
      nonceHex: 'ab'.repeat(16),
      ts: 100,
      signature: 'ab'.repeat(64),
    }
    const parsed = parseHandshakeEnvelope(Buffer.from(JSON.stringify(envelope)))
    expect(parsed?.nodeId).toBe(identity.nodeId)
    expect(parsed?.displayName).toBe('node')
    expect(parseHandshakeEnvelope(Buffer.from('not json'))).toBeUndefined()
    expect(parseHandshakeEnvelope(Buffer.from(JSON.stringify({ ...envelope, type: 'other' })))).toBeUndefined()
    expect(parseHandshakeEnvelope(Buffer.from(JSON.stringify({ ...envelope, networkId: 'bad' })))).toBeUndefined()
    expect(parseHandshakeEnvelope(Buffer.from(JSON.stringify({ ...envelope, nodeId: src })))).toBeUndefined()
    expect(parseHandshakeEnvelope(Buffer.from(JSON.stringify({ ...envelope, nonceHex: 'short' })))).toBeUndefined()
    expect(parseHandshakeEnvelope(Buffer.from(JSON.stringify({ ...envelope, ts: '100' })))).toBeUndefined()
  })

  it('parses endpoints and peer presence', () => {
    expect(parseEndpoint({ host: '1.2.3.4', port: 1 })).toEqual({ host: '1.2.3.4', port: 1 })
    expect(parseEndpoint(null)).toBeUndefined()
    expect(parseEndpoint({ host: '', port: 1 })).toBeUndefined()
    expect(parseEndpoint({ host: '::1', port: 0 })).toBeUndefined()
    expect(parseEndpointKey('1.2.3.4:90')).toEqual({ host: '1.2.3.4', port: 90 })
    expect(parseEndpointKey('[::1]:90')).toEqual({ host: '::1', port: 90 })
    expect(parseEndpointKey('[::1')).toBeUndefined()
    expect(parseEndpointKey('[::1]:bad')).toBeUndefined()
    expect(parseEndpointKey('nohost')).toBeUndefined()
    expect(parseEndpointKey(':90')).toBeUndefined()
    expect(endpointKey({ host: '::1', port: 5 })).toBe('[::1]:5')
    const identity = generateIdentity()
    const presence = {
      nodeId: identity.nodeId,
      displayName: 'Node A',
      publicKeyHex: identity.publicKeyHex,
      protocolVersion: 11,
      pluginVersion: '1.0.0',
      capabilities: ['a', 'a'],
      workspaces: [
        { sharedId: 's', path: '/x' },
        { sharedId: 't', path: '/y', title: 'T' },
      ],
      endpoints: {
        udp4: { host: '1.2.3.4', port: 5 },
        udp6: null,
        lan: [
          { host: '192.168.1.2', port: 5 },
          { host: '192.168.1.2', port: 5 },
        ],
      },
      natType: 'cone',
      updatedAt: 1,
    }
    const parsed = parsePeerPresence(presence)
    expect(parsed?.capabilities).toEqual(['a'])
    expect(parsed?.endpoints.lan).toHaveLength(1)
    expect(peerEndpoints(parsed)).toHaveLength(2)
    expect(peerEndpoints(null)).toEqual([])
    expect(parsePeerPresence(null)).toBeUndefined()
    expect(parsePeerPresence({ ...presence, publicKeyHex: 'bad' })).toBeUndefined()
    expect(parsePeerPresence({ ...presence, displayName: 1 })).toBeUndefined()
    expect(parsePeerPresence({ ...presence, description: '  macOS laptop  ' })?.description).toBe('macOS laptop')
    expect(parsePeerPresence({ ...presence, description: '  mac\nXcode\u202e  ' })?.description).toBe('mac Xcode')
    expect(parsePeerPresence({ ...presence, description: 'z'.repeat(400) })?.description).toHaveLength(200)
    expect(parsePeerPresence({ ...presence, description: '   ' })).not.toHaveProperty('description')
    expect(parsePeerPresence({ ...presence, description: 1 })).not.toHaveProperty('description')
    expect(parsePeerPresence({ ...presence, protocolVersion: '6' })).toBeUndefined()
    expect(parsePeerPresence({ ...presence, pluginVersion: '' })).toBeUndefined()
    expect(parsePeerPresence({ ...presence, capabilities: [1] })).toBeUndefined()
    expect(parsePeerPresence({ ...presence, workspaces: 'bad' })).toBeUndefined()
    expect(parsePeerPresence({ ...presence, workspaces: [null] })).toBeUndefined()
    expect(parsePeerPresence({ ...presence, workspaces: [{ sharedId: 1, path: '/x' }] })).toBeUndefined()
    expect(parsePeerPresence({ ...presence, endpoints: null })).toBeUndefined()
    expect(parsePeerPresence({ ...presence, endpoints: { ...presence.endpoints, udp4: 'bad' } })).toBeUndefined()
    expect(parsePeerPresence({ ...presence, endpoints: { ...presence.endpoints, lan: 'bad' } })).toBeUndefined()
    expect(parsePeerPresence({ ...presence, endpoints: { ...presence.endpoints, lan: ['bad'] } })).toBeUndefined()
    expect(parsePeerPresence({ ...presence, natType: 1 })).toBeUndefined()
    expect(parsePeerPresence({ ...presence, updatedAt: 'now' })).toBeUndefined()
    const summary = { version: 'v1', scope: 'default', toolCount: 3, tags: ['computer-use'], updatedAt: 2 }
    expect(parsePeerPresence({ ...presence, toolCatalog: summary })).toMatchObject({ toolCatalog: summary })
    const badVersion = parsePeerPresence({ ...presence, toolCatalog: { ...summary, version: '' } })
    expect(badVersion).toMatchObject({ nodeId: presence.nodeId, displayName: presence.displayName })
    expect(badVersion?.toolCatalog).toBeUndefined()
    const badCount = parsePeerPresence({ ...presence, toolCatalog: { ...summary, toolCount: -1 } })
    expect(badCount).toMatchObject({ nodeId: presence.nodeId, displayName: presence.displayName })
    expect(badCount?.toolCatalog).toBeUndefined()
  })
})

describe('PeerStream', () => {
  const hooks = () => {
    const calls: string[] = []
    return {
      calls,
      sendData: (id: number, chunk: Buffer) => {
        calls.push(`data:${id}:${chunk.toString()}`)
      },
      sendFin: (id: number) => {
        calls.push(`fin:${id}`)
      },
      sendRst: (id: number) => {
        calls.push(`rst:${id}`)
      },
      onClosed: (id: number) => {
        calls.push(`closed:${id}`)
      },
    }
  }

  it('buffers early data, notifies listeners and collects bounded payloads', async () => {
    const h = hooks()
    const stream = new PeerStream(1, 'rpc', h)
    stream.pushData(Buffer.from('ab'))
    stream.pushData(Buffer.from('cd'))
    const first = await new Promise<Buffer>((resolve) => {
      stream.onData((data) => resolve(data))
    })
    expect(first.toString()).toBe('ab')
    let ended = false
    stream.onEnd(() => {
      ended = true
    })
    stream.pushEnd()
    expect(ended).toBe(true)
    expect(stream.isRemoteEnded).toBe(true)
    expect(stream.write('ack')).toBe(true)
    stream.end()
    expect(stream.isClosed).toBe(true)

    const reader = new PeerStream(2, 'exec', h)
    reader.pushData(Buffer.from('hello'))
    reader.pushEnd()
    const collected = reader.collect({ maxBytes: 100, timeoutMs: 1000 })
    await expect(collected).resolves.toEqual(Buffer.from('hello'))

    const overflow = new PeerStream(3, 'rpc', h)
    const tooLarge = overflow.collect({ maxBytes: 3, timeoutMs: 1000 })
    overflow.pushData(Buffer.from('abcd'))
    await expect(tooLarge).rejects.toThrow('stream-too-large')
    expect(h.calls).toContain('rst:3')
    expect(overflow.isClosed).toBe(true)
    overflow.destroy()

    const writer = new PeerStream(4, 'rpc', h)
    expect(writer.write('hi')).toBe(true)
    writer.end('!')
    expect(h.calls).toContain('data:4:hi')
    expect(h.calls).toContain('data:4:!')
    expect(h.calls).toContain('fin:4')
    expect(writer.isLocalEnded).toBe(true)
    writer.end()
    writer.write('ignored')

    const closed = new PeerStream(5, 'rpc', h)
    let closeError: Error | undefined
    closed.onClose((error) => {
      closeError = error
    })
    closed.destroy(new Error('abort'))
    expect(closeError?.message).toBe('abort')
    expect(h.calls).toContain('rst:5')
    closed.onClose((error) => {
      closeError = error
    })
    expect(closeError?.message).toBe('abort')

    const timeout = new PeerStream(6, 'rpc', h)
    await expect(timeout.collect({ maxBytes: 100, timeoutMs: 5 })).rejects.toThrow('stream-timeout')

    const closedCollect = new PeerStream(7, 'rpc', h)
    const waiting = closedCollect.collect({ maxBytes: 100, timeoutMs: 1000 })
    closedCollect.fail(new Error('boom'))
    await expect(waiting).rejects.toThrow('boom')

    const pushedOverflow = new PeerStream(8, 'rpc', h)
    pushedOverflow.pushData(Buffer.alloc(16 * 1024 * 1024 + 1))
    expect(pushedOverflow.isClosed).toBe(true)
  })
})
