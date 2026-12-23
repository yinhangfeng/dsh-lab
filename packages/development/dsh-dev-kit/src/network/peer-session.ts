import {
  deriveSessionKeys,
  generateEphemeralKeyPair,
  handshakeMessage,
  normalizeNetworkId,
  randomHex,
  sealPayload,
  openPayload,
  signHex,
  verifyHexSignature,
  type EphemeralKeyPair,
  type IdentityKeyPair,
  type SessionCipher,
  type SessionKeys,
} from './crypto.js'
import {
  ACK_FLAG_SACK,
  ARQ_ACK_BATCH_PACKETS,
  ARQ_ACK_DELAY_MS,
  ARQ_MAX_RTO_MS,
  ARQ_MIN_RTO_MS,
  ARQ_RECEIVE_WINDOW_PACKETS,
  ARQ_RTO_MS,
  ARQ_SEQUENCE_HALF,
  ARQ_TICK_MS,
  ARQ_WINDOW_INITIAL_PACKETS,
  ARQ_WINDOW_MAX_PACKETS,
  arqSequenceDistance,
  HANDSHAKE_RETRY_MS,
  HANDSHAKE_TIMEOUT_MS,
  MAX_MUX_PAYLOAD_BYTES,
  MAX_STREAMS_PER_SESSION,
  MAX_UDP_FRAME_BYTES,
  MAX_UDP_MUX_PAYLOAD_BYTES,
  MUX_HEADER_BYTES,
  MuxType,
  PEER_IDLE_TIMEOUT_MS,
  PEER_PING_INTERVAL_MS,
  PEER_PUNCH_INTERVAL_MS,
  PEER_UDP_DEMOTE_MS,
  RELAY_STREAM_DATA_CHUNK,
  UDP_STREAM_DATA_CHUNK,
  WIRE_HEADER_BYTES,
  WireType,
  decodeMuxFrame,
  decodeSackBitmap,
  decodeWireFrame,
  encodeHeader,
  encodeMuxFrame,
  encodeSackBitmap,
  encodeWireFrame,
  parseHandshakeEnvelope,
  type HandshakeEnvelope,
  type MuxFrame,
  type UdpEndpoint,
  type WireFrame,
} from './protocol.js'
import { PeerStream, type PeerStreamKind } from './peer-stream.js'
import { readRpcResponse, type RpcResponsePayload } from './rpc-wire.js'

export type PeerTransportPath = 'lan' | 'p2p' | 'relay'
export type PeerSessionState = 'connecting' | 'open' | 'closed'

export interface PeerSessionPeer {
  nodeId: string
  publicKeyHex: string
  displayName: string
}

export interface WireVia {
  kind: 'gateway' | 'udp'
  endpoint?: UdpEndpoint
}

export interface PeerSessionEvent {
  type: 'open' | 'path' | 'close' | 'error' | 'rtt'
  path?: PeerTransportPath
  error?: Error
  rttMs?: number
  reason?: string
}

export interface PeerSessionOptions {
  local: IdentityKeyPair
  networkId: string
  peer: PeerSessionPeer
  now?: () => number
  sendGateway: (frame: Buffer) => boolean
  sendUdp: (frame: Buffer, endpoint: UdpEndpoint) => boolean
  isGatewayReady: () => boolean
  verifyPeerKey: (nodeId: string, publicKeyHex: string) => boolean
  classifyUdp: (endpoint: UdpEndpoint) => 'lan' | 'p2p'
  onOpenStream: (kind: PeerStreamKind, stream: PeerStream) => boolean
  onEvent?: (event: PeerSessionEvent) => void
  log?: (message: string) => void
}

interface UnackedPacket {
  dataSeq: number
  payload: Buffer
  firstSentAt: number
  lastSentAt: number
  rto: number
  tries: number
}

interface OpeningStream {
  resolve: (stream: PeerStream) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const OUTBOUND_HIGH_WATER_BYTES = 1024 * 1024
const OUTBOUND_LOW_WATER_BYTES = 512 * 1024
const MAX_UDP_MUX_FRAME_BYTES = MUX_HEADER_BYTES + MAX_UDP_MUX_PAYLOAD_BYTES

function networkError(code: string, message = code): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
}

/**
 * One authenticated, encrypted, path-independent peer session.
 *
 * Responsibilities:
 * - Ed25519-signed X25519 handshake (HELLO / HELLO_ACK) and TOFU check through the callback.
 * - AES-256-GCM sealing with monotonic per-direction counters; routing header is AAD.
 * - A small cumulative-ACK sliding-window ARQ; unacked mux frames are retransmitted across
 *   path switches (gateway relay <-> UDP direct).
 * - Stream multiplexing over ARQ for RPC and exec byte streams.
 */
export class PeerSession {
  readonly peer: PeerSessionPeer
  private readonly options: PeerSessionOptions
  private readonly now: () => number
  private state: PeerSessionState = 'connecting'
  private localEphemeral: EphemeralKeyPair | undefined
  private localNonce = ''
  private helloFrame: Buffer | undefined
  private handshakeStarted = false
  private handshakeStartedAt = 0
  private handshakeLastSentAt = 0
  private lastHelloAck: { key: string; frame: Buffer } | undefined
  private lastInboundHelloTs = 0
  private establishedAt = 0
  private lastError: Error | undefined

