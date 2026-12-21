import { describe, expect, it } from 'vitest'
import { formatInvite, NetworkInviteError, parseInvite } from '../../src/network/invite.js'

const NETWORK_ID = '0123456789abcdef0123456789abcdef'
const JOIN_KEY = 'A'.repeat(43)

describe('network invites', () => {
  it('formats and parses insecure, secure and custom-port invites', () => {
    const plain = formatInvite('http://gateway.example:39871', NETWORK_ID, JOIN_KEY)
    expect(plain).toBe(`dsh-net://gateway.example/${NETWORK_ID}#${JOIN_KEY}`)
    expect(parseInvite(plain)).toEqual({
      gatewayUrl: 'http://gateway.example:39871',
      networkId: NETWORK_ID,
      joinKey: JOIN_KEY,
      secure: false,
    })
    expect(parseInvite(plain.toUpperCase().replace('DSH-NET', 'dsh-net'))).toMatchObject({ networkId: NETWORK_ID })
    const secure = formatInvite('https://gateway.example', NETWORK_ID, JOIN_KEY)
    expect(secure).toBe(`dsh-nets://gateway.example/${NETWORK_ID}#${JOIN_KEY}`)
    expect(parseInvite(secure)).toMatchObject({ gatewayUrl: 'https://gateway.example', secure: true })
    const custom = formatInvite('https://gateway.example:8443', NETWORK_ID, JOIN_KEY)
    expect(custom).toContain(':8443')
    expect(parseInvite(custom).gatewayUrl).toBe('https://gateway.example:8443')
    const http80 = formatInvite('http://gateway.example:80', NETWORK_ID, JOIN_KEY)
    expect(http80).toBe(`dsh-net://gateway.example:80/${NETWORK_ID}#${JOIN_KEY}`)
    expect(parseInvite(`  ${plain}  `).gatewayUrl).toBe('http://gateway.example:39871')
    expect(parseInvite(plain.replace('#', '#' + encodeURIComponent(JOIN_KEY).slice(0, 0))).joinKey).toBe(JOIN_KEY)
  })

  it('rejects malformed invite strings and invalid parts', () => {
    for (const bad of [
      '',
      'http://x',
      'dsh-net://',
      'dsh-net://host',
      'dsh-net://host/a/b#x',
      'dsh-net://user@host/abc#x',
    ]) {
      expect(() => parseInvite(bad)).toThrow(NetworkInviteError)
    }
    expect(() => parseInvite(`dsh-net://host/${NETWORK_ID}`)).toThrow('invite-join-key-invalid')
    expect(() => parseInvite(`dsh-net://host/nothex#${JOIN_KEY}`)).toThrow('invite-network-invalid')
    expect(() => parseInvite(`dsh-net://host/${NETWORK_ID}#short`)).toThrow('invite-join-key-invalid')
    expect(() => parseInvite('dsh-net://h ost/abc#x')).toThrow('invite-invalid')
    expect(() => parseInvite('dsh-net://host:99999/abc#x')).toThrow('invite-invalid')
    expect(() => formatInvite('ftp://host', NETWORK_ID, JOIN_KEY)).toThrow('invite-invalid')
    expect(() => formatInvite('http://host', 'bad', JOIN_KEY)).toThrow('invite-invalid')
    expect(() => formatInvite('http://host', NETWORK_ID, 'bad')).toThrow('invite-invalid')
    try {
      parseInvite('dsh-net://host/nothex#x')
    } catch (error) {
      expect(error).toBeInstanceOf(NetworkInviteError)
      expect((error as NetworkInviteError).code).toBe('invite-network-invalid')
    }
  })
})
