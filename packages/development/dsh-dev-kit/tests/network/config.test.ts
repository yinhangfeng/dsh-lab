import { describe, expect, it } from 'vitest'
import {
  canonicalWorkspacePath,
  isAbsoluteWorkspacePath,
  normalizeBaseUrl,
  normalizeNetworkConfig,
  normalizeSharedId,
  sameWorkspacePath,
  trimWorkspacePath,
} from '../../src/network/config.js'

describe('network config normalization', () => {
  const TOKEN = '0123456789abcdef0123456789abcdef'

  it('fills defaults and accepts URL-only peers', () => {
    const { config, notes } = normalizeNetworkConfig({
      enabled: true,
      nodeId: 'win11',
      displayName: 'Win11 WSL',
      token: TOKEN,
      advertiseUrl: 'http://192.168.1.10:3080/',
      hubUrl: 'http://192.168.1.2:3080',
      peers: [{ url: 'http://192.168.1.3:3080/' }],
    } as never)
    expect(notes).toEqual([])
    expect(config).toEqual({
      enabled: true,
      nodeId: 'win11',
      displayName: 'Win11 WSL',
      token: TOKEN,
      advertiseUrl: 'http://192.168.1.10:3080',
      hubUrl: 'http://192.168.1.2:3080',
      bindHost: '0.0.0.0',
      port: 39871,
      peers: [{ url: 'http://192.168.1.3:3080' }],
    })
    expect('execPort' in config).toBe(false)
  })

  it('does not report token-missing while unconfigured', () => {
    const { config, notes } = normalizeNetworkConfig({
      enabled: true,
      nodeId: '',
      displayName: '',
      token: '',
      advertiseUrl: '',
      hubUrl: '',
      bindHost: '0.0.0.0',
      port: 39871,
      peers: [],
    })
    expect(config.token).toBe('')
    expect(notes).toEqual([])
  })

  it('reports token-missing when hubUrl is set and rejects invalid bind/port/token/nodeId/advertise/hub', () => {
    const { config, notes } = normalizeNetworkConfig({
      enabled: true,
      nodeId: 'bad id',
      displayName: '',
      token: 'short',
      advertiseUrl: 'http://192.168.1.10:3080/path',
      hubUrl: 'http://192.168.1.2:3080',
      bindHost: '::',
      port: 70000,
      peers: [],
    } as never)
    expect(notes).toEqual(
      expect.arrayContaining([
        'node-id-invalid',
        'token-invalid',
        'advertise-invalid',
        'bind-host-invalid',
        'port-invalid',
      ]),
    )
    expect(config.bindHost).toBe('0.0.0.0')
    expect(config.port).toBe(39871)
    const missing = normalizeNetworkConfig({
      enabled: true,
      nodeId: '',
      displayName: '',
      token: '',
      advertiseUrl: '',
      hubUrl: 'http://192.168.1.2:3080',
      bindHost: '127.0.0.1',
      port: 39872,
      peers: [],
    })
    expect(missing.notes).toContain('token-missing')
    expect(missing.config.bindHost).toBe('127.0.0.1')
    expect(missing.config.port).toBe(39872)
  })

  it('drops invalid and duplicate peers instead of partially applying them', () => {
    const { config, notes } = normalizeNetworkConfig({
      enabled: true,
      nodeId: 'win11',
      displayName: '',
      token: '',
      advertiseUrl: 'ftp://192.168.1.10:3080',
      hubUrl: 'not a url',
      bindHost: '0.0.0.0',
      port: 39871,
      peers: [
        { id: 'mac', name: 'Legacy fields are ignored', url: 'http://mac.local:3080' },
        { url: 'http://mac.local:3080/' },
        { url: 'http://bad.local:3080/path' },
      ],
    } as never)
    expect(config.displayName).toBe('')
    expect(config.peers).toEqual([{ url: 'http://mac.local:3080' }])
    expect(notes).toContain('peer-invalid')
    expect(notes).toContain('advertise-invalid')
    expect(notes).toContain('hub-invalid')
    expect(notes).not.toContain('token-missing')
    expect('mappings' in config).toBe(false)
  })

  it('validates only bare http(s) base URLs and absolute workspace paths', () => {
    expect(normalizeBaseUrl('http://127.0.0.1:3080')).toBe('http://127.0.0.1:3080')
    expect(normalizeBaseUrl('https://node.local/base/')).toBeUndefined()
    expect(normalizeBaseUrl('http://user:pass@node.local')).toBeUndefined()
    expect(normalizeBaseUrl('http://node.local?x=1')).toBeUndefined()
    expect(normalizeBaseUrl('http://[::1]:3080')).toBeUndefined()
    expect(normalizeBaseUrl('http://0.0.0.0:3080')).toBeUndefined()
    expect(isAbsoluteWorkspacePath('/work/a')).toBe(true)
    expect(isAbsoluteWorkspacePath('C:\\work\\a')).toBe(true)
    expect(isAbsoluteWorkspacePath('relative/a')).toBe(false)
    expect(trimWorkspacePath('/')).toBe('/')
    expect(trimWorkspacePath('C:\\')).toBe('C:\\')
    expect(trimWorkspacePath('/work/a///')).toBe('/work/a')
  })

  it('normalizes workspace paths for cross-platform comparison', () => {
    expect(canonicalWorkspacePath('/work/a/../b//./c/')).toBe('/work/b/c')
    expect(sameWorkspacePath('/work/a/../b/', '/work/b')).toBe(true)
    expect(sameWorkspacePath('/Work/b', '/work/b')).toBe(false)
    expect(canonicalWorkspacePath('C:\\Work\\Dsh\\..\\Lab\\')).toBe('c:/work/lab')
    expect(sameWorkspacePath('c:/work/lab/', 'C:\\Work\\Lab')).toBe(true)
    expect(canonicalWorkspacePath('\\\\Server\\Share\\Dir\\..\\Other')).toBe('//server/share/other')
  })

  it('validates shared workspace ids: trimmed, 1..64 chars, no control characters', () => {
    expect(normalizeSharedId('dsh-lab')).toBe('dsh-lab')
    expect(normalizeSharedId(' 共享工作区 ')).toBe('共享工作区')
    expect(normalizeSharedId('')).toBeUndefined()
    expect(normalizeSharedId('   ')).toBeUndefined()
    expect(normalizeSharedId('x'.repeat(65))).toBeUndefined()
    expect(normalizeSharedId('bad\nid')).toBeUndefined()
    expect(normalizeSharedId(42)).toBeUndefined()
  })
})
