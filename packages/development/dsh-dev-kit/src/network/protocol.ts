import { isIP } from 'node:net'
import type { NetworkPresetAd, NetworkSharedWorkspace, NodeCatalogSummary } from './types.js'
import { parseNodeCatalogSummary } from './tool-catalog.js'
import { parseNetworkPresetAds } from './preset-correspondence.js'
import { sanitizeDisplayText } from './display-text.js'
import { normalizeNetworkId, normalizeNodeId, normalizePublicKeyHex, verifySelfCertifyingNodeId } from './crypto.js'

export const NETWORK_GATEWAY_WS_ROUTE = '/dev-kit/api/network/gateway/ws'
export const DEFAULT_GATEWAY_UDP_PORT_OFFSET = 1
export const WIRE_MAGIC = 0x444e
export const WIRE_VERSION = 1
export const WIRE_HEADER_BYTES = 36
export const MAX_WIRE_FRAME_BYTES = 64 * 1024
export const MAX_WIRE_PLAINTEXT_BYTES = MAX_WIRE_FRAME_BYTES - WIRE_HEADER_BYTES - 16
export const MAX_UDP_FRAME_BYTES = 1200
export const MAX_RELAY_FRAME_BYTES = 16 * 1024
export const MUX_HEADER_BYTES = 5
export const MAX_MUX_PAYLOAD_BYTES = MAX_RELAY_FRAME_BYTES - WIRE_HEADER_BYTES - 16 - MUX_HEADER_BYTES
export const MAX_UDP_MUX_PAYLOAD_BYTES = MAX_UDP_FRAME_BYTES - WIRE_HEADER_BYTES - 16 - MUX_HEADER_BYTES
export const MUX_STREAM_DATA_CHUNK = 1120
export const UDP_STREAM_DATA_CHUNK = 1120
export const RELAY_STREAM_DATA_CHUNK = 16_000
export const MAX_STREAMS_PER_SESSION = 128
export const ARQ_WINDOW_INITIAL_PACKETS = 64
export const ARQ_WINDOW_MAX_PACKETS = 256
// Keep the receive window aligned with both max cwnd and the 32-byte SACK bitmap (256 bits).
export const ARQ_RECEIVE_WINDOW_PACKETS = 256
export const ARQ_SACK_BITMAP_BYTES = 32
/** ARQ dataSeq values span 1..0xffffffff (0 is reserved), so distance arithmetic wraps at 2^32-1. */
export const ARQ_SEQUENCE_MODULUS = 0xffffffff
export const ARQ_SEQUENCE_HALF = Math.floor(ARQ_SEQUENCE_MODULUS / 2)

/** Forward distance from `from` to `to` in the 1-based wrapping ARQ data sequence space. */
export function arqSequenceDistance(from: number, to: number): number {
  return (to - from + ARQ_SEQUENCE_MODULUS) % ARQ_SEQUENCE_MODULUS
}

/** Add a positive offset to an ARQ dataSeq, wrapping through 0 without ever emitting 0. */
export function arqSequenceAdd(seq: number, offset: number): number {
  return ((((seq + offset - 1) % ARQ_SEQUENCE_MODULUS) + ARQ_SEQUENCE_MODULUS) % ARQ_SEQUENCE_MODULUS) + 1
}
export const ACK_FLAG_SACK = 1
export const ARQ_RTO_MS = 250
export const ARQ_MIN_RTO_MS = 120
export const ARQ_MAX_RTO_MS = 2_000
export const ARQ_TICK_MS = 100
export const ARQ_ACK_BATCH_PACKETS = 8
export const ARQ_ACK_DELAY_MS = 10
/* Backward-compatible aliases for callers/tests that still name the old constants. */
export const ARQ_WINDOW_PACKETS = ARQ_WINDOW_MAX_PACKETS
export const PEER_PING_INTERVAL_MS = 3_000
export const PEER_IDLE_TIMEOUT_MS = 20_000
export const PEER_UDP_DEMOTE_MS = 8_000
export const PEER_PUNCH_INTERVAL_MS = [0, 3_000, 8_000, 25_000] as const
export const HANDSHAKE_RETRY_MS = 500
export const HANDSHAKE_TIMEOUT_MS = 10_000

export const WireType = {
  HELLO: 1,
  HELLO_ACK: 2,
  DATA: 3,
  ACK: 4,
  PING: 5,
  PONG: 6,
  RST: 7,
  BYE: 8,
} as const

export type WireTypeValue = (typeof WireType)[keyof typeof WireType]

