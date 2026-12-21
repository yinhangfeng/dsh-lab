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
  it('fills defaults and accepts URL-only peers', () => {
    const { config, notes } = normalizeNetworkConfig({
      enabled: true,
      nodeId: 'win11',
      displayName: 'Win11 WSL',
      token: 'secret',
      advertiseUrl: 'http://192.168.1.10:3080/',
      hubUrl: 'http://192.168.1.2:3080',
      peers: [{ url: 'http://192.168.1.3:3080/' }],
    } as never)
    expect(notes).toEqual([])
    expect(config).toEqual({
      enabled: true,
      nodeId: 'win11',
      displayName: 'Win11 WSL',
      token: 'secret',
      advertiseUrl: 'http://192.168.1.10:3080',
      hubUrl: 'http://192.168.1.2:3080',
      execPort: 39871,
      peers: [{ url: 'http://192.168.1.3:3080' }],
    })
  })

  it('drops invalid and duplicate peers instead of partially applying them', () => {
    const { config, notes } = normalizeNetworkConfig({
      enabled: true,
      nodeId: 'win11',
      displayName: '',
      token: '',
      advertiseUrl: 'ftp://192.168.1.10:3080',
      hubUrl: 'not a url',
      peers: [
        { id: 'mac', name: 'Legacy fields are ignored', url: 'http://mac.local:3080' },
        { url: 'http://mac.local:3080/' },
        { url: 'http://bad.local:3080/path' },
      ],
    } as never)
    expect(config.displayName).toBe('win11')
    expect(config.peers).toEqual([{ url: 'http://mac.local:3080' }])
    expect(notes).toContain('peer-invalid')
    expect(notes).toContain('token-missing')
    expect('mappings' in config).toBe(false)
  })

  it('validates only bare http(s) base URLs and absolute workspace paths', () => {
    expect(normalizeBaseUrl('http://127.0.0.1:3080')).toBe('http://127.0.0.1:3080')
    expect(normalizeBaseUrl('https://node.local/base/')).toBeUndefined()
    expect(normalizeBaseUrl('http://user:pass@node.local')).toBeUndefined()
    expect(normalizeBaseUrl('http://node.local?x=1')).toBeUndefined()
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
