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
})
