import { describe, expect, it } from 'vitest'
import {
  canonicalWorkspacePath,
  generateJoinKey,
  generateNetworkId,
  isAbsoluteWorkspacePath,
  isIPv4Literal,
  normalizeBaseUrl,
  normalizeNetworkConfig,
  normalizeSharedId,
  normalizeSharedWorkspaces,
  sameWorkspacePath,
  trimWorkspacePath,
  validSharedId,
} from '../../src/network/config.js'
import { DEFAULT_NETWORK_CONFIG, type NetworkConfig } from '../../src/network/types.js'

const NETWORK_ID = '0123456789abcdef0123456789abcdef'
const JOIN_KEY = 'A'.repeat(43)

function config(overrides: Partial<NetworkConfig> = {}): NetworkConfig {
  return {
    enabled: true,
    displayName: '  Workstation  ',
    description: '',
    role: 'gateway',
    gatewayUrl: 'https://Gateway.Example:39871/',
    networkId: NETWORK_ID.toUpperCase(),
    joinKey: JOIN_KEY,
    gatewayBindHost: '0.0.0.0',
    gatewayPort: 39871,
    pendingApproval: true,
    ...overrides,
  }
}

describe('network config normalization', () => {
  it('handles missing config and disabled defaults', () => {
    expect(normalizeNetworkConfig(undefined)).toEqual({ config: { ...DEFAULT_NETWORK_CONFIG }, notes: ['disabled'] })
    const result = normalizeNetworkConfig({ ...config(), enabled: false })
    expect(result.config.enabled).toBe(false)
    expect(result.notes).toContain('disabled')
  })

  it('normalizes a complete gateway and member config', () => {
    const gateway = normalizeNetworkConfig(config())
    expect(gateway.notes).toEqual([])
    expect(gateway.config).toMatchObject({
      enabled: true,
      displayName: 'Workstation',
      description: '',
      role: 'gateway',
      gatewayUrl: 'https://gateway.example:39871',
      networkId: NETWORK_ID,
      joinKey: JOIN_KEY,
      gatewayBindHost: '0.0.0.0',
      gatewayPort: 39871,
      pendingApproval: true,
    })
    expect(normalizeNetworkConfig(config({ role: 'unknown' as never })).config.role).toBe('member')
    expect(normalizeNetworkConfig(config({ displayName: 12 as never })).config.displayName).toBe('')
  })

  it('trims the node description and keeps it within one short line', () => {
    expect(normalizeNetworkConfig(config({ description: '  macOS laptop with Xcode  ' })).config.description).toBe(
      'macOS laptop with Xcode',
    )
    expect(normalizeNetworkConfig(config({ description: 'x'.repeat(300) })).config.description).toHaveLength(200)
    expect(normalizeNetworkConfig(config({ description: 12 as never })).config.description).toBe('')
  })

  it('collapses control characters, newlines and runs of spaces in the node description', () => {
    const dirty = normalizeNetworkConfig(config({ description: '\u001b[31m  mac\nXcode\u202e   with  browser  ' }))
    expect(dirty.config.description).toBe('mac Xcode with browser')
    const long = normalizeNetworkConfig(config({ description: 'y'.repeat(400) })).config.description
    expect(long).toHaveLength(200)
    expect(long.endsWith('…')).toBe(true)
  })

  it('reports invalid fields and keeps safe defaults', () => {
    const result = normalizeNetworkConfig({
      ...config(),
      networkId: 'bad',
      joinKey: 'bad',
      gatewayUrl: 'ftp://x',
      gatewayBindHost: 'host',
      gatewayPort: 99_999,
    })
    expect(result.notes).toEqual([
      'network-id-invalid',
      'join-key-invalid',
      'gateway-invalid',
      'bind-host-invalid',
      'port-invalid',
      'network-incomplete',
    ])
    expect(result.config.networkId).toBe('')
    expect(result.config.joinKey).toBe('')
    expect(result.config.gatewayUrl).toBe('')
    expect(result.config.gatewayBindHost).toBe('0.0.0.0')
    expect(result.config.gatewayPort).toBe(39871)
    const empty = normalizeNetworkConfig({ ...config(), gatewayBindHost: '', gatewayPort: 'x' as never })
    expect(empty.notes).toContain('bind-host-invalid')
    expect(empty.notes).toContain('port-invalid')
    const memberMissingUrl = normalizeNetworkConfig(config({ role: 'member', gatewayUrl: '' }))
    expect(memberMissingUrl.notes).toEqual(['network-incomplete'])
    const gatewayNoUrl = normalizeNetworkConfig({ ...config({ role: 'gateway' }), gatewayUrl: '' })
    expect(gatewayNoUrl.notes).toEqual([])
  })

  it('generates valid random identifiers', () => {
    for (let i = 0; i < 5; i += 1) {
      expect(generateNetworkId()).toMatch(/^[0-9a-f]{32}$/)
      expect(generateJoinKey()).toMatch(/^[A-Za-z0-9_-]{43}$/)
    }
  })
})

