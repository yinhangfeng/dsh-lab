import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from 'node:crypto'
import type { KeyObject } from 'node:crypto'

const HEX = /^[0-9a-f]+$/
const NODE_ID_PATTERN = /^[0-9a-f]{16}$/
const NETWORK_ID_PATTERN = /^[0-9a-f]{32}$/
const PUBLIC_KEY_PATTERN = /^[0-9a-f]{64}$/
const SIGNATURE_PATTERN = /^[0-9a-f]{128}$/

export const MISSING_KEY_PLACEHOLDER = ''

export interface IdentityKeyPair {
  nodeId: string
  publicKeyHex: string
  privateKeyHex: string
}

export interface EphemeralKeyPair {
  publicKeyHex: string
  privateKeyHex: string
}

export interface SessionCipher {
  key: Buffer
  noncePrefix: Buffer
}

export interface SessionKeys {
  i2r: SessionCipher
  r2i: SessionCipher
}

function lowerHex(value: string, pattern: RegExp): string | undefined {
  const normalized = value.trim().toLowerCase()
  return pattern.test(normalized) ? normalized : undefined
}

export function normalizeNodeId(value: unknown): string | undefined {
  return typeof value === 'string' ? lowerHex(value, NODE_ID_PATTERN) : undefined
}

export function normalizeNetworkId(value: unknown): string | undefined {
  return typeof value === 'string' ? lowerHex(value, NETWORK_ID_PATTERN) : undefined
}

export function normalizePublicKeyHex(value: unknown): string | undefined {
  return typeof value === 'string' ? lowerHex(value, PUBLIC_KEY_PATTERN) : undefined
}

export function deriveNodeId(publicKeyHex: string): string {
  const key = normalizePublicKeyHex(publicKeyHex)
  if (key === undefined) throw new TypeError('invalid ed25519 public key')
  return createHash('sha256').update(Buffer.from(key, 'hex')).digest('hex').slice(0, 16)
}

export function verifySelfCertifyingNodeId(nodeId: string, publicKeyHex: string): boolean {
  const id = normalizeNodeId(nodeId)
  const key = normalizePublicKeyHex(publicKeyHex)
  if (id === undefined || key === undefined) return false
  return deriveNodeId(key) === id
}

function rawToEd25519Public(publicKeyHex: string): KeyObject {
  return createPublicKey({
    key: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: Buffer.from(publicKeyHex, 'hex').toString('base64url'),
    },
    format: 'jwk',
  })
}

function rawToEd25519Private(publicKeyHex: string, privateKeyHex: string): KeyObject {
  return createPrivateKey({
    key: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: Buffer.from(publicKeyHex, 'hex').toString('base64url'),
      d: Buffer.from(privateKeyHex, 'hex').toString('base64url'),
    },
    format: 'jwk',
  })
}

export function generateIdentity(): IdentityKeyPair {
  const pair = generateKeyPairSync('ed25519')
  const pub = pair.publicKey.export({ format: 'jwk' }) as { x: string }
  const priv = pair.privateKey.export({ format: 'jwk' }) as { d: string }
  const publicKeyHex = Buffer.from(pub.x, 'base64url').toString('hex')
  const privateKeyHex = Buffer.from(priv.d, 'base64url').toString('hex')
  return { nodeId: deriveNodeId(publicKeyHex), publicKeyHex, privateKeyHex }
}

export function validIdentity(value: unknown): value is IdentityKeyPair {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  const nodeId = normalizeNodeId(record.nodeId)
  const publicKeyHex = normalizePublicKeyHex(record.publicKeyHex)
  if (nodeId === undefined || publicKeyHex === undefined || typeof record.privateKeyHex !== 'string') return false
  if (!/^[0-9a-f]{64}$/.test(record.privateKeyHex)) return false
  if (!verifySelfCertifyingNodeId(nodeId, publicKeyHex)) return false
  try {
    rawToEd25519Private(publicKeyHex, record.privateKeyHex)
    return true
  } catch {
    return false
  }
}

export function signHex(message: Buffer | string, identity: IdentityKeyPair): string {
  const key = rawToEd25519Private(identity.publicKeyHex, identity.privateKeyHex)
  return sign(null, typeof message === 'string' ? Buffer.from(message, 'utf8') : message, key).toString('hex')
}

export function verifyHexSignature(message: Buffer | string, publicKeyHex: string, signatureHex: string): boolean {
  const pub = normalizePublicKeyHex(publicKeyHex)
  if (pub === undefined || typeof signatureHex !== 'string') return false
  const sig = lowerHex(signatureHex, SIGNATURE_PATTERN)
  if (sig === undefined) return false
  try {
    const key = rawToEd25519Public(pub)
    return verify(
      null,
      typeof message === 'string' ? Buffer.from(message, 'utf8') : message,
      key,
      Buffer.from(sig, 'hex'),
    )
  } catch {
    return false
  }
}

export function generateEphemeralKeyPair(): EphemeralKeyPair {
  const pair = generateKeyPairSync('x25519')
  const pub = pair.publicKey.export({ format: 'jwk' }) as { x: string }
  const priv = pair.privateKey.export({ format: 'jwk' }) as { d: string }
  return {
    publicKeyHex: Buffer.from(pub.x, 'base64url').toString('hex'),
    privateKeyHex: Buffer.from(priv.d, 'base64url').toString('hex'),
  }
}

