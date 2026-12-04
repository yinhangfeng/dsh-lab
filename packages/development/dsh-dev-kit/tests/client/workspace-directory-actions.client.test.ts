import { describe, expect, it, vi } from 'vitest'
import { createWorkspaceDirectoryActions } from '../../src/client/organization/workspace-directory-actions.ts'

const listing = { path: '/home', home: '/home', crumbs: [], entries: [], truncated: false }
const nativeRefusal = () =>
  Object.assign(new Error('native only'), {
    name: 'DirectoryBrowseError',
    rpcError: { code: 'directory-picker/unavailable', details: { capability: 'native' } },
  })
function harness() {
  const ui = {
    listDirectory: vi.fn(async () => listing),
    createDirectory: vi.fn(async () => '/home/new'),
    pickDirectory: vi.fn(async (): Promise<string | null> => '/chosen'),
  }
  const create = vi.fn(async () => {})
  return { ui, create, actions: createWorkspaceDirectoryActions(ui, create), signal: new AbortController() }
}

describe('public directory backend adapter', () => {
  it('opens browse directly without the native RPC or implicit Workspace registration', async () => {
    const h = harness()
    expect(await h.actions.open(h.signal.signal)).toEqual({ kind: 'browse', listing })
    expect(h.ui.listDirectory).toHaveBeenCalledExactlyOnceWith(undefined, h.signal.signal)
    expect(h.ui.pickDirectory).not.toHaveBeenCalled()
    expect(h.create).not.toHaveBeenCalled()
  })
  it.each(['/chosen', null])('uses a confirmed native backend and preserves its %s result', async (path) => {
    const h = harness()
    h.ui.listDirectory.mockRejectedValueOnce(nativeRefusal())
    h.ui.pickDirectory.mockResolvedValueOnce(path)
    expect(await h.actions.open(h.signal.signal)).toEqual({ kind: 'native', path })
    expect(h.ui.pickDirectory).toHaveBeenCalledOnce()
    expect(h.create).not.toHaveBeenCalled()
  })
  it.each([
    undefined,
    null,
    'failure',
    new Error('offline'),
    { name: 'OtherError', rpcError: { code: 'directory-picker/unavailable', details: { capability: 'native' } } },
    { name: 'DirectoryBrowseError', rpcError: { code: 'gateway/forbidden', details: { capability: 'native' } } },
    { name: 'DirectoryBrowseError', rpcError: { code: 'directory-picker/unreadable', details: {} } },
    {
      name: 'DirectoryBrowseError',
      rpcError: { code: 'directory-picker/unavailable', details: { capability: 'browse' } },
    },
    { name: 'DirectoryBrowseError', rpcError: null },
    { name: 'DirectoryBrowseError', rpcError: { code: 'directory-picker/unavailable' } },
  ])('does not guess a native fallback for other or malformed failures (%s)', async (reason) => {
    const h = harness()
    h.ui.listDirectory.mockRejectedValueOnce(reason)
    await expect(h.actions.open(h.signal.signal)).rejects.toBe(reason)
    expect(h.ui.pickDirectory).not.toHaveBeenCalled()
  })
  it('does not start any read for a retired interaction', async () => {
    const h = harness()
    h.signal.abort()
    await expect(h.actions.open(h.signal.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(h.ui.listDirectory).not.toHaveBeenCalled()
  })
  it('does not launch native work when a late capability answer belongs to a closed interaction', async () => {
    const h = harness()
    let fail!: (reason: unknown) => void
    h.ui.listDirectory.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject
        }),
    )
    const result = h.actions.open(h.signal.signal)
    h.signal.abort()
    fail(nativeRefusal())
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(h.ui.pickDirectory).not.toHaveBeenCalled()
  })
  it('discards a late native answer after closure without adopting its path', async () => {
    const h = harness()
    h.ui.listDirectory.mockRejectedValueOnce(nativeRefusal())
    let finish!: (value: string) => void
    h.ui.pickDirectory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const result = h.actions.open(h.signal.signal)
    await vi.waitFor(() => expect(h.ui.pickDirectory).toHaveBeenCalledOnce())
    h.signal.abort()
    finish('/late')
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(h.create).not.toHaveBeenCalled()
  })
  it.each([
    null,
    {},
    { ...listing, path: '' },
    { ...listing, home: '' },
    { ...listing, crumbs: [{}] },
    { ...listing, entries: [{ name: 'bad', path: '/bad' }] },
    { ...listing, entries: 'not a list' },
    { ...listing, truncated: 'yes' },
  ])('rejects malformed directory listings without attempting native fallback (%s)', async (value) => {
    const h = harness()
    h.ui.listDirectory.mockResolvedValueOnce(value as unknown as typeof listing)
    await expect(h.actions.open(h.signal.signal)).rejects.toThrow('directory-listing/invalid')
    expect(h.ui.pickDirectory).not.toHaveBeenCalled()
  })
  it('validates later navigation listings as well as the initial response', async () => {
    const h = harness()
    h.ui.listDirectory.mockResolvedValueOnce({ ...listing, entries: [{}] } as unknown as typeof listing)
    await expect(h.actions.list('/bad', h.signal.signal)).rejects.toThrow('directory-listing/invalid')
    expect(h.create).not.toHaveBeenCalled()
  })
  it('passes navigation, folder creation and adoption only to their public owners', async () => {
    const h = harness()
    await h.actions.list('/home', h.signal.signal)
    expect(h.ui.listDirectory).toHaveBeenCalledExactlyOnceWith('/home', h.signal.signal)
    expect(await h.actions.createDirectory('/home', 'new')).toBe('/home/new')
    expect(h.ui.createDirectory).toHaveBeenCalledExactlyOnceWith('/home', 'new')
    await h.actions.createWorkspace('/home/new')
    expect(h.create).toHaveBeenCalledExactlyOnceWith('/home/new')
  })
})