describe('URL, IPv4 and workspace helpers', () => {
  it('validates IPv4 literals and bare base URLs', () => {
    expect(isIPv4Literal('192.168.1.1')).toBe(true)
    expect(isIPv4Literal('0.0.0.0')).toBe(true)
    expect(isIPv4Literal('01.2.3.4')).toBe(false)
    expect(isIPv4Literal('256.1.1.1')).toBe(false)
    expect(isIPv4Literal('host')).toBe(false)
    expect(normalizeBaseUrl('https://Example.com:8080/')).toBe('https://example.com:8080')
    expect(normalizeBaseUrl('http://user@example.com')).toBeUndefined()
    expect(normalizeBaseUrl('http://example.com:80/path')).toBeUndefined()
    expect(normalizeBaseUrl('http://example.com:80?x=1')).toBeUndefined()
    expect(normalizeBaseUrl('http://example.com:80#x')).toBeUndefined()
    expect(normalizeBaseUrl('ftp://example.com')).toBeUndefined()
    expect(normalizeBaseUrl('http://[::1]:80')).toBeUndefined()
    expect(normalizeBaseUrl('http://0.0.0.0:80')).toBeUndefined()
    expect(normalizeBaseUrl('http://')).toBeUndefined()
    expect(normalizeBaseUrl(1)).toBeUndefined()
    expect(normalizeBaseUrl('')).toBeUndefined()
  })

  it('recognizes absolute and canonical workspace paths', () => {
    expect(isAbsoluteWorkspacePath('/a')).toBe(true)
    expect(isAbsoluteWorkspacePath('C:\\a')).toBe(true)
    expect(isAbsoluteWorkspacePath('\\\\server\\share')).toBe(true)
    expect(isAbsoluteWorkspacePath('relative')).toBe(false)
    expect(isAbsoluteWorkspacePath('')).toBe(false)
    expect(isAbsoluteWorkspacePath('/a\u0000b')).toBe(false)
    expect(trimWorkspacePath('/')).toBe('/')
    expect(trimWorkspacePath('C:\\')).toBe('C:\\')
    expect(trimWorkspacePath('/a/b///')).toBe('/a/b')
    expect(trimWorkspacePath('C:\\a\\')).toBe('C:\\a')
    expect(canonicalWorkspacePath('C:\\A\\b\\..\\c/')).toBe('c:/a/c')
    expect(canonicalWorkspacePath('\\\\Server\\Share\\Dir\\')).toBe('//server/share/dir')
    expect(canonicalWorkspacePath('/a//b/./c/../d')).toBe('/a/b/d')
    expect(canonicalWorkspacePath('/../x')).toBe('/x')
    expect(sameWorkspacePath('/a/b', '/a/./b/')).toBe(true)
    expect(sameWorkspacePath('C:\\A', 'c:/a')).toBe(true)
    expect(sameWorkspacePath('/A', '/a')).toBe(false)
  })

  it('normalizes shared ids and shared workspace lists', () => {
    expect(normalizeSharedId(' dsh-lab ')).toBe('dsh-lab')
    expect(normalizeSharedId('  dsh  ')).toBe('dsh')
    expect(normalizeSharedId('')).toBeUndefined()
    expect(normalizeSharedId('a'.repeat(65))).toBeUndefined()
    expect(normalizeSharedId('bad\u0001')).toBeUndefined()
    expect(normalizeSharedId(1)).toBeUndefined()
    expect(validSharedId('ok')).toBe(true)
    expect(validSharedId(' bad ')).toBe(false)
    const rows = normalizeSharedWorkspaces([
      { sharedId: 'a', path: '/x/', title: '  Title  ' },
      { sharedId: 'a', path: '/dup' },
      { sharedId: 'b', path: 'relative' },
      { sharedId: 'c', path: 'C:\\work', title: '' },
      null,
    ])
    expect(rows).toEqual([
      { sharedId: 'a', path: '/x', title: 'Title' },
      { sharedId: 'c', path: 'C:\\work' },
    ])
    expect(normalizeSharedWorkspaces('bad')).toEqual([])
  })
})
