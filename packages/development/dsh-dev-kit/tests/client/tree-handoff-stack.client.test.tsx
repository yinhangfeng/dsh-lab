// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ run: vi.fn(), prefs: { prefs: { explorerExclude: [], pluginSettings: {} } } }))
vi.mock('../../src/client/tree/dialog-prefs.ts', () => ({
  useDialogPrefs: () => ({ status: 'ready', store: { getSnapshot: () => state.prefs, subscribe: () => () => {} } }),
}))
vi.mock('../../src/client/tree/upstream/client/explorer/open-in-app.ts', () => ({
  createOpenInApp: () => ({ probe: async () => false, available: () => false }),
}))
vi.mock('../../src/client/tree/upstream/client/explorer/use-dir-watch.ts', () => ({ useDirectoryWatch: () => {} }))
vi.mock('../../src/client/tree/upstream/client/ui/git-status.ts', () => ({
  useGitStatus: () => ({ dirHasChanges: () => false, statusOf: () => undefined }),
}))
vi.mock('../../src/client/tree/upstream/client/shell/api.ts', () => ({
  api: {
    fsTrees: async (_scope: unknown, paths: string[]) => ({
      levels: paths.map((path) => ({
        path,
        entries:
          path === '/workspace'
            ? [
                { path: '/workspace/folder', name: 'folder', isDir: true },
                { path: '/workspace/file.txt', name: 'file.txt', isDir: false },
              ]
            : [],
      })),
    }),
    fsSearch: async () => ({ matches: ['file.txt', 'folder'], dirs: ['folder'], truncated: false }),
  },
  SidebarApiError: class extends Error {},
}))
import { AgentTreeView } from '../../src/client/tree/index.ts'
const navigation = { signal: new AbortController().signal, current: () => true, prepare: () => true, accepted: vi.fn() }
const service = {
  getFileActions: () => [{ id: 'owned', label: 'Owned terminal', dirs: true, run: state.run }],
  getTreeToolbarActions: () => [],
  getTreeDocks: () => [],
  subscribe: () => () => {},
  getFileIcons: () => [],
  folderIcon: () => null,
  fileIcon: () => null,
}
const props = {
  ctx: {},
  scope: { sessionId: 'seat', cwd: '/workspace' },
  data: {
    sessionId: 'seat',
    workspaceRoot: '/workspace',
    status: 'ready' as const,
    checkouts: [{ path: '/workspace', repo: 'root', branch: 'main', status: null }],
  },
  t: (key: any) => key,
  service,
  onRetry: vi.fn(),
  visible: true,
  expanded: [],
  revealed: [],
  onToggleDir: vi.fn(),
  onOpenFile: vi.fn(),
  onReferenceFile: vi.fn(),
  navigation,
}
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})
it('forwards the same instance navigation through real View/Body/TreePanel/FileTree into run, and leaves a void result unaccepted', async () => {
  render(<AgentTreeView {...props} />)
  const folder = await screen.findByText('folder')
  fireEvent.contextMenu(folder, { clientX: 100, clientY: 100 })
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Owned terminal' }))
  expect(state.run).toHaveBeenCalledWith(
    expect.objectContaining({
      path: '/workspace/folder',
      sessionId: 'seat',
      isDir: true,
      navigation,
      fail: expect.any(Function),
    }),
  )
  await act(async () => {})
  expect(navigation.accepted).not.toHaveBeenCalled()
})
it('forwards file/reference callbacks and keeps directory clicks and directory-search hits out of file acceptance', async () => {
  render(<AgentTreeView {...props} />)
  fireEvent.click(await screen.findByText('file.txt'))
  expect(props.onOpenFile).toHaveBeenCalledWith('/workspace/file.txt')
  fireEvent.click(screen.getByText('folder'))
  expect(props.onToggleDir).toHaveBeenCalledWith('/workspace/folder')
  expect(props.onOpenFile).toHaveBeenCalledOnce()
  const input = screen.getByRole('searchbox')
  fireEvent.change(input, { target: { value: 'f' } })
  await waitFor(() => expect(screen.getAllByText('file.txt').length).toBeGreaterThan(1))
  const results = document.querySelectorAll('[class*="editorSearchResult"]')
  expect(results.length).toBeGreaterThan(0)
  fireEvent.click(screen.getAllByText('folder').at(-1)!)
  expect(props.onOpenFile).toHaveBeenCalledOnce()
  fireEvent.change(input, { target: { value: 'f' } })
  await waitFor(() => expect(screen.getAllByText('file.txt').length).toBeGreaterThan(1))
  fireEvent.click(screen.getAllByText('file.txt').at(-1)!)
  expect(props.onOpenFile).toHaveBeenCalledTimes(2)
})
it('retains a current action failure visibly and suppresses the old failure after a real scope swap/unmount', async () => {
  let reject!: (error: Error) => void
  state.run.mockImplementationOnce(
    () =>
      new Promise((_yes, no) => {
        reject = no
      }),
  )
  const view = render(<AgentTreeView {...props} />)
  fireEvent.contextMenu(await screen.findByText('folder'))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Owned terminal' }))
  await act(async () => reject(new Error('visible refusal')))
  expect(screen.getByText('visible refusal')).not.toBeNull()
  state.run.mockImplementationOnce(
    () =>
      new Promise((_yes, no) => {
        reject = no
      }),
  )
  fireEvent.contextMenu(screen.getByText('folder'))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Owned terminal' }))
  view.rerender(
    <AgentTreeView
      {...props}
      scope={{ sessionId: 'other', cwd: '/workspace' }}
      data={{ ...props.data, sessionId: 'other' }}
    />,
  )
  await act(async () => reject(new Error('old scope refusal')))
  expect(screen.queryByText('old scope refusal')).toBeNull()
  view.unmount()
})