export interface WireFrame {
  type: number
  src: string
  dst: string
  seq: number
  ack: number
  dataSeq: number
  flags: number
  payload: Buffer
  raw: Buffer
}

export interface WireHeaderInput {
  type: number
  src: string
  dst: string
  seq: number
  ack: number
  dataSeq: number
  flags: number
}

function validUint32(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff
}

export function encodeHeader(input: WireHeaderInput): Buffer {
  const src = normalizeNodeId(input.src)
  const dst = normalizeNodeId(input.dst)
  if (src === undefined || dst === undefined) throw new TypeError('invalid node id')
  if (!validUint32(input.seq) || !validUint32(input.ack) || !validUint32(input.dataSeq)) {
    throw new RangeError('invalid frame counter')
  }
  const header = Buffer.alloc(WIRE_HEADER_BYTES)
  header.writeUInt16BE(WIRE_MAGIC, 0)
  header.writeUInt8(WIRE_VERSION, 2)
  header.writeUInt8(input.type & 0xff, 3)
  Buffer.from(src, 'hex').copy(header, 4)
  Buffer.from(dst, 'hex').copy(header, 12)
  header.writeUInt32BE(input.seq, 20)
  header.writeUInt32BE(input.ack, 24)
  header.writeUInt32BE(input.dataSeq, 28)
  header.writeUInt32BE(input.flags, 32)
  return header
}

export function encodeWireFrame(input: WireHeaderInput & { payload: Buffer | Uint8Array }): Buffer {
  const header = encodeHeader(input)
  const payload = Buffer.isBuffer(input.payload) ? input.payload : Buffer.from(input.payload)
  return Buffer.concat([header, payload])
}

export function decodeWireFrame(buf: Buffer): WireFrame | undefined {
  if (!Buffer.isBuffer(buf) || buf.length < WIRE_HEADER_BYTES || buf.length > MAX_WIRE_FRAME_BYTES) return undefined
  if (buf.readUInt16BE(0) !== WIRE_MAGIC || buf.readUInt8(2) !== WIRE_VERSION) return undefined
  const type = buf.readUInt8(3)
  if (type < WireType.HELLO || type > WireType.BYE) return undefined
  const src = buf.subarray(4, 12).toString('hex')
  const dst = buf.subarray(12, 20).toString('hex')
  return {
    type,
    src,
    dst,
    seq: buf.readUInt32BE(20),
    ack: buf.readUInt32BE(24),
    dataSeq: buf.readUInt32BE(28),
    flags: buf.readUInt32BE(32),
    payload: buf.subarray(WIRE_HEADER_BYTES),
    raw: buf,
  }
}

export function decodeWireHeaderOnly(buf: Uint8Array): WireHeaderInput | undefined {
  if (buf.byteLength < WIRE_HEADER_BYTES) return undefined
  const view = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
  if (view.readUInt16BE(0) !== WIRE_MAGIC || view.readUInt8(2) !== WIRE_VERSION) return undefined
  const type = view.readUInt8(3)
  if (type < WireType.HELLO || type > WireType.BYE) return undefined
  return {
    type,
    src: view.subarray(4, 12).toString('hex'),
    dst: view.subarray(12, 20).toString('hex'),
    seq: view.readUInt32BE(20),
    ack: view.readUInt32BE(24),
    dataSeq: view.readUInt32BE(28),
    flags: view.readUInt32BE(32),
  }
}

export const MuxType = {
  OPEN: 1,
  ACCEPT: 2,
  DATA: 3,
  FIN: 4,
  RST: 5,
} as const

export type MuxTypeValue = (typeof MuxType)[keyof typeof MuxType]

export interface MuxFrame {
  type: number
  streamId: number
  payload: Buffer
}

export function encodeSackBitmap(seenSeqs: Iterable<number>, ack: number): Buffer {
  const bitmap = Buffer.alloc(ARQ_SACK_BITMAP_BYTES)
  for (const seq of seenSeqs) {
    const distance = arqSequenceDistance(ack, seq)
    if (distance === 0) continue
    const offset = distance - 1
    if (offset >= ARQ_SACK_BITMAP_BYTES * 8) continue
    bitmap[offset >> 3]! |= 1 << (offset & 7)
  }
  return bitmap
}

export function decodeSackBitmap(payload: Buffer, ack: number): number[] {
  if (payload.length !== ARQ_SACK_BITMAP_BYTES) return []
  const seqs: number[] = []
  for (let index = 0; index < payload.length; index += 1) {
    const byte = payload[index]!
    if (byte === 0) continue
    for (let bit = 0; bit < 8; bit += 1) {
      if ((byte & (1 << bit)) !== 0) seqs.push(arqSequenceAdd(ack, index * 8 + bit + 1))
    }
  }
  return seqs
}

