import { describe, expect, it, vi } from 'vitest'
import { workspaceForSession, type WorkspaceRegistryLike } from '../../src/session-docs/workspace.js'

describe('session-docs workspaceForSession', () => {
  it('keeps resolving Host 0.3 workspace records through path', () => {
    const registry: WorkspaceRegistryLike = { list: () => [{ id: 'ws', path: '/legacy', sessionIds: ['s'] }] }
    expect(workspaceForSession(registry, undefined, 's')).toBe('/legacy')
  })

  it('resolves Host 0.4 workspace records through environments.mainDirectory', () => {
    const mainDirectory = vi.fn((id: string) => {
      if (id === 'env-1') return '/work/repo'
      throw new Error('unknown environment')
    })
    const registry: WorkspaceRegistryLike = {
      list: () => [{ id: 'ws', defaultEnvironmentId: 'env-1', sessionIds: ['s'] }],
      environments: { mainDirectory },
    }
    expect(workspaceForSession(registry, { get: () => ({ header: { cwd: '/elsewhere' } }) }, 's')).toBe('/work/repo')
    expect(mainDirectory).toHaveBeenCalledWith('env-1')
  })

  it('falls back to the session cwd when the default environment cannot resolve a directory', () => {
    const registry: WorkspaceRegistryLike = {
      list: () => [
        { id: 'ws', defaultEnvironmentId: 'missing', sessionIds: ['s'] },
        { id: 'ws-no-env', sessionIds: ['s2'] },
      ],
      environments: {
        mainDirectory: () => {
          throw new Error('gone')
        },
      },
    }
    const sessions = { get: (id: string) => ({ header: { cwd: `/cwd/${id}` } }) }
    expect(workspaceForSession(registry, sessions, 's')).toBe('/cwd/s')
    expect(workspaceForSession(registry, sessions, 's2')).toBe('/cwd/s2')
  })

  it('rejects malformed legacy and environment paths before falling back', () => {
    const registry: WorkspaceRegistryLike = {
      list: () => [
        { id: 'relative', path: 'relative/repo', defaultEnvironmentId: 'env', sessionIds: ['s'] },
        { id: 'too-long', path: `/${'a'.repeat(4096)}`, defaultEnvironmentId: 'env', sessionIds: ['s'] },
        { id: 'nul', path: '/bad\0path', defaultEnvironmentId: 'env', sessionIds: ['s'] },
        { id: 'relative-env', defaultEnvironmentId: 'bad-env', sessionIds: ['s2'] },
      ],
      environments: {
        mainDirectory: (id) => (id === 'env' ? '/resolved' : 'relative/env'),
      },
    }
    const sessions = { get: (id: string) => ({ header: { cwd: `/cwd/${id}` } }) }
    expect(workspaceForSession(registry, sessions, 's')).toBe('/resolved')
    expect(workspaceForSession(registry, sessions, 's2')).toBe('/cwd/s2')
  })

  it('accepts Windows absolute legacy paths', () => {
    const registry: WorkspaceRegistryLike = { list: () => [{ id: 'ws', path: 'C:\\work\\repo', sessionIds: ['s'] }] }
    expect(workspaceForSession(registry, undefined, 's')).toBe('C:\\work\\repo')
  })

  it('reports a failed default environment lookup through the warn hook', () => {
    const warn = vi.fn()
    const registry: WorkspaceRegistryLike = {
      list: () => [{ id: 'ws', defaultEnvironmentId: 'gone', sessionIds: ['s'] }],
      environments: {
        mainDirectory: () => {
          throw new Error('unknown environment')
        },
      },
    }
    const sessions = { get: () => ({ header: { cwd: '/cwd/s' } }) }
    expect(workspaceForSession(registry, sessions, 's', { warn })).toBe('/cwd/s')
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('gone'))
  })
})