  private sendCipher: SessionCipher | undefined
  private recvCipher: SessionCipher | undefined
  private sendSeq = 0
  private highestRecvSeq = 0
  private seenRecvSeqs = new Set<number>()

  private sendDataSeq = 1
  private recvNextDataSeq = 1
  private recvBuffer = new Map<number, Buffer>()
  private outQueue: Buffer[] = []
  private outQueueBytes = 0
  private outboundWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = []
  private unacked = new Map<number, UnackedPacket>()
  private cwnd = ARQ_WINDOW_INITIAL_PACKETS
  private srttMs: number | undefined
  private rttvarMs = 0
  private ackReceived = 0
  private ackTimer: ReturnType<typeof setTimeout> | undefined

  private path: PeerTransportPath = 'relay'
  private pendingDirectPath: PeerTransportPath | undefined
  private udpEndpoint: UdpEndpoint | undefined
  private lastUdpRxAt = 0
  private lastRxAt = 0
  private lastPingSentAt = 0
  private lastPingPayload: Buffer | undefined
  private rttMs: number | undefined

  private endpoints: UdpEndpoint[] = []
  private punchAttempts = 0
  private nextPunchAt = 0
  private timer: ReturnType<typeof setInterval> | undefined

  private readonly streams = new Map<number, PeerStream>()
  private readonly opening = new Map<number, OpeningStream>()
  private nextStreamId: number

  constructor(options: PeerSessionOptions) {
    this.options = options
    this.peer = options.peer
    this.now = options.now ?? Date.now
    this.nextStreamId = options.local.nodeId < options.peer.nodeId ? 1 : 2
  }

  get status(): PeerSessionState {
    return this.state
  }

  get transport(): PeerTransportPath {
    return this.path
  }

  get currentRttMs(): number | undefined {
    return this.rttMs
  }

  get lastFailure(): Error | undefined {
    return this.lastError
  }

  get isOpen(): boolean {
    return this.state === 'open'
  }

  setUdpEndpoints(endpoints: UdpEndpoint[]): void {
    const next = endpoints.filter(
      (endpoint, index) =>
        endpoints.findIndex((other) => other.host === endpoint.host && other.port === endpoint.port) === index,
    )
    this.endpoints = next
    if (this.state === 'connecting' && this.handshakeStarted) {
      // Newly learned candidates can carry a handshake immediately.
      this.sendHandshake()
    }
    if (this.state === 'open' && this.path === 'relay' && next.length > 0) {
      this.nextPunchAt = 0
    }
  }

  /** Start an outbound handshake. Safe to call repeatedly. */
  start(): void {
    if (this.state !== 'connecting' || this.handshakeStarted) return
    this.handshakeStarted = true
    this.handshakeStartedAt = this.now()
    this.ensureEphemeral()
    this.helloFrame = this.buildHelloFrame()
    this.ensureTimer()
    this.sendHandshake()
  }

  handleRaw(frame: WireFrame, via: WireVia): void {
    if (this.state === 'closed') return
    if (frame.src !== this.peer.nodeId || frame.dst !== this.options.local.nodeId) return
    if (frame.type === WireType.HELLO) {
      this.handleHello(frame, via)
      return
    }
    if (frame.type === WireType.HELLO_ACK) {
      this.handleHelloAck(frame, via)
      return
    }
    if (this.state !== 'open') return
    if (via.kind === 'udp' && frame.raw.length > MAX_UDP_FRAME_BYTES) return
    const payload = this.decryptFrame(frame)
    if (payload === undefined) return
    this.lastRxAt = this.now()
    if (via.kind === 'udp' && via.endpoint !== undefined) this.markUdpSeen(via.endpoint)
    switch (frame.type) {
      case WireType.ACK:
        this.handleAck(frame.ack, payload, frame.flags)
        break
      case WireType.DATA:
        this.handleData(frame.dataSeq, payload)
        break
      case WireType.PING:
        this.sendControl(WireType.PONG, payload)
        break
      case WireType.PONG: {
        const sentAt = payload.length >= 8 ? Number(payload.readBigUInt64BE(0)) : undefined
        if (sentAt !== undefined && Number.isFinite(sentAt)) {
          const sample = Math.max(0, this.now() - sentAt)
          this.rttMs = this.rttMs === undefined ? sample : Math.round(this.rttMs * 0.8 + sample * 0.2)
          this.options.onEvent?.({ type: 'rtt', rttMs: this.rttMs })
        }
        break
      }
      case WireType.RST:
      case WireType.BYE:
        this.close(false, 'peer-reset')
        break
      default:
        break
    }
  }

  private ensureEphemeral(): void {
    if (this.localEphemeral !== undefined) return
    this.localEphemeral = generateEphemeralKeyPair()
    this.localNonce = randomHex(16)
  }

  private buildEnvelope(kind: 'hello' | 'hello-ack', ephemeral: EphemeralKeyPair, nonce: string): HandshakeEnvelope {
    const ts = this.now()
    const signature = signHex(
      handshakeMessage({
        kind,
        networkId: this.options.networkId,
        fromId: this.options.local.nodeId,
        toId: this.peer.nodeId,
        ephemeralPublicKeyHex: ephemeral.publicKeyHex,
        nonceHex: nonce,
        ts,
      }),
      this.options.local,
    )
    return {
      type: kind,
      networkId: this.options.networkId,
      nodeId: this.options.local.nodeId,
      publicKeyHex: this.options.local.publicKeyHex,
      displayName: '',
      targetNodeId: this.peer.nodeId,
      ephemeralPublicKeyHex: ephemeral.publicKeyHex,
      nonceHex: nonce,
      ts,
      signature,
    }
  }

