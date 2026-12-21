import { DEFAULT_NETWORK_PORT } from './types.js'

// Kept self-contained (no Node/Node-only schema imports) so the browser client can reuse it.
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/

function normalizeOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const raw = value.trim()
  if (raw === '' || raw.length > 2048) return undefined
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined
    if (url.pathname !== '/' && url.pathname !== '') return undefined
    if (url.hostname === '' || url.hostname.includes(':') || url.hostname.startsWith('[')) return undefined
    if (url.hostname === '0.0.0.0') return undefined
    return url.origin
  } catch {
    return undefined
  }
}

export type InviteErrorCode = 'invite-invalid' | 'invite-token-invalid'

export class NetworkInviteError extends Error {
  readonly code: InviteErrorCode

  constructor(code: InviteErrorCode) {
    super(code)
    this.name = 'NetworkInviteError'
    this.code = code
  }
}

export interface ParsedInvite {
  hubUrl: string
  token: string
  secure: boolean
}

const INVITE_SCHEME = 'dsh-net:'
const SECURE_INVITE_SCHEME = 'dsh-nets:'
const SECURE_DEFAULT_PORT = 443

/**
 * Parse a `dsh-net://host[:port]#token` or `dsh-nets://host[:port]#token` invite.
 * Default port is 39871 for dsh-net and 443 for dsh-nets. IPv6 is intentionally rejected.
 */
export function parseInvite(value: string): ParsedInvite {
  const raw = value.trim()
  if (raw === '' || raw.length > 2048) throw new NetworkInviteError('invite-invalid')
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new NetworkInviteError('invite-invalid')
  }
  if (url.protocol !== INVITE_SCHEME && url.protocol !== SECURE_INVITE_SCHEME) {
    throw new NetworkInviteError('invite-invalid')
  }
  if (url.username !== '' || url.password !== '' || url.search !== '') {
    throw new NetworkInviteError('invite-invalid')
  }
  if (url.pathname !== '' && url.pathname !== '/') throw new NetworkInviteError('invite-invalid')
  if (url.hash === '') throw new NetworkInviteError('invite-invalid')
  const host = url.hostname
  if (host === '' || host.includes(':') || host.includes('[') || host.includes(']') || /\s/.test(host)) {
    throw new NetworkInviteError('invite-invalid')
  }
  const secure = url.protocol === SECURE_INVITE_SCHEME
  const defaultPort = secure ? SECURE_DEFAULT_PORT : DEFAULT_NETWORK_PORT
  let port = defaultPort
  if (url.port !== '') {
    if (!/^\d{1,5}$/.test(url.port)) throw new NetworkInviteError('invite-invalid')
    port = Number(url.port)
    if (port < 1 || port > 65535) throw new NetworkInviteError('invite-invalid')
  }
  let token: string
  try {
    token = decodeURIComponent(url.hash.slice(1))
  } catch {
    throw new NetworkInviteError('invite-invalid')
  }
  if (!TOKEN_PATTERN.test(token)) throw new NetworkInviteError('invite-token-invalid')
  const candidate = secure
    ? port === SECURE_DEFAULT_PORT
      ? `https://${host}`
      : `https://${host}:${port}`
    : `http://${host}:${port}`
  const hubUrl = normalizeOrigin(candidate)
  if (hubUrl === undefined) throw new NetworkInviteError('invite-invalid')
  return { hubUrl, token, secure }
}

/** Build a share link directly from an effective advertise origin (never re-appends config.port). */
export function formatInvite(advertiseUrl: string, token: string): string {
  const origin = normalizeOrigin(advertiseUrl)
  if (origin === undefined) throw new NetworkInviteError('invite-invalid')
  if (!TOKEN_PATTERN.test(token)) throw new NetworkInviteError('invite-invalid')
  const url = new URL(origin)
  const secure = url.protocol === 'https:'
  const host = url.hostname
  const port = url.port !== '' ? Number(url.port) : secure ? SECURE_DEFAULT_PORT : 80
  const defaultPort = secure ? SECURE_DEFAULT_PORT : DEFAULT_NETWORK_PORT
  const scheme = secure ? 'dsh-nets' : 'dsh-net'
  const portPart = port === defaultPort ? '' : `:${port}`
  return `${scheme}://${host}${portPart}#${encodeURIComponent(token)}`
}