function rawToX25519Public(publicKeyHex: string): KeyObject {
  return createPublicKey({
    key: {
      kty: 'OKP',
      crv: 'X25519',
      x: Buffer.from(publicKeyHex, 'hex').toString('base64url'),
    },
    format: 'jwk',
  })
}

function rawToX25519Private(ephemeral: EphemeralKeyPair): KeyObject {
  return createPrivateKey({
    key: {
      kty: 'OKP',
      crv: 'X25519',
      x: Buffer.from(ephemeral.publicKeyHex, 'hex').toString('base64url'),
      d: Buffer.from(ephemeral.privateKeyHex, 'hex').toString('base64url'),
    },
    format: 'jwk',
  })
}

export function deriveSessionKeys(input: {
  localEphemeral: EphemeralKeyPair
  peerEphemeralPublicKeyHex: string
  networkId: string
  initiatorId: string
  responderId: string
  salt: Buffer
}): SessionKeys {
  const peerPub = normalizePublicKeyHex(input.peerEphemeralPublicKeyHex)
  if (peerPub === undefined) throw new TypeError('invalid ephemeral public key')
  const shared = diffieHellman({
    privateKey: rawToX25519Private(input.localEphemeral),
    publicKey: rawToX25519Public(peerPub),
  })
  const material = (direction: string): SessionCipher => {
    const info = Buffer.from(
      `dsh-net-session-v1|${input.networkId}|${input.initiatorId}|${input.responderId}|${direction}`,
      'utf8',
    )
    const raw = Buffer.from(hkdfSync('sha256', shared, input.salt, info, 36))
    return { key: raw.subarray(0, 32), noncePrefix: raw.subarray(32, 36) }
  }
  return { i2r: material('i2r'), r2i: material('r2i') }
}

export function nonceFor(prefix: Buffer, seq: number): Buffer {
  const nonce = Buffer.alloc(12)
  prefix.copy(nonce, 0, 0, 4)
  nonce.writeUInt32BE(seq >>> 0, 4)
  nonce.writeUInt32BE(Math.floor(seq / 0x1_0000_0000) >>> 0, 8)
  return nonce
}

export function sealPayload(cipher: SessionCipher, seq: number, aad: Buffer, plaintext: Buffer): Buffer {
  const nonce = nonceFor(cipher.noncePrefix, seq)
  const algorithm = cipher.key.length === 32 ? 'aes-256-gcm' : 'aes-256-gcm'
  const enc = createCipheriv(algorithm, cipher.key, nonce)
  enc.setAAD(aad)
  const body = Buffer.concat([enc.update(plaintext), enc.final()])
  return Buffer.concat([body, enc.getAuthTag()])
}

export function openPayload(cipher: SessionCipher, seq: number, aad: Buffer, sealed: Buffer): Buffer | undefined {
  if (sealed.length < 16) return undefined
  try {
    const decipher = createDecipheriv('aes-256-gcm', cipher.key, nonceFor(cipher.noncePrefix, seq))
    decipher.setAAD(aad)
    decipher.setAuthTag(sealed.subarray(sealed.length - 16))
    return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()])
  } catch {
    return undefined
  }
}

export function randomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex')
}

export function gatewayAuthMessage(networkId: string, nodeId: string, challengeHex: string, ts: number): Buffer {
  return Buffer.from(`dsh-net-gw-auth-v1|${networkId}|${nodeId}|${challengeHex}|${ts}`, 'utf8')
}

export function joinKeyProof(joinKey: string, networkId: string, nodeId: string, challengeHex: string): string {
  return createHmac('sha256', joinKey).update(`dsh-net-join-v1|${networkId}|${nodeId}|${challengeHex}`).digest('hex')
}

export function verifyJoinKeyProof(
  joinKey: string,
  networkId: string,
  nodeId: string,
  challengeHex: string,
  proofHex: string,
): boolean {
  if (joinKey === '' || typeof proofHex !== 'string' || !/^[0-9a-f]{64}$/.test(proofHex)) return false
  const expected = Buffer.from(joinKeyProof(joinKey, networkId, nodeId, challengeHex), 'hex')
  const supplied = Buffer.from(proofHex, 'hex')
  return expected.length === supplied.length && timingSafeEqual(expected, supplied)
}

export function stunMessage(networkId: string, nodeId: string, nonceHex: string, ts: number): Buffer {
  return Buffer.from(`dsh-net-stun-v1|${networkId}|${nodeId}|${nonceHex}|${ts}`, 'utf8')
}

export function handshakeMessage(input: {
  kind: 'hello' | 'hello-ack'
  networkId: string
  fromId: string
  toId: string
  ephemeralPublicKeyHex: string
  nonceHex: string
  ts: number
}): Buffer {
  return Buffer.from(
    `dsh-net-hs-v1|${input.kind}|${input.networkId}|${input.fromId}|${input.toId}|${input.ephemeralPublicKeyHex}|${input.nonceHex}|${input.ts}`,
    'utf8',
  )
}

export function fingerprint(publicKeyHex: string): string {
  const normalized = normalizePublicKeyHex(publicKeyHex) ?? publicKeyHex
  return createHash('sha256').update(Buffer.from(normalized, 'hex')).digest('hex').slice(0, 16)
}