  private buildHelloFrame(): Buffer {
    this.ensureEphemeral()
    const envelope = this.buildEnvelope('hello', this.localEphemeral!, this.localNonce)
    const payload = Buffer.from(JSON.stringify(envelope), 'utf8')
    return encodeWireFrame({
      type: WireType.HELLO,
      src: this.options.local.nodeId,
      dst: this.peer.nodeId,
      seq: 0,
      ack: 0,
      dataSeq: 0,
      flags: 0,
      payload,
    })
  }

  private sendHandshake(): void {
    if (this.state !== 'connecting') return
    if (this.options.isGatewayReady()) {
      const sent = this.helloFrame
      if (sent !== undefined) this.options.sendGateway(sent)
    }
    const frame = this.helloFrame
    if (frame !== undefined) {
      for (const endpoint of this.endpoints) this.options.sendUdp(frame, endpoint)
    }
    this.handshakeLastSentAt = this.now()
  }

  private validateEnvelope(frame: WireFrame, expectedKind: 'hello' | 'hello-ack'): HandshakeEnvelope | undefined {
    const envelope = parseHandshakeEnvelope(frame.payload)
    if (envelope === undefined || envelope.type !== expectedKind) return undefined
    if (envelope.networkId !== normalizeNetworkId(this.options.networkId)) return undefined
    if (envelope.nodeId !== this.peer.nodeId) return undefined
    if (envelope.publicKeyHex !== this.peer.publicKeyHex) return undefined
    if (envelope.targetNodeId !== this.options.local.nodeId) return undefined
    if (Math.abs(this.now() - envelope.ts) > 5 * 60_000) return undefined
    if (!this.options.verifyPeerKey(envelope.nodeId, envelope.publicKeyHex)) {
      this.lastError = new Error('peer-identity-mismatch')
      this.options.onEvent?.({ type: 'error', error: this.lastError })
      return undefined
    }
    const valid = verifyHexSignature(
      handshakeMessage({
        kind: expectedKind,
        networkId: envelope.networkId,
        fromId: envelope.nodeId,
        toId: envelope.targetNodeId,
        ephemeralPublicKeyHex: envelope.ephemeralPublicKeyHex,
        nonceHex: envelope.nonceHex,
        ts: envelope.ts,
      }),
      envelope.publicKeyHex,
      envelope.signature,
    )
    return valid ? envelope : undefined
  }

  private handleHello(frame: WireFrame, via: WireVia): void {
    const envelope = this.validateEnvelope(frame, 'hello')
    if (envelope === undefined) return
    const key = `${envelope.ephemeralPublicKeyHex}:${envelope.nonceHex}`
    if (this.lastHelloAck?.key === key) {
      // Retransmitted hello: replay the previous ACK on the observed path.
      this.sendHandshakeFrame(this.lastHelloAck.frame, via)
      return
    }
    if (this.state === 'open') {
      if (envelope.ts <= this.lastInboundHelloTs) return
      // Peer restarted or lost session state; replace the session in place so the engine
      // keeps tracking this same instance instead of retaining an orphaned session.
      this.resetForPeerRestart()
    } else if (this.state === 'connecting') {
      const localLower = this.options.local.nodeId < this.peer.nodeId
      if (localLower && this.handshakeStarted) {
        // Simultaneous initiation: the lexicographically lower node keeps its handshake.
        // Remember the ignored HELLO timestamp so its late delivery after we open is not
        // mistaken for a peer restart and cannot tear down the fresh session.
        this.lastInboundHelloTs = Math.max(this.lastInboundHelloTs, envelope.ts)
        return
      }
    }
    if (this.state === 'closed') return
    this.lastInboundHelloTs = envelope.ts
    // We are the responder: peer is initiator.
    const localEphemeral = generateEphemeralKeyPair()
    const localNonce = randomHex(16)
    this.localEphemeral = localEphemeral
    this.localNonce = localNonce
    const ack = this.buildEnvelope('hello-ack', localEphemeral, localNonce)
    const payload = Buffer.from(JSON.stringify(ack), 'utf8')
    const frameOut = encodeWireFrame({
      type: WireType.HELLO_ACK,
      src: this.options.local.nodeId,
      dst: this.peer.nodeId,
      seq: 0,
      ack: 0,
      dataSeq: 0,
      flags: 0,
      payload,
    })
    this.lastHelloAck = { key, frame: frameOut }
    this.sendHandshakeFrame(frameOut, via)
    const keys = deriveSessionKeys({
      localEphemeral,
      peerEphemeralPublicKeyHex: envelope.ephemeralPublicKeyHex,
      networkId: this.options.networkId,
      initiatorId: this.peer.nodeId,
      responderId: this.options.local.nodeId,
      salt: Buffer.concat([Buffer.from(envelope.nonceHex, 'hex'), Buffer.from(localNonce, 'hex')]),
    })
    this.activate(keys, false, via)
  }