export function encodeMuxFrame(type: number, streamId: number, payload: Buffer | Uint8Array = Buffer.alloc(0)): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  if (body.length > MAX_MUX_PAYLOAD_BYTES) throw new RangeError('mux frame too large')
  const out = Buffer.allocUnsafe(5 + body.length)
  out.writeUInt8(type, 0)
  out.writeUInt32BE(streamId >>> 0, 1)
  body.copy(out, 5)
  return out
}

export function decodeMuxFrame(buf: Buffer): MuxFrame | undefined {
  if (buf.length < 5 || buf.length > 5 + MAX_MUX_PAYLOAD_BYTES) return undefined
  const type = buf.readUInt8(0)
  if (type < MuxType.OPEN || type > MuxType.RST) return undefined
  return { type, streamId: buf.readUInt32BE(1), payload: buf.subarray(5) }
}

export interface HandshakeEnvelope {
  type: 'hello' | 'hello-ack'
  networkId: string
  nodeId: string
  publicKeyHex: string
  displayName: string
  targetNodeId: string
  ephemeralPublicKeyHex: string
  nonceHex: string
  ts: number
  signature: string
}

export function parseHandshakeEnvelope(payload: Buffer): HandshakeEnvelope | undefined {
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)) as Record<string, unknown>
    if (value.type !== 'hello' && value.type !== 'hello-ack') return undefined
    const networkId = normalizeNetworkId(value.networkId)
    const nodeId = normalizeNodeId(value.nodeId)
    const targetNodeId = normalizeNodeId(value.targetNodeId)
    const publicKeyHex = normalizePublicKeyHex(value.publicKeyHex)
    const ephemeralPublicKeyHex = normalizePublicKeyHex(value.ephemeralPublicKeyHex)
    if (
      networkId === undefined ||
      nodeId === undefined ||
      targetNodeId === undefined ||
      publicKeyHex === undefined ||
      ephemeralPublicKeyHex === undefined ||
      typeof value.nonceHex !== 'string' ||
      !/^[0-9a-f]{32,128}$/.test(value.nonceHex) ||
      typeof value.ts !== 'number' ||
      !Number.isFinite(value.ts) ||
      typeof value.signature !== 'string' ||
      typeof value.displayName !== 'string'
    )
      return undefined
    if (!verifySelfCertifyingNodeId(nodeId, publicKeyHex)) return undefined
    return {
      type: value.type,
      networkId,
      nodeId,
      publicKeyHex,
      displayName: value.displayName.slice(0, 128),
      targetNodeId,
      ephemeralPublicKeyHex,
      nonceHex: value.nonceHex,
      ts: value.ts,
      signature: value.signature,
    }
  } catch {
    return undefined
  }
}

export interface UdpEndpoint {
  host: string
  port: number
}

export interface PeerPresence {
  nodeId: string
  displayName: string
  /** Optional free-form description the node broadcasts for humans and node-picking agents. */
  description?: string
  publicKeyHex: string
  protocolVersion: number
  pluginVersion: string
  capabilities: string[]
  workspaces: NetworkSharedWorkspace[]
  presets: NetworkPresetAd[]
  toolCatalog?: NodeCatalogSummary
  endpoints: {
    udp4: UdpEndpoint | null
    udp6: UdpEndpoint | null
    lan: UdpEndpoint[]
  }
  natType: string
  updatedAt: number
}

export interface GatewayMemberView {
  nodeId: string
  displayName: string
  publicKeyHex: string
  state: 'pending' | 'authorized' | 'paused' | 'revoked'
  online: boolean
  presence: PeerPresence | null
}

export function parseEndpoint(value: unknown): UdpEndpoint | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (
    typeof record.host !== 'string' ||
    record.host.length === 0 ||
    record.host.length > 128 ||
    isIP(record.host) === 0
  )
    return undefined
  if (typeof record.port !== 'number' || !Number.isInteger(record.port) || record.port < 1 || record.port > 65535)
    return undefined
  return { host: record.host, port: record.port }
}

