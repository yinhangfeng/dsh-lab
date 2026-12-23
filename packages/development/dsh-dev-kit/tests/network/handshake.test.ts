import { describe, expect, it } from 'vitest'
import { currentHandshake, parseHandshake } from '../../src/network/handshake.js'
import { NETWORK_CAPABILITIES, NETWORK_PROTOCOL_VERSION } from '../../src/network/types.js'

const CAPS = [...NETWORK_CAPABILITIES]

describe('strict network handshake', () => {
  it('keeps the required capability snapshot exact', () => {
    expect([...NETWORK_CAPABILITIES]).toEqual([
      'health',
      'directory',
      'rpc.ping',
      'tools.catalog',
      'tools.proxy',
      'tools.gateway',
      'tools.scoped',
      'tools.content-blocks',
      'tools.binary-content',
      'presets',
      'fork.import',
      'fork.export',
      'sessions.list',
      'exec.stream',
      'gateway.relay',
      'gateway.punch',
      'e2ee.peer',
      'mux.stream',
      'transport.arq-sack',
      'transport.jumbo-relay',
    ])
  })

  it('emits the current protocol and required capability set', () => {
    const handshake = currentHandshake('0.4.4-next.0')
    expect(handshake).toEqual({
      protocolVersion: NETWORK_PROTOCOL_VERSION,
      pluginVersion: '0.4.4-next.0',
      capabilities: CAPS,
    })
  })

  it('accepts extra capabilities, deduplicates and trims the plugin version', () => {
    const result = parseHandshake({
      protocolVersion: NETWORK_PROTOCOL_VERSION,
      pluginVersion: ' 1.2.3 ',
      capabilities: [...CAPS, 'future.feature', 'future.feature'],
    })
    expect(result).toEqual({
      ok: true,
      handshake: {
        protocolVersion: NETWORK_PROTOCOL_VERSION,
        pluginVersion: '1.2.3',
        capabilities: [...CAPS, 'future.feature'],
      },
    })
  })

  it('rejects missing and invalid handshake fields with specific reasons', () => {
    expect(parseHandshake(null)).toEqual({ ok: false, reason: 'handshake-missing' })
    expect(parseHandshake({ protocolVersion: NETWORK_PROTOCOL_VERSION - 1, pluginVersion: '1.0.0' })).toEqual({
      ok: false,
      reason: 'handshake-missing',
    })
    expect(parseHandshake({ protocolVersion: '3', pluginVersion: '1.0.0', capabilities: CAPS }).ok).toBe(false)
    expect(parseHandshake({ protocolVersion: 2.5, pluginVersion: '1.0.0', capabilities: CAPS })).toEqual({
      ok: false,
      reason: 'protocol-invalid',
    })
    expect(parseHandshake({ protocolVersion: 4.5, pluginVersion: '1.0.0', capabilities: CAPS })).toEqual({
      ok: false,
      reason: 'protocol-invalid',
    })
    expect(
      parseHandshake({ protocolVersion: NETWORK_PROTOCOL_VERSION, pluginVersion: 'x'.repeat(129), capabilities: CAPS }),
    ).toEqual({
      ok: false,
      reason: 'plugin-version-invalid',
    })
    expect(
      parseHandshake({ protocolVersion: NETWORK_PROTOCOL_VERSION, pluginVersion: ' ', capabilities: CAPS }),
    ).toEqual({
      ok: false,
      reason: 'plugin-version-invalid',
    })
    expect(
      parseHandshake({ protocolVersion: NETWORK_PROTOCOL_VERSION, pluginVersion: '1.0.0', capabilities: 'all' }),
    ).toEqual({ ok: false, reason: 'capabilities-invalid' })
    expect(
      parseHandshake({
        protocolVersion: NETWORK_PROTOCOL_VERSION,
        pluginVersion: '1.0.0',
        capabilities: ['health', ''],
      }),
    ).toEqual({ ok: false, reason: 'capabilities-invalid' })
  })

  it('rejects a different protocol version or a missing required capability', () => {
    expect(
      parseHandshake({ protocolVersion: NETWORK_PROTOCOL_VERSION - 1, pluginVersion: '1.0.0', capabilities: CAPS }),
    ).toEqual({ ok: false, reason: 'protocol-mismatch' })
    expect(
      parseHandshake({
        protocolVersion: NETWORK_PROTOCOL_VERSION,
        pluginVersion: '1.0.0',
        capabilities: CAPS.filter((capability) => capability !== NETWORK_CAPABILITIES[NETWORK_CAPABILITIES.length - 1]),
      }),
    ).toEqual({ ok: false, reason: 'capabilities-mismatch' })
  })
})