  private handleHelloAck(frame: WireFrame, via: WireVia): void {
    if (this.state !== 'connecting' || !this.handshakeStarted || this.localEphemeral === undefined) return
    const envelope = this.validateEnvelope(frame, 'hello-ack')
    if (envelope === undefined) return
    const keys = deriveSessionKeys({
      localEphemeral: this.localEphemeral,
      peerEphemeralPublicKeyHex: envelope.ephemeralPublicKeyHex,
      networkId: this.options.networkId,
      initiatorId: this.options.local.nodeId,
      responderId: this.peer.nodeId,
      salt: Buffer.concat([Buffer.from(this.localNonce, 'hex'), Buffer.from(envelope.nonceHex, 'hex')]),
    })
    this.activate(keys, true, via)
  }

  private sendHandshakeFrame(frame: Buffer, via: WireVia): void {
    if (via.kind === 'udp' && via.endpoint !== undefined) {
      this.options.sendUdp(frame, via.endpoint)
      return
    }
    if (this.options.isGatewayReady()) {
      this.options.sendGateway(frame)
      return
    }
    // No gateway: answer on UDP if we have any candidate.
    for (const endpoint of this.endpoints) this.options.sendUdp(frame, endpoint)
  }

  /** Tear down old session state without emitting close when the peer restarts. */
  private resetForPeerRestart(): void {
    const error = new Error('replaced-by-peer')
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
    for (const opening of this.opening.values()) {
      clearTimeout(opening.timer)
      opening.reject(error)
    }
    this.opening.clear()
    for (const stream of this.streams.values()) stream.fail(error)
    this.streams.clear()
    this.unacked.clear()
    this.outQueue = []
    this.outQueueBytes = 0
    this.clearOutboundWaiters(error)
    this.clearAckTimer()
    this.recvBuffer.clear()
    this.sendCipher = undefined
    this.recvCipher = undefined
    this.udpEndpoint = undefined
    this.punchAttempts = 0
    this.nextPunchAt = 0
    this.rttMs = undefined
    this.srttMs = undefined
    this.rttvarMs = 0
    this.cwnd = ARQ_WINDOW_INITIAL_PACKETS
    this.pendingDirectPath = undefined
    this.lastError = undefined
    this.handshakeStarted = false
    this.handshakeStartedAt = 0
    this.handshakeLastSentAt = 0
    this.localEphemeral = undefined
    this.localNonce = ''
    this.helloFrame = undefined
    this.lastHelloAck = undefined
    this.lastInboundHelloTs = 0
    this.state = 'connecting'
  }

  private activate(keys: SessionKeys, initiator: boolean, via: WireVia): void {
    if (initiator) {
      this.sendCipher = keys.i2r
      this.recvCipher = keys.r2i
    } else {
      this.sendCipher = keys.r2i
      this.recvCipher = keys.i2r
    }
    this.state = 'open'
    this.lastError = undefined
    this.establishedAt = this.now()
    this.lastRxAt = this.establishedAt
    this.sendSeq = 0
    this.highestRecvSeq = 0
    this.seenRecvSeqs.clear()
    this.sendDataSeq = 1
    this.recvNextDataSeq = 1
    this.recvBuffer.clear()
    this.outQueue = []
    this.outQueueBytes = 0
    this.unacked.clear()
    this.clearOutboundWaiters(new Error('session-reset'))
    this.clearAckTimer()
    this.cwnd = ARQ_WINDOW_INITIAL_PACKETS
    this.srttMs = undefined
    this.rttvarMs = 0
    this.pendingDirectPath = undefined
    if (via.kind === 'udp' && via.endpoint !== undefined) {
      this.udpEndpoint = via.endpoint
      this.path = this.options.classifyUdp(via.endpoint)
      this.lastUdpRxAt = this.establishedAt
    } else {
      this.path = 'relay'
      this.nextPunchAt = this.establishedAt
    }
    this.punchAttempts = 0
    this.ensureTimer()
    this.sendControl(WireType.PING, this.pingPayload())
    this.options.onEvent?.({ type: 'open', path: this.path })
  }

  private decryptFrame(frame: WireFrame): Buffer | undefined {
    if (this.recvCipher === undefined) return undefined
    if (frame.seq === 0) return undefined
    if (this.highestRecvSeq - frame.seq > 2048) return undefined
    if (this.seenRecvSeqs.has(frame.seq)) return undefined
    const aad = frame.raw.subarray(0, WIRE_HEADER_BYTES)
    const sealed = frame.raw.subarray(WIRE_HEADER_BYTES)
    const payload = openPayload(this.recvCipher, frame.seq, aad, sealed)
    if (payload === undefined) return undefined
    this.seenRecvSeqs.add(frame.seq)
    if (frame.seq > this.highestRecvSeq) this.highestRecvSeq = frame.seq
    if (this.seenRecvSeqs.size > 4096) {
      const cutoff = this.highestRecvSeq - 2048
      for (const seq of this.seenRecvSeqs) if (seq < cutoff) this.seenRecvSeqs.delete(seq)
    }
    return payload
  }

  private nextSeq(): number {
    this.sendSeq = (this.sendSeq + 1) >>> 0
    if (this.sendSeq === 0) this.sendSeq = 1
    return this.sendSeq
  }

  private sealFrame(type: number, payload: Buffer, ack: number, dataSeq: number, flags = 0): Buffer {
    if (this.sendCipher === undefined) throw new Error('session-not-open')
    const seq = this.nextSeq()
    const headerInput = {
      type,
      src: this.options.local.nodeId,
      dst: this.peer.nodeId,
      seq,
      ack,
      dataSeq,
      flags,
    }
    const header = encodeHeader(headerInput)
    const sealed = sealPayload(this.sendCipher, seq, header, payload)
    return Buffer.concat([header, sealed])
  }

