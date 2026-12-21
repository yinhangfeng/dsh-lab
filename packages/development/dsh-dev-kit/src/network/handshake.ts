import { NETWORK_CAPABILITIES, NETWORK_PROTOCOL_VERSION, type NetworkHandshake } from './types.js'

export type HandshakeParseResult = { ok: true; handshake: NetworkHandshake } | { ok: false; reason: string }

/** The handshake this build advertises for itself. */
export function currentHandshake(pluginVersion: string): NetworkHandshake {
  return {
    protocolVersion: NETWORK_PROTOCOL_VERSION,
    pluginVersion,
    capabilities: [...NETWORK_CAPABILITIES],
  }
}

/**
 * Strict handshake validation: every field is required, protocolVersion must equal the current
 * protocol, and capabilities must include every currently required capability (extra ones are
 * allowed so a newer compatible node can advertise more). No legacy v1/v2 inference exists.
 */
export function parseHandshake(input: unknown): HandshakeParseResult {
  if (input === null || typeof input !== 'object') return { ok: false, reason: 'handshake-missing' }
  const value = input as Record<string, unknown>
  if (value.protocolVersion === undefined || value.pluginVersion === undefined || value.capabilities === undefined) {
    return { ok: false, reason: 'handshake-missing' }
  }
  if (typeof value.protocolVersion !== 'number' || !Number.isSafeInteger(value.protocolVersion)) {
    return { ok: false, reason: 'protocol-invalid' }
  }
  if (
    typeof value.pluginVersion !== 'string' ||
    value.pluginVersion.trim() === '' ||
    value.pluginVersion.length > 128
  ) {
    return { ok: false, reason: 'plugin-version-invalid' }
  }
  if (
    !Array.isArray(value.capabilities) ||
    value.capabilities.some((item) => typeof item !== 'string' || item.trim() === '')
  ) {
    return { ok: false, reason: 'capabilities-invalid' }
  }
  const capabilities = [...new Set(value.capabilities as string[])]
  if (value.protocolVersion !== NETWORK_PROTOCOL_VERSION) {
    return { ok: false, reason: 'protocol-mismatch' }
  }
  if (!NETWORK_CAPABILITIES.every((capability) => capabilities.includes(capability))) {
    return { ok: false, reason: 'capabilities-mismatch' }
  }
  return {
    ok: true,
    handshake: {
      protocolVersion: value.protocolVersion,
      pluginVersion: value.pluginVersion.trim(),
      capabilities,
    },
  }
}
