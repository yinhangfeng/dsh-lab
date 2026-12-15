import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  rpxDirectoryOf,
  rpxHasDirectory,
  rpxSelectedProject,
  rememberRpxDirectories,
  requestRpxShortcut,
  selectRpxProject,
} from '../../src/client/tree/rpx-target.ts'
import type { RpxDirectoryView } from '../../src/client/tree/rpx-summary.ts'

const UID = 'a'.repeat(32)
const directory: RpxDirectoryView = {
  path: '/workspace/app',
  configPath: '/workspace/app/rpx.config.ts',
  checkoutRoot: '/workspace/app',
  hasConfig: true,
  services: [{ uid: UID, id: 'web', to: null, url: null, kind: 'managed' }],
}

describe('rpx-target', () => {
  // The index is shared through the global object so the tab chunk and the menu chunk
  // see the same entries; each case starts from an empty one.
  beforeEach(() => {
    delete (globalThis as Record<string, unknown>)['__devKitRpxDirectories']
  })

  it('offers a directory to the row menu only after a read listed it', () => {
    expect(rpxHasDirectory(directory.path)).toBe(false)
    rememberRpxDirectories('session', [directory])
    expect(rpxHasDirectory(directory.path)).toBe(true)
    expect(rpxDirectoryOf('session', directory.path)).toBe(directory)
    // The per-Session lookup still refuses to serve another Session's read.
    expect(rpxDirectoryOf('other', directory.path)).toBeUndefined()
    expect(rpxDirectoryOf(undefined, directory.path)).toBeUndefined()
    expect(rpxDirectoryOf('session', '/workspace/elsewhere')).toBeUndefined()
  })

  it('replaces the previous read instead of accumulating stale directories', () => {
    rememberRpxDirectories('session', [directory])
    rememberRpxDirectories('session', [])
    expect(rpxDirectoryOf('session', directory.path)).toBeUndefined()
  })

  it('keeps the chosen project per Session so the tab reopens on it', () => {
    const configPath = directory.configPath ?? ''
    selectRpxProject('session', configPath)
    expect(rpxSelectedProject('session')).toBe(configPath)
    expect(rpxSelectedProject('another')).toBeUndefined()
  })

  it('notifies a mounted panel when the independent composer chunk selects a project', async () => {
    const session = 'two-chunks'
    vi.resetModules()
    const panel = await import('../../src/client/tree/rpx-target.ts')
    expect(panel.selectRpxProject).not.toBe(selectRpxProject)
    const changed = vi.fn()
    const unsubscribe = panel.subscribeRpxProject(changed)
    try {
      const configPath = '/workspace/app/rpx.config.ts'
      requestRpxShortcut(session, configPath)
      const first = panel.rpxPendingShortcut(session)!
      expect(first.configPath).toBe(configPath)
      expect(panel.rpxSelectedProject(session)).toBe(configPath)
      requestRpxShortcut(session, configPath)
      const latest = panel.rpxPendingShortcut(session)!
      expect(latest).not.toBe(first)
      panel.consumeRpxShortcut(session, first)
      expect(panel.rpxPendingShortcut(session)).toBe(latest)
      panel.consumeRpxShortcut(session, latest)
      expect(panel.rpxPendingShortcut(session)).toBeUndefined()
      expect(panel.rpxSelectedProject(session)).toBe(configPath)
      expect(changed).toHaveBeenCalledTimes(3)
    } finally {
      unsubscribe()
    }
  })
})
