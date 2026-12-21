import { describe, expect, it } from 'vitest'
import { formatInvite, NetworkInviteError, parseInvite } from '../../src/network/invite.js'

const TOKEN = '0123456789abcdef0123456789abcdef'

describe('network invites', () => {
  it('parses dsh-net and dsh-nets links with their own default ports', () => {
    expect(parseInvite(`dsh-net://hub.example#${TOKEN}`)).toEqual({
      hubUrl: 'http://hub.example:39871',
      token: TOKEN,
      secure: false,
    })
    expect(parseInvite(`dsh-net://hub.example:40000#${TOKEN}`)).toMatchObject({
      hubUrl: 'http://hub.example:40000',
    })
    expect(parseInvite(`dsh-nets://hub.example#${TOKEN}`)).toEqual({
      hubUrl: 'https://hub.example',
      token: TOKEN,
      secure: true,
    })
    expect(parseInvite(`dsh-nets://hub.example:8443#${TOKEN}`)).toMatchObject({
      hubUrl: 'https://hub.example:8443',
    })
  })

  it('formats invites from the effective advertise origin without duplicating default ports', () => {
    expect(formatInvite('http://hub.example:39871', TOKEN)).toBe(`dsh-net://hub.example#${TOKEN}`)
    expect(formatInvite('http://hub.example:40000/', TOKEN)).toBe(`dsh-net://hub.example:40000#${TOKEN}`)
    expect(formatInvite('https://hub.example:443', TOKEN)).toBe(`dsh-nets://hub.example#${TOKEN}`)
    expect(formatInvite('https://hub.example:8443', TOKEN)).toBe(`dsh-nets://hub.example:8443#${TOKEN}`)
    expect(formatInvite('http://hub.example', TOKEN)).toBe(`dsh-net://hub.example:80#${TOKEN}`)
    const formatted = formatInvite('https://192.0.2.10:9443', TOKEN)
    expect(parseInvite(formatted)).toMatchObject({ hubUrl: 'https://192.0.2.10:9443', token: TOKEN })
  })

  it('decodes the token fragment and rejects malformed invites', () => {
    expect(parseInvite(`  dsh-net://hub.example#${encodeURIComponent(TOKEN)}  `).token).toBe(TOKEN)
    const invalid = [
      '',
      'http://hub.example#token',
      `dsh-net://hub.example/path#${TOKEN}`,
      `dsh-net://hub.example?x=1#${TOKEN}`,
      `dsh-net://user:pass@hub.example#${TOKEN}`,
      'dsh-net://hub.example',
      `dsh-net://[::1]:39871#${TOKEN}`,
      `dsh-net://hub.example:70000#${TOKEN}`,
      `dsh-net://0.0.0.0#${TOKEN}`,
      `dsh-nets://0.0.0.0#${TOKEN}`,
      `dsh-net://999.999.999.999:39871#${TOKEN}`,
      `dsh-net://hub.example#%E0%A4%A`,
      `dsh-net://hub.example#short`,
    ]
    for (const value of invalid) {
      expect(() => parseInvite(value), value).toThrow(NetworkInviteError)
    }
    expect(() => parseInvite(`dsh-net://hub.example#short`)).toThrowError(
      expect.objectContaining({ code: 'invite-token-invalid' }),
    )
  })

  it('refuses to format invalid advertise origins or tokens', () => {
    expect(() => formatInvite('http://hub.example/path', TOKEN)).toThrowError(
      expect.objectContaining({ code: 'invite-invalid' }),
    )
    expect(() => formatInvite('http://[::1]:39871', TOKEN)).toThrow(NetworkInviteError)
    expect(() => formatInvite('http://0.0.0.0:39871', TOKEN)).toThrow(NetworkInviteError)
    expect(() => formatInvite('http://hub.example:39871', 'weak')).toThrow(NetworkInviteError)
  })
})