  private sendFrame(buffer: Buffer): boolean {
    if (this.state !== 'open') return false
    const canUdp = buffer.length <= MAX_UDP_FRAME_BYTES
    if (canUdp && this.udpEndpoint !== undefined && this.path !== 'relay') {
      if (this.options.sendUdp(buffer, this.udpEndpoint)) return true
    }
    if (this.options.isGatewayReady() && this.options.sendGateway(buffer)) return true
    if (canUdp && this.udpEndpoint !== undefined && this.options.sendUdp(buffer, this.udpEndpoint)) return true
    return false
  }

  private sendControl(type: number, payload: Buffer = Buffer.alloc(0), flags = 0): boolean {
    if (this.state !== 'open' || this.sendCipher === undefined) return false
    let frame: Buffer
    try {
      frame = this.sealFrame(type, payload, this.recvNextDataSeq, 0, flags)
    } catch {
      return false
    }
    return this.sendFrame(frame)
  }

  private sendDataPacket(packet: UnackedPacket): boolean {
    if (this.state !== 'open' || this.sendCipher === undefined) return false
    let frame: Buffer
    try {
      frame = this.sealFrame(WireType.DATA, packet.payload, this.recvNextDataSeq, packet.dataSeq)
    } catch {
      return false
    }
    return this.sendFrame(frame)
  }

  private currentRtoMs(): number {
    if (this.srttMs === undefined) return ARQ_RTO_MS
    return Math.max(ARQ_MIN_RTO_MS, Math.min(ARQ_MAX_RTO_MS, Math.round(this.srttMs + 4 * this.rttvarMs)))
  }

  private sampleRtt(sample: number): void {
    if (this.srttMs === undefined) {
      this.srttMs = sample
      this.rttvarMs = sample / 2
    } else {
      this.rttvarMs = 0.75 * this.rttvarMs + 0.25 * Math.abs(this.srttMs - sample)
      this.srttMs = Math.round(0.875 * this.srttMs + 0.125 * sample)
    }
    this.rttMs = Math.round(this.srttMs)
    this.options.onEvent?.({ type: 'rtt', rttMs: this.rttMs })
  }

  private enqueueMux(muxFrame: Buffer): void {
    if (muxFrame.length > MUX_HEADER_BYTES + MAX_MUX_PAYLOAD_BYTES) throw new RangeError('mux frame too large')
    this.outQueue.push(muxFrame)
    this.outQueueBytes += muxFrame.length
    this.flushOutbound()
  }

  private waitOutboundCapacity(): Promise<void> {
    if (this.state !== 'open') return Promise.reject(networkError('node-offline'))
    if (this.outQueueBytes <= OUTBOUND_HIGH_WATER_BYTES || this.outQueue.length === 0) return Promise.resolve()
    return new Promise((resolve, reject) => {
      this.outboundWaiters.push({ resolve, reject })
    })
  }

  private notifyOutboundWaiters(): void {
    if (this.outboundWaiters.length === 0) return
    if (this.outQueueBytes > OUTBOUND_LOW_WATER_BYTES && this.outQueue.length > 0) return
    const waiters = this.outboundWaiters.splice(0)
    for (const waiter of waiters) waiter.resolve()
  }

  private clearOutboundWaiters(error: Error): void {
    const waiters = this.outboundWaiters.splice(0)
    for (const waiter of waiters) waiter.reject(error)
  }

  private flushOutbound(): void {
    if (this.state !== 'open') return
    while (this.unacked.size < this.cwnd && this.outQueue.length > 0) {
      const payload = this.outQueue.shift()!
      this.outQueueBytes -= payload.length
      const dataSeq = this.sendDataSeq
      this.sendDataSeq = (this.sendDataSeq + 1) >>> 0
      if (this.sendDataSeq === 0) this.sendDataSeq = 1
      const now = this.now()
      const packet: UnackedPacket = {
        dataSeq,
        payload,
        firstSentAt: now,
        lastSentAt: now,
        rto: this.currentRtoMs(),
        tries: 1,
      }
      this.unacked.set(dataSeq, packet)
      this.sendDataPacket(packet)
    }
    this.notifyOutboundWaiters()
    this.maybeApplyPendingPath()
  }

  private handleAck(ack: number, payload: Buffer = Buffer.alloc(0), flags = 0): void {
    let changed = false
    let sample: number | undefined
    for (const [seq, packet] of this.unacked) {
      if (seq !== ack && arqSequenceDistance(seq, ack) < ARQ_SEQUENCE_HALF) {
        this.unacked.delete(seq)
        changed = true
        if (packet.tries === 1) {
          const rtt = Math.max(0, this.now() - packet.firstSentAt)
          sample = sample === undefined ? rtt : Math.min(sample, rtt)
        }
      }
    }
    if ((flags & ACK_FLAG_SACK) !== 0) {
      for (const seq of decodeSackBitmap(payload, ack)) {
        const packet = this.unacked.get(seq)
        if (packet === undefined) continue
        this.unacked.delete(seq)
        changed = true
        if (packet.tries === 1) {
          const rtt = Math.max(0, this.now() - packet.firstSentAt)
          sample = sample === undefined ? rtt : Math.min(sample, rtt)
        }
      }
    }
    if (sample !== undefined) this.sampleRtt(sample)
    if (changed) {
      this.cwnd = Math.min(ARQ_WINDOW_MAX_PACKETS, this.cwnd + 1)
      this.flushOutbound()
    }
    this.notifyOutboundWaiters()
    this.maybeApplyPendingPath()
  }

