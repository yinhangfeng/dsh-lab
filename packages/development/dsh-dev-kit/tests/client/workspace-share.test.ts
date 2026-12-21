// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import {
  defaultSharedId,
  loadWorkspaceShares,
  parseWorkspaceShares,
  saveWorkspaceShare,
  validSharedIdInput,
} from '../../src/client/organization/workspace-share.ts'

describe('workspace sharing client helpers', () => {
  it('defaults a shared id from the workspace name and validates it', () => {
    expect(defaultSharedId('dsh-lab')).toBe('dsh-lab')
    expect(defaultSharedId('  我的工作区  ')).toBe('我的工作区')
    expect(defaultSharedId('')).toBe('workspace')
    expect(defaultSharedId('x'.repeat(80))).toHaveLength(64)
    expect(validSharedIdInput('dsh-lab')).toBe(true)
    expect(validSharedIdInput(' 共享 ')).toBe(true)
    expect(validSharedIdInput('')).toBe(false)
    expect(validSharedIdInput('   ')).toBe(false)
    expect(validSharedIdInput('x'.repeat(65))).toBe(false)
    expect(validSharedIdInput('bad\nid')).toBe(false)
  })

  it('parses owner snapshots strictly', () => {
    const snapshot = {
      schemaVersion: 1,
      networkEnabled: true,
      workspaces: [{ workspaceId: 'ws-1', sharedId: 'dsh-lab', linkedNodes: [{ id: 'mac', name: 'MacBook Pro' }] }],
      sharedIdOptions: [{ sharedId: 'dsh-lab', nodes: ['MacBook Pro'] }],
    }
    expect(parseWorkspaceShares(snapshot)).toEqual({
      networkEnabled: true,
      workspaces: snapshot.workspaces,
      sharedIdOptions: snapshot.sharedIdOptions,
    })
    expect(parseWorkspaceShares({ ...snapshot, schemaVersion: 3 })).toBeUndefined()
    expect(parseWorkspaceShares({ ...snapshot, workspaces: [{ workspaceId: 'ws-1' }] })).toBeUndefined()
    expect(parseWorkspaceShares({ ...snapshot, sharedIdOptions: undefined })).toBeUndefined()
    expect(
      parseWorkspaceShares({ ...snapshot, sharedIdOptions: [{ sharedId: 'dsh-lab', nodes: ['MacBook Pro', 3] }] }),
    ).toBeUndefined()
    expect(parseWorkspaceShares({ ...snapshot, sharedIdOptions: [{ sharedId: 'dsh-lab' }] })).toBeUndefined()
    expect(parseWorkspaceShares(null)).toBeUndefined()
  })

  it('loads and saves through the owner route', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            schemaVersion: 1,
            networkEnabled: true,
            workspaces: [{ workspaceId: 'ws-1', sharedId: 'dsh-lab', linkedNodes: [] }],
            sharedIdOptions: [],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            schemaVersion: 1,
            networkEnabled: true,
            workspaces: [{ workspaceId: 'ws-1', sharedId: 'renamed', linkedNodes: [] }],
            sharedIdOptions: [],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'shared-id-conflict' }), { status: 409 }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const loaded = await loadWorkspaceShares()
      expect(loaded.workspaces[0]).toMatchObject({ workspaceId: 'ws-1', sharedId: 'dsh-lab' })
      const saved = await saveWorkspaceShare({ workspaceId: 'ws-1', shared: true, sharedId: ' renamed ' })
      expect(saved).toMatchObject({ ok: true, snapshot: { workspaces: [{ sharedId: 'renamed' }] } })
      expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
        workspaceId: 'ws-1',
        shared: true,
        sharedId: 'renamed',
      })
      const conflict = await saveWorkspaceShare({ workspaceId: 'ws-1', shared: true, sharedId: 'dup' })
      expect(conflict).toEqual({ ok: false, error: 'shared-id-conflict' })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