export function parsePeerPresence(value: unknown): PeerPresence | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const nodeId = normalizeNodeId(record.nodeId)
  const publicKeyHex = normalizePublicKeyHex(record.publicKeyHex)
  if (nodeId === undefined || publicKeyHex === undefined || !verifySelfCertifyingNodeId(nodeId, publicKeyHex))
    return undefined
  if (typeof record.displayName !== 'string') return undefined
  if (typeof record.protocolVersion !== 'number' || !Number.isSafeInteger(record.protocolVersion)) return undefined
  if (typeof record.pluginVersion !== 'string' || record.pluginVersion.length === 0) return undefined
  if (
    !Array.isArray(record.capabilities) ||
    record.capabilities.some((item) => typeof item !== 'string' || item.length === 0)
  )
    return undefined
  if (!Array.isArray(record.workspaces)) return undefined
  const workspaces: NetworkSharedWorkspace[] = []
  for (const item of record.workspaces) {
    if (typeof item !== 'object' || item === null) return undefined
    const row = item as Record<string, unknown>
    if (typeof row.sharedId !== 'string' || typeof row.path !== 'string') return undefined
    workspaces.push({
      sharedId: row.sharedId,
      path: row.path,
      ...(typeof row.title === 'string' ? { title: row.title } : {}),
    })
  }
  if (typeof record.endpoints !== 'object' || record.endpoints === null) return undefined
  const endpointRecord = record.endpoints as Record<string, unknown>
  const rawUdp4 = endpointRecord.udp4 ?? null
  const rawUdp6 = endpointRecord.udp6 ?? null
  const parsedUdp4 = rawUdp4 === null ? null : parseEndpoint(rawUdp4)
  const parsedUdp6 = rawUdp6 === null ? null : parseEndpoint(rawUdp6)
  if (parsedUdp4 === undefined || parsedUdp6 === undefined) return undefined
  const udp4: UdpEndpoint | null = parsedUdp4
  const udp6: UdpEndpoint | null = parsedUdp6
  if (!Array.isArray(endpointRecord.lan)) return undefined
  const lan: UdpEndpoint[] = []
  for (const item of endpointRecord.lan) {
    const endpoint = parseEndpoint(item)
    if (endpoint === undefined) return undefined
    if (!lan.some((existing) => existing.host === endpoint.host && existing.port === endpoint.port)) lan.push(endpoint)
  }
  if (typeof record.natType !== 'string') return undefined
  if (typeof record.updatedAt !== 'number' || !Number.isFinite(record.updatedAt)) return undefined
  // Optional presence decorations degrade independently; a malformed catalog summary must not
  // hide the node's identity, path or handshake.
  const toolCatalog = record.toolCatalog === undefined ? undefined : parseNodeCatalogSummary(record.toolCatalog)
  const presets = parseNetworkPresetAds(record.presets)
  const description = sanitizeDisplayText(record.description, 200, '')
  return {
    nodeId,
    displayName: sanitizeDisplayText(record.displayName, 128, nodeId.slice(0, 12)),
    ...(description === '' ? {} : { description }),
    publicKeyHex,
    protocolVersion: record.protocolVersion,
    pluginVersion: record.pluginVersion.slice(0, 128),
    capabilities: [...new Set(record.capabilities as string[])],
    workspaces,
    presets,
    ...(toolCatalog === undefined ? {} : { toolCatalog }),
    endpoints: { udp4, udp6, lan },
    natType: record.natType,
    updatedAt: record.updatedAt,
  }
}

export function endpointKey(endpoint: UdpEndpoint): string {
  return `${endpoint.host.includes(':') ? `[${endpoint.host}]` : endpoint.host}:${endpoint.port}`
}

export function parseEndpointKey(value: string): UdpEndpoint | undefined {
  if (value.startsWith('[')) {
    const end = value.indexOf(']:')
    if (end < 0) return undefined
    const host = value.slice(1, end)
    const port = Number(value.slice(end + 2))
    return Number.isInteger(port) && port > 0 && port <= 65535 ? { host, port } : undefined
  }
  const index = value.lastIndexOf(':')
  if (index < 0) return undefined
  const host = value.slice(0, index)
  const port = Number(value.slice(index + 1))
  if (host === '' || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
  return { host, port }
}

export function peerEndpoints(presence: PeerPresence | null | undefined): UdpEndpoint[] {
  if (!presence) return []
  const out: UdpEndpoint[] = []
  const add = (endpoint: UdpEndpoint | null | undefined): void => {
    if (!endpoint) return
    if (!out.some((existing) => existing.host === endpoint.host && existing.port === endpoint.port)) out.push(endpoint)
  }
  add(presence.endpoints.udp4)
  add(presence.endpoints.udp6)
  for (const endpoint of presence.endpoints.lan) add(endpoint)
  return out
}
