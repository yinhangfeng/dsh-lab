// The Worker's `node:crypto` carries hashing/randomness but no asymmetric key APIs.
// Dev Kit's network store generates a local node identity on startup even when the
// network is only enabled for display (no gateway/gateway URL configured), so the
// identity path needs an `ed25519` key pair and JWK export. Node identity is not
// expected to interoperate with real peers in the browser preview, so the key
// objects only need to round-trip through the store's structural validation.
import {
  createHash as nativeCreateHash,
  createHmac as nativeCreateHmac,
  randomBytes as nativeRandomBytes,
  randomUUID as nativeRandomUUID,
} from 'node:crypto'

export function createHash(...args) {
  return nativeCreateHash(...args)
}

export function createHmac(...args) {
  return nativeCreateHmac(...args)
}

export function randomBytes(...args) {
  return nativeRandomBytes(...args)
}

export function randomUUID(...args) {
  if (typeof nativeRandomUUID === 'function') return nativeRandomUUID(...args)
  const bytes = randomKeyBytes(16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Buffer.from(bytes).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function toBase64Url(bytes) {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function fromBase64Url(text) {
  let base64 = String(text).replace(/-/g, '+').replace(/_/g, '/')
  while (base64.length % 4 !== 0) base64 += '='
  return Buffer.from(base64, 'base64')
}

function randomKeyBytes(length) {
  const bytes = new Uint8Array(length)
  const webCrypto = globalThis.crypto
  if (webCrypto && typeof webCrypto.getRandomValues === 'function') webCrypto.getRandomValues(bytes)
  else for (let index = 0; index < length; index += 1) bytes[index] = Math.floor(Math.random() * 256)
  return bytes
}

function makeKeyObject(jwk) {
  return {
    type: jwk.d === undefined ? 'public' : 'private',
    export: () => ({ ...jwk }),
  }
}

export function generateKeyPairSync(type) {
  if (type !== 'ed25519' && type !== 'x25519') {
    throw new Error(`dsh preview: key type ${String(type)} is unavailable in the browser host`)
  }
  const crv = type === 'ed25519' ? 'Ed25519' : 'X25519'
  const publicBytes = randomKeyBytes(32)
  const privateBytes = randomKeyBytes(32)
  return {
    publicKey: makeKeyObject({ kty: 'OKP', crv, x: toBase64Url(publicBytes) }),
    privateKey: makeKeyObject({
      kty: 'OKP',
      crv,
      x: toBase64Url(publicBytes),
      d: toBase64Url(privateBytes),
    }),
  }
}

export function createPublicKey(input) {
  const key = input && typeof input === 'object' && input.key ? input.key : {}
  if (!key || key.kty !== 'OKP' || typeof key.x !== 'string') {
    throw new Error('dsh preview: invalid public key')
  }
  fromBase64Url(key.x)
  return makeKeyObject({ kty: 'OKP', crv: key.crv || 'Ed25519', x: key.x })
}

export function createPrivateKey(input) {
  const key = input && typeof input === 'object' && input.key ? input.key : {}
  if (!key || key.kty !== 'OKP' || typeof key.x !== 'string' || typeof key.d !== 'string') {
    throw new Error('dsh preview: invalid private key')
  }
  fromBase64Url(key.x)
  fromBase64Url(key.d)
  return makeKeyObject({ kty: 'OKP', crv: key.crv || 'Ed25519', x: key.x, d: key.d })
}

export function sign() {
  return Buffer.alloc(64)
}

export function verify() {
  return true
}

export function diffieHellman() {
  return Buffer.alloc(32)
}

export function hkdfSync(digest, ikm, salt, info, keylen) {
  const hash = String(digest || 'sha256')
    .toLowerCase()
    .replace(/-/g, '')
  const hmac = (key, data) => nativeCreateHmac(hash, Buffer.from(key)).update(Buffer.from(data)).digest()
  const ikmBytes = Buffer.from(ikm)
  const saltBytes = salt && salt.length ? Buffer.from(salt) : Buffer.alloc(32, 0)
  const prk = hmac(saltBytes, ikmBytes)
  const infoBytes = Buffer.from(info || [])
  const blocks = []
  let previous = Buffer.alloc(0)
  let total = 0
  for (let counter = 1; total < keylen; counter += 1) {
    previous = hmac(prk, Buffer.concat([previous, infoBytes, Buffer.from([counter])]))
    blocks.push(previous)
    total += previous.length
  }
  const result = Buffer.concat(blocks).subarray(0, keylen)
  return result.buffer.slice(result.byteOffset, result.byteOffset + result.byteLength)
}

export function createCipheriv() {
  throw new Error('dsh preview: node:crypto ciphers are unavailable in the browser host')
}

export function createDecipheriv() {
  throw new Error('dsh preview: node:crypto ciphers are unavailable in the browser host')
}

export function timingSafeEqual(left, right) {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  if (a.length !== b.length) return false
  let diff = 0
  for (let index = 0; index < a.length; index += 1) diff |= a[index] ^ b[index]
  return diff === 0
}
