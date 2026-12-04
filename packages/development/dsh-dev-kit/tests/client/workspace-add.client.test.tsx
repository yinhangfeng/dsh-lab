// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceAdd } from '../../src/client/organization/WorkspaceAdd.tsx'
import { ORGANIZATION_COPY } from '../../src/client/organization/locale.ts'
import type { OrganizationBodyProps } from '../../src/client/organization/contracts.ts'
import type {
  WorkspaceDirectoryActions,
  WorkspaceDirectoryListing,
} from '../../src/client/organization/WorkspaceDirectoryDialog.tsx'

// Real owned Dialog and primitives; only public Host operations are fake. No filesystem/registry writes.
if (!globalThis.ResizeObserver) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
}
afterEach(cleanup)
const copy = ORGANIZATION_COPY.en
const listing = (path = '/home'): WorkspaceDirectoryListing => ({
  path,
  home: '/home',
  truncated: false,
  crumbs:
    path === '/'
      ? [{ name: '/', path: '/', hidden: false }]
      : [
          { name: '/', path: '/', hidden: false },
          { name: path.split('/').at(-1)!, path, hidden: false },
        ],
  entries: [
    { name: 'project', path: `${path}/project`, hidden: false },
    { name: '.hidden', path: `${path}/.hidden`, hidden: true },
  ],
})
function harness() {
  let available = true
  const listeners = new Set<() => void>()
  const open = vi.fn<WorkspaceDirectoryActions['open']>(async () => ({ kind: 'browse', listing: listing() }))
  const list = vi.fn<WorkspaceDirectoryActions['list']>(async (path) => listing(path))
  const createDirectory = vi.fn<WorkspaceDirectoryActions['createDirectory']>(async (path, name) => `${path}/${name}`)
  const createWorkspace = vi.fn<WorkspaceDirectoryActions['createWorkspace']>(async () => {})
  const workspaceDirectory: WorkspaceDirectoryActions = { open, list, createDirectory, createWorkspace }
  const props = {
    enabled: true,
    workspaceDirectory,
    useWorkspaceAddAvailable: ((select) =>
      select(
        React.useSyncExternalStore(
          (notify) => {
            listeners.add(notify)
            return () => {
              listeners.delete(notify)
            }
          },
          () => available,
        ),
      )) as OrganizationBodyProps['useWorkspaceAddAvailable'],
    t: (key: string) => (copy as Record<string, string>)[key] ?? key,
  }
  return {
    props,
    open,
    list,
    createDirectory,
    createWorkspace,
    available: (value: boolean) => {
      available = value
      for (const listener of listeners) listener()
    },
  }
}
async function openDialog() {
  fireEvent.click(screen.getByRole('button', { name: copy.addWorkspace }))
  await screen.findByRole('dialog', { name: copy.workspaceDirectoryTitle })
  await act(async () => {})
}
const openSelected = () => fireEvent.click(screen.getByRole('button', { name: copy.workspaceDirectoryOpen }))