  private scheduleAck(): void {
    this.ackReceived += 1
    if (this.ackReceived >= ARQ_ACK_BATCH_PACKETS) {
      this.sendAckNow()
      return
    }
    if (this.ackTimer !== undefined) return
    this.ackTimer = setTimeout(() => {
      this.ackTimer = undefined
      this.sendAckNow()
    }, ARQ_ACK_DELAY_MS)
    this.ackTimer.unref?.()
  }

  private sendAckNow(): void {
    this.clearAckTimer()
    this.ackReceived = 0
    const bitmap = encodeSackBitmap(this.recvBuffer.keys(), this.recvNextDataSeq)
    this.sendControl(WireType.ACK, bitmap, ACK_FLAG_SACK)
  }

  private clearAckTimer(): void {
    if (this.ackTimer !== undefined) clearTimeout(this.ackTimer)
    this.ackTimer = undefined
    this.ackReceived = 0
  }

  private handleData(dataSeq: number, muxPayload: Buffer): void {
    if (dataSeq === 0) return
    if (dataSeq !== this.recvNextDataSeq && arqSequenceDistance(dataSeq, this.recvNextDataSeq) < ARQ_SEQUENCE_HALF) {
      this.sendAckNow()
      return
    }
    if (arqSequenceDistance(this.recvNextDataSeq, dataSeq) >= ARQ_RECEIVE_WINDOW_PACKETS) {
      this.sendAckNow()
      return
    }
    if (!this.recvBuffer.has(dataSeq)) this.recvBuffer.set(dataSeq, muxPayload)
    let sawStreamEnd = false
    while (this.recvBuffer.has(this.recvNextDataSeq)) {
      const payload = this.recvBuffer.get(this.recvNextDataSeq)!
      this.recvBuffer.delete(this.recvNextDataSeq)
      this.recvNextDataSeq = (this.recvNextDataSeq + 1) >>> 0
      if (this.recvNextDataSeq === 0) this.recvNextDataSeq = 1
      const mux = decodeMuxFrame(payload)
      if (mux !== undefined) {
        if (mux.type === MuxType.FIN || mux.type === MuxType.RST) sawStreamEnd = true
        this.handleMux(mux)
      }
    }
    // A detected gap (buffered future packets) or stream end is ACKed immediately.
    if (this.recvBuffer.size > 0 || sawStreamEnd) this.sendAckNow()
    else this.scheduleAck()
  }

