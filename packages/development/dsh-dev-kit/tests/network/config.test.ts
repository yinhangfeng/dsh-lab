import { describe, expect, it } from 'vitest'
import {
  isAbsoluteWorkspacePath,
  normalizeBaseUrl,
  normalizeNetworkConfig,
  resolveMappedWorkspace,
  trimWorkspacePath,
} from '../../src/network/config.js'

describe('network config normalization', () => {
  it('fills defaults and accepts a configured node', () => {
    const { config, notes } = normalizeNetworkConfig({
      enabled: true,
      nodeId: 'win11',
      displayName: 'Win11 WSL',
      token: 'secret',
      advertiseUrl: 'http://192.168.1.10:3080/',
      hubUrl: 'http://192.168.1.2:3080',
      peers: [{ id: 'mac', name: 'MacBook', url: 'http://192.168.1.3:3080/' }],
      mappings: [{ node: 'mac', local: '/home/yinhf/work/dsh-lab/', remote: '/Users/yinhf/work/dsh-lab/' }],
    })
    expect(notes).toEqual([])
    expect(config).toMatchObject({
      enabled: true,
      nodeId: 'win11',
      displayName: 'Win11 WSL',
      advertiseUrl: 'http://192.168.1.10:3080',
      hubUrl: 'http://192.168.1.2:3080',
      peers: [{ id: 'mac', name: 'MacBook', url: 'http://192.168.1.3:3080' }],
      mappings: [{ node: 'mac', local: '/home/yinhf/work/dsh-lab', remote: '/Users/yinhf/work/dsh-lab' }],
    })
  })

  it('drops invalid peers and mappings instead of partially applying them', () => {
    const { config, notes } = normalizeNetworkConfig({
      enabled: true,
      nodeId: 'win11',
      displayName: '',
      token: '',
      advertiseUrl: 'ftp://192.168.1.10:3080',
      hubUrl: 'not a url',
      peers: [
        { id: 'mac', name: '', url: 'http://mac.local:3080' },
        { id: 'mac', name: 'duplicate', url: 'http://other.local:3080' },
        { id: 'win11', name: 'self', url: 'http://self.local:3080' },
        { id: 'bad peer', name: 'bad', url: 'http://bad.local:3080' },
      ],
      mappings: [
        { node: 'mac', local: 'relative/path', remote: '/Users/yinhf/work' },
        { node: 'mac', local: '/home/yinhf/work', remote: 'relative' },
      ],
    })
    expect(config.displayName).toBe('win11')
    expect(config.peers).toEqual([{ id: 'mac', name: 'mac', url: 'http://mac.local:3080' }])
    expect(config.mappings).toEqual([])
    expect(notes).toContain('peer-invalid')
    expect(notes).toContain('mapping-invalid')
    expect(notes).toContain('token-missing')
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
})

describe('workspace mapping resolution', () => {
  const mappings = [
    { node: 'mac', local: '/home/yinhf/work', remote: '/Users/yinhf/work' },
    { node: 'mac', local: '/home/yinhf/work/dsh-lab', remote: '/Users/yinhf/code/dsh-lab' },
    { node: 'mac', local: '/home/yinhf/work/dsh-lab/sub', remote: '/Volumes/ext/sub' },
    { node: 'other', local: '/home/yinhf/work', remote: '/tmp/work' },
  ]

  it('uses the longest local prefix and preserves the suffix', () => {
    expect(resolveMappedWorkspace(mappings, 'mac', '/home/yinhf/work/dsh-lab')).toBe('/Users/yinhf/code/dsh-lab')
    expect(resolveMappedWorkspace(mappings, 'mac', '/home/yinhf/work/dsh-lab/packages/a')).toBe(
      '/Users/yinhf/code/dsh-lab/packages/a',
    )
    expect(resolveMappedWorkspace(mappings, 'mac', '/home/yinhf/work/project')).toBe('/Users/yinhf/work/project')
    expect(resolveMappedWorkspace(mappings, 'mac', '/home/yinhf/work/dsh-lab/sub/file.ts')).toBe(
      '/Volumes/ext/sub/file.ts',
    )
  })

  it('matches on path boundaries and returns undefined when no mapping applies', () => {
    expect(resolveMappedWorkspace(mappings, 'mac', '/home/yinhf/work/application')).toBe(
      '/Users/yinhf/work/application',
    )
    expect(resolveMappedWorkspace(mappings, 'mac', '/home/yinhf/workspace')).toBeUndefined()
    expect(resolveMappedWorkspace(mappings, 'unknown', '/home/yinhf/work')).toBeUndefined()
    expect(resolveMappedWorkspace(mappings, 'mac', 'relative/path')).toBeUndefined()
  })

  it('maps a root-level mapping without producing a missing separator', () => {
    expect(resolveMappedWorkspace([{ node: 'mac', local: '/', remote: '/Users/yinhf' }], 'mac', '/work/dsh-lab')).toBe(
      '/Users/yinhf/work/dsh-lab',
    )
  })
})