describe('add-only Workspace directory selection', () => {
  it('opens the directory Dialog in one click with no Workspace menu and only registers after confirmation', async () => {
    const h = harness()
    render(<WorkspaceAdd {...h.props} />)
    expect(h.open).not.toHaveBeenCalled()
    await openDialog()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(h.open).toHaveBeenCalledOnce()
    expect(h.createWorkspace).not.toHaveBeenCalled()
    openSelected()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(h.createWorkspace).toHaveBeenCalledExactlyOnceWith('/home')
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: copy.addWorkspace })))
  })
  it('cancels without writes or failure notices and can reopen', async () => {
    const h = harness()
    render(<WorkspaceAdd {...h.props} />)
    await openDialog()
    fireEvent.click(screen.getAllByRole('button', { name: copy.cancel }).at(-1)!)
    expect(h.createWorkspace).not.toHaveBeenCalled()
    expect(screen.queryByText(copy.addWorkspaceFailed)).toBeNull()
    await openDialog()
    expect(h.open).toHaveBeenCalledTimes(2)
  })
  it('does not steal a newer control focus while deferred restoration is pending', async () => {
    const h = harness()
    render(
      <>
        <input aria-label="Other control" />
        <WorkspaceAdd {...h.props} />
      </>,
    )
    await openDialog()
    fireEvent.click(screen.getAllByRole('button', { name: copy.cancel }).at(-1)!)
    const other = screen.getByRole('textbox', { name: 'Other control' })
    other.focus()
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    })
    expect(document.activeElement).toBe(other)
  })
  it('cancels an unfinished directory read and ignores its late listing', async () => {
    const h = harness()
    let finish!: (value: { kind: 'browse'; listing: WorkspaceDirectoryListing }) => void
    h.open.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    render(<WorkspaceAdd {...h.props} />)
    await openDialog()
    const signal = h.open.mock.calls[0]![0]
    fireEvent.click(screen.getAllByRole('button', { name: copy.cancel }).at(-1)!)
    expect(signal.aborted).toBe(true)
    await act(async () => {
      finish({ kind: 'browse', listing: listing('/late') })
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(h.createWorkspace).not.toHaveBeenCalled()
  })
  it('browses actual directories, breadcrumbs and Home while hiding hidden folders until requested', async () => {
    const h = harness()
    render(<WorkspaceAdd {...h.props} />)
    await openDialog()
    expect(screen.queryByRole('button', { name: '.hidden' })).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: copy.workspaceDirectoryShowHidden }))
    expect(screen.getByRole('button', { name: '.hidden' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'project' }))
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: copy.workspaceDirectoryPath })).toHaveProperty(
        'value',
        '/home/project',
      ),
    )
    expect(h.list.mock.calls[0]![0]).toBe('/home/project')
    fireEvent.click(screen.getByRole('button', { name: copy.workspaceDirectoryHome }))
    await act(async () => {})
    expect(h.list.mock.lastCall![0]).toBe('/home')
    fireEvent.click(screen.getByRole('button', { name: '/' }))
    await act(async () => {})
    expect(h.list.mock.lastCall![0]).toBe('/')
  })
  it('cannot adopt an edited path or an old directory after a failed read', async () => {
    const h = harness()
    render(<WorkspaceAdd {...h.props} />)
    await openDialog()
    const path = screen.getByRole('textbox', { name: copy.workspaceDirectoryPath })
    fireEvent.change(path, { target: { value: '/denied' } })
    expect(screen.getByRole('button', { name: copy.workspaceDirectoryOpen })).toHaveProperty('disabled', true)
    h.list.mockRejectedValueOnce(new Error('denied'))
    fireEvent.click(screen.getByRole('button', { name: copy.workspaceDirectoryBrowse }))
    expect(await screen.findByText(copy.workspaceDirectoryReadFailed)).toBeTruthy()
    fireEvent.change(path, { target: { value: '/home' } })
    openSelected()
    expect(h.createWorkspace).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: copy.workspaceDirectoryBrowse }))
    await act(async () => {})
    openSelected()
    await act(async () => {})
    expect(h.createWorkspace).toHaveBeenCalledExactlyOnceWith('/home')
  })
  it('creates a child directory and only registers it after its successful listing and explicit Open', async () => {
    const h = harness()
    render(<WorkspaceAdd {...h.props} />)
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: copy.workspaceDirectoryNewFolder }))
    fireEvent.change(screen.getByRole('textbox', { name: copy.workspaceDirectoryFolderName }), {
      target: { value: 'new' },
    })
    fireEvent.click(screen.getByRole('button', { name: copy.workspaceDirectoryCreateFolder }))
    await act(async () => {})
    expect(h.createDirectory).toHaveBeenCalledExactlyOnceWith('/home', 'new')
    expect(h.list.mock.lastCall![0]).toBe('/home/new')
    expect(h.createWorkspace).not.toHaveBeenCalled()
    openSelected()
    await act(async () => {})
    expect(h.createWorkspace).toHaveBeenCalledExactlyOnceWith('/home/new')
  })
  it.each(['', '.', '..', 'a/b', 'a\\b'])('rejects invalid folder names (%s) before any Host write', async (name) => {
    const h = harness()
    render(<WorkspaceAdd {...h.props} />)
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: copy.workspaceDirectoryNewFolder }))
    fireEvent.change(screen.getByRole('textbox', { name: copy.workspaceDirectoryFolderName }), {
      target: { value: name },
    })
    fireEvent.submit(screen.getByRole('textbox', { name: copy.workspaceDirectoryFolderName }).closest('form')!)
    expect(await screen.findByText(copy.workspaceDirectoryInvalidName)).toBeTruthy()
    expect(h.createDirectory).not.toHaveBeenCalled()
  })
  it('lets the operator change a failed folder name and retry without registering the old directory', async () => {
    const h = harness()
    h.createDirectory.mockRejectedValueOnce(new Error('exists'))
    render(<WorkspaceAdd {...h.props} />)
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: copy.workspaceDirectoryNewFolder }))
    fireEvent.change(screen.getByRole('textbox', { name: copy.workspaceDirectoryFolderName }), {
      target: { value: 'exists' },
    })
    fireEvent.click(screen.getByRole('button', { name: copy.workspaceDirectoryCreateFolder }))
    expect(await screen.findByText(copy.workspaceDirectoryCreateFolderFailed)).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: copy.workspaceDirectoryFolderName }), {
      target: { value: 'fresh' },
    })
    fireEvent.click(screen.getByRole('button', { name: copy.workspaceDirectoryCreateFolder }))
    await act(async () => {})
    expect(h.createDirectory.mock.lastCall).toEqual(['/home', 'fresh'])
    expect(h.createWorkspace).not.toHaveBeenCalled()
  })
  it('keeps a failed registration retryable without starting another Session or closing silently', async () => {
    const h = harness()
    h.createWorkspace.mockRejectedValueOnce(new Error('refused'))
    render(<WorkspaceAdd {...h.props} />)
    await openDialog()
    openSelected()
    expect(await screen.findByText(copy.addWorkspaceFailed)).toBeTruthy()
    openSelected()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(h.createWorkspace).toHaveBeenCalledTimes(2)
  })
  it('retries an unavailable initial directory read without leaving a Workspace menu', async () => {
    const h = harness()
    h.open.mockRejectedValueOnce(new Error('offline'))
    render(<WorkspaceAdd {...h.props} />)
    await openDialog()
    expect(screen.getByText(copy.workspaceDirectoryReadFailed)).toBeTruthy()
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: copy.workspaceDirectoryRetry }))
    await act(async () => {})
    expect(h.open).toHaveBeenCalledTimes(2)
    expect(screen.queryByText(copy.workspaceDirectoryReadFailed)).toBeNull()
    openSelected()
    await act(async () => {})
    expect(h.createWorkspace).toHaveBeenCalledOnce()
  })
  it.each([null, '/native'])(
    'handles a confirmed native result (%s) without a menu or duplicate chooser',
    async (path) => {
      const h = harness()
      let finish!: (value: { kind: 'native'; path: string | null }) => void
      h.open.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          }),
      )
      render(<WorkspaceAdd {...h.props} />)
      await openDialog()
      fireEvent.click(screen.getByRole('button', { name: copy.addWorkspace }))
      expect(h.open).toHaveBeenCalledOnce()
      await act(async () => {
        finish({ kind: 'native', path })
      })
      expect(screen.queryByRole('dialog')).toBeNull()
      if (path === null) expect(h.createWorkspace).not.toHaveBeenCalled()
      else expect(h.createWorkspace).toHaveBeenCalledExactlyOnceWith(path)
    },
  )
  it('drops a late native selection after deactivation and reopens a fresh instance', async () => {
    const h = harness()
    let finish!: (value: { kind: 'native'; path: string }) => void
    h.open.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const view = render(<WorkspaceAdd {...h.props} />)
    await openDialog()
    const signal = h.open.mock.calls[0]![0]
    view.rerender(<WorkspaceAdd {...h.props} enabled={false} />)
    expect(signal.aborted).toBe(true)
    view.rerender(<WorkspaceAdd {...h.props} />)
    await act(async () => {
      finish({ kind: 'native', path: '/late' })
    })
    expect(h.createWorkspace).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    await openDialog()
    expect(h.open).toHaveBeenCalledTimes(2)
  })
  it('withdraws an owned directory Dialog when availability disappears without reopening it on return', async () => {
    const h = harness()
    render(<WorkspaceAdd {...h.props} />)
    await openDialog()
    act(() => h.available(false))
    expect(screen.queryByRole('button', { name: copy.addWorkspace })).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    act(() => h.available(true))
    expect(screen.queryByRole('dialog')).toBeNull()
    await openDialog()
    expect(h.open).toHaveBeenCalledTimes(2)
  })
  it('does not follow a late mkdir result or affect a replacement interaction after close', async () => {
    const h = harness()
    let finish!: (value: string) => void
    h.createDirectory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    render(<WorkspaceAdd {...h.props} />)
    await openDialog()
    fireEvent.click(screen.getByRole('button', { name: copy.workspaceDirectoryNewFolder }))
    fireEvent.change(screen.getByRole('textbox', { name: copy.workspaceDirectoryFolderName }), {
      target: { value: 'new' },
    })
    fireEvent.click(screen.getByRole('button', { name: copy.workspaceDirectoryCreateFolder }))
    fireEvent.click(screen.getAllByRole('button', { name: copy.cancel }).at(-1)!)
    await openDialog()
    await act(async () => {
      finish('/late/new')
    })
    expect(h.list).not.toHaveBeenCalled()
    expect(h.createWorkspace).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: copy.workspaceDirectoryPath })).toHaveProperty('value', '/home')
  })
})