  private handleMux(mux: MuxFrame): void {
    if (mux.type === MuxType.OPEN) {
      if (this.streams.has(mux.streamId) || this.streams.size >= MAX_STREAMS_PER_SESSION) {
        this.enqueueMux(encodeMuxFrame(MuxType.RST, mux.streamId))
        return
      }
      let kind: PeerStreamKind
      try {
        const decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(mux.payload)) as {
          kind?: unknown
        }
        if (decoded.kind !== 'rpc' && decoded.kind !== 'exec') throw new Error('unsupported stream kind')
        kind = decoded.kind
      } catch {
        this.enqueueMux(encodeMuxFrame(MuxType.RST, mux.streamId))
        return
      }
      const stream = new PeerStream(mux.streamId, kind, {
        sendData: (streamId, chunk) => this.sendStreamData(streamId, chunk),
        sendFin: (streamId) => this.sendMuxControl(MuxType.FIN, streamId),
        sendRst: (streamId) => this.sendMuxControl(MuxType.RST, streamId),
        onClosed: (streamId) => this.streams.delete(streamId),
      })
      this.streams.set(mux.streamId, stream)
      let accepted = false
      try {
        accepted = this.options.onOpenStream(kind, stream)
      } catch (error) {
        this.options.log?.(
          `dev-kit: peer stream open handler failed: ${error instanceof Error ? error.message : String(error)}`,
        )
        accepted = false
      }
      if (!accepted) {
        stream.destroy(new Error('stream-rejected'))
        return
      }
      this.enqueueMux(encodeMuxFrame(MuxType.ACCEPT, mux.streamId))
      return
    }
    const stream = this.streams.get(mux.streamId)
    if (stream === undefined) {
      if (mux.type === MuxType.ACCEPT || mux.type === MuxType.DATA) {
        this.enqueueMux(encodeMuxFrame(MuxType.RST, mux.streamId))
      }
      return
    }
    switch (mux.type) {
      case MuxType.ACCEPT: {
        const opening = this.opening.get(mux.streamId)
        if (opening !== undefined) {
          clearTimeout(opening.timer)
          this.opening.delete(mux.streamId)
          opening.resolve(stream)
        }
        break
      }
      case MuxType.DATA:
        stream.pushData(mux.payload)
        break
      case MuxType.FIN:
        stream.pushEnd()
        break
      case MuxType.RST: {
        const opening = this.opening.get(mux.streamId)
        if (opening !== undefined) {
          clearTimeout(opening.timer)
          this.opening.delete(mux.streamId)
          opening.reject(networkError('stream-reset'))
        }
        stream.pushReset(new Error('stream-reset'))
        this.streams.delete(mux.streamId)
        break
      }
      default:
        break
    }
  }

  private sendMuxControl(type: number, streamId: number): void {
    if (this.state !== 'open') return
    this.enqueueMux(encodeMuxFrame(type, streamId))
  }

  private streamChunkSize(): number {
    return this.path === 'relay' && this.pendingDirectPath === undefined
      ? RELAY_STREAM_DATA_CHUNK
      : UDP_STREAM_DATA_CHUNK
  }

  private sendStreamData(streamId: number, chunk: Buffer): void | Promise<void> {
    if (this.state !== 'open') return Promise.reject(networkError('node-offline'))
    let offset = 0
    const enqueueSlice = (): void => {
      if (this.state !== 'open') throw networkError('node-offline')
      const size = this.streamChunkSize()
      const slice = chunk.subarray(offset, Math.min(chunk.length, offset + size))
      offset += slice.length
      this.enqueueMux(encodeMuxFrame(MuxType.DATA, streamId, slice))
    }
    while (offset < chunk.length) {
      if (this.outQueueBytes >= OUTBOUND_HIGH_WATER_BYTES && this.outQueue.length > 0) break
      enqueueSlice()
    }
    if (offset >= chunk.length) return
    return (async () => {
      while (offset < chunk.length) {
        await this.waitOutboundCapacity()
        if (this.state !== 'open') throw networkError('node-offline')
        enqueueSlice()
      }
    })()
  }

  openStream(kind: PeerStreamKind, timeoutMs = 10_000): Promise<PeerStream> {
    if (this.state !== 'open') return Promise.reject(networkError('node-offline'))
    if (this.streams.size >= MAX_STREAMS_PER_SESSION) return Promise.reject(networkError('stream-limit'))
    const streamId = this.nextStreamId
    this.nextStreamId = (this.nextStreamId + 2) >>> 0
    // Adding two preserves odd/even parity across wrap; only 0 needs the first even id.
    if (this.nextStreamId === 0) this.nextStreamId = 2
    const stream = new PeerStream(streamId, kind, {
      sendData: (id, chunk) => this.sendStreamData(id, chunk),
      sendFin: (id) => this.sendMuxControl(MuxType.FIN, id),
      sendRst: (id) => this.sendMuxControl(MuxType.RST, id),
      onClosed: (id) => this.streams.delete(id),
    })
    this.streams.set(streamId, stream)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.opening.delete(streamId)
        if (!stream.isClosed) stream.destroy(new Error('stream-open-timeout'))
        reject(networkError('stream-open-timeout'))
      }, timeoutMs)
      timer.unref?.()
      this.opening.set(streamId, { resolve, reject, timer })
      try {
        this.enqueueMux(encodeMuxFrame(MuxType.OPEN, streamId, Buffer.from(JSON.stringify({ kind }), 'utf8')))
      } catch (error) {
        clearTimeout(timer)
        this.opening.delete(streamId)
        this.streams.delete(streamId)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  async requestRpc(
    body: unknown,
    timeoutMs = 30_000,
    signal?: AbortSignal,
    options: { idleTimeoutMs?: number } = {},
  ): Promise<RpcResponsePayload> {
    if (signal?.aborted) throw networkError('cancelled')
    const stream = await this.openStream('rpc', Math.min(timeoutMs, 10_000))
    if (signal?.aborted) {
      stream.destroy(networkError('cancelled'))
      throw networkError('cancelled')
    }
    const onAbort = (): void => {
      stream.destroy(networkError('cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const responsePromise = readRpcResponse(stream, {
        initialTimeoutMs: timeoutMs,
        idleTimeoutMs: options.idleTimeoutMs ?? 30_000,
        ...(signal === undefined ? {} : { signal }),
      })
      const payload = Buffer.from(JSON.stringify(body), 'utf8')
      if (!(await stream.writeAsync(payload))) throw networkError('stream-closed')
      stream.end()
      return await responsePromise
    } catch (error) {
      if (signal?.aborted) throw networkError('cancelled')
      throw error
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  private pingPayload(): Buffer {
    const payload = Buffer.alloc(8)
    payload.writeBigUInt64BE(BigInt(this.now()))
    this.lastPingPayload = payload
    return payload
  }

  private hasJumboOutstanding(): boolean {
    if (this.outQueue.some((frame) => frame.length > MAX_UDP_MUX_FRAME_BYTES)) return true
    for (const packet of this.unacked.values()) {
      if (packet.payload.length > MAX_UDP_MUX_FRAME_BYTES) return true
    }
    return false
  }

  private applyPath(nextPath: PeerTransportPath, resend: boolean): void {
    const changed = this.path !== nextPath
    this.pendingDirectPath = undefined
    this.path = nextPath
    this.punchAttempts = 0
    this.nextPunchAt =
      nextPath === 'relay' ? this.now() + PEER_PUNCH_INTERVAL_MS[1] : this.lastUdpRxAt + PEER_PUNCH_INTERVAL_MS[1]
    if (resend) this.resendUnacked()
    if (changed) this.options.onEvent?.({ type: 'path', path: this.path })
  }

  private maybeApplyPendingPath(): void {
    if (this.pendingDirectPath === undefined || this.state !== 'open') return
    if (this.hasJumboOutstanding()) return
    this.applyPath(this.pendingDirectPath, true)
  }

  private markUdpSeen(endpoint: UdpEndpoint): void {
    const changedEndpoint =
      this.udpEndpoint === undefined ||
      this.udpEndpoint.host !== endpoint.host ||
      this.udpEndpoint.port !== endpoint.port
    this.udpEndpoint = endpoint
    this.lastUdpRxAt = this.now()
    const nextPath = this.options.classifyUdp(endpoint)
    const changedPath = this.path !== nextPath
    if (!changedEndpoint && !changedPath) return
    if (this.hasJumboOutstanding()) {
      this.pendingDirectPath = nextPath
      return
    }
    this.applyPath(nextPath, true)
  }

  private demoteToRelay(): void {
    if (this.path === 'relay' && this.pendingDirectPath === undefined) return
    this.applyPath('relay', true)
  }

  private resendUnacked(): void {
    for (const packet of this.unacked.values()) {
      if (this.sendDataPacket(packet)) packet.lastSentAt = this.now()
    }
  }

  private sendPunchProbes(): void {
    if (this.state !== 'open' || this.path !== 'relay') return
    if (this.endpoints.length === 0) return
    const payload = this.pingPayload()
    for (const endpoint of this.endpoints) {
      if (this.sendCipher === undefined) return
      const seq = this.nextSeq()
      const header = encodeHeader({
        type: WireType.PING,
        src: this.options.local.nodeId,
        dst: this.peer.nodeId,
        seq,
        ack: this.recvNextDataSeq,
        dataSeq: 0,
        flags: 1,
      })
      const frame = Buffer.concat([header, sealPayload(this.sendCipher, seq, header, payload)])
      this.options.sendUdp(frame, endpoint)
    }
    this.lastPingSentAt = this.now()
  }

  private ensureTimer(): void {
    if (this.timer !== undefined) return
    this.timer = setInterval(() => this.tick(), ARQ_TICK_MS)
    this.timer.unref?.()
  }

  private tick(): void {
    if (this.state === 'closed') return
    const now = this.now()
    if (this.state === 'connecting') {
      if (this.handshakeStarted) {
        if (now - this.handshakeStartedAt > HANDSHAKE_TIMEOUT_MS + 5_000) {
          this.lastError = new Error('handshake-timeout')
          this.options.onEvent?.({ type: 'error', error: this.lastError })
          this.close(false, 'handshake-timeout')
          return
        }
        if (now - this.handshakeLastSentAt >= HANDSHAKE_RETRY_MS) this.sendHandshake()
      }
      return
    }
    if (this.state !== 'open') return
    if (now - this.lastRxAt > PEER_IDLE_TIMEOUT_MS) {
      this.lastError = new Error('peer-timeout')
      this.close(false, 'peer-timeout')
      return
    }
    let congestionReduced = false
    for (const packet of this.unacked.values()) {
      if (now - packet.lastSentAt >= packet.rto) {
        packet.tries += 1
        if (packet.tries === 2 && !congestionReduced) {
          this.cwnd = Math.max(16, Math.floor(this.cwnd / 2))
          congestionReduced = true
        }
        packet.rto = Math.min(ARQ_MAX_RTO_MS, Math.max(ARQ_MIN_RTO_MS, packet.rto * 2))
        if (packet.tries > 24) {
          this.lastError = new Error('delivery-timeout')
          this.close(false, 'delivery-timeout')
          return
        }
        if (this.sendDataPacket(packet)) packet.lastSentAt = now
      }
    }
    if (this.path !== 'relay' && now - this.lastUdpRxAt > PEER_UDP_DEMOTE_MS) {
      this.demoteToRelay()
    }
    if (this.path === 'relay' && now >= this.nextPunchAt && this.endpoints.length > 0) {
      this.sendPunchProbes()
      this.punchAttempts += 1
      const schedule =
        PEER_PUNCH_INTERVAL_MS[Math.min(this.punchAttempts, PEER_PUNCH_INTERVAL_MS.length - 1)] ??
        PEER_PUNCH_INTERVAL_MS[PEER_PUNCH_INTERVAL_MS.length - 1]!
      this.nextPunchAt = now + Math.max(schedule, PEER_PING_INTERVAL_MS)
    }
    if (now - this.lastPingSentAt >= PEER_PING_INTERVAL_MS) {
      this.sendControl(WireType.PING, this.pingPayload())
      this.lastPingSentAt = now
    }
  }

  close(sendBye = true, reason = 'closed'): void {
    if (this.state === 'closed') return
    if (sendBye && this.state === 'open') {
      try {
        this.sendControl(WireType.BYE)
      } catch {
        // Best-effort notification.
      }
    }
    this.state = 'closed'
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
    const error = new Error(reason)
    for (const opening of this.opening.values()) {
      clearTimeout(opening.timer)
      opening.reject(error)
    }
    this.opening.clear()
    for (const stream of this.streams.values()) stream.fail(error)
    this.streams.clear()
    this.unacked.clear()
    this.outQueue = []
    this.outQueueBytes = 0
    this.clearOutboundWaiters(error)
    this.clearAckTimer()
    this.pendingDirectPath = undefined
    this.recvBuffer.clear()
    this.lastError = this.lastError ?? error
    this.options.onEvent?.({ type: 'close', reason })
  }
}
