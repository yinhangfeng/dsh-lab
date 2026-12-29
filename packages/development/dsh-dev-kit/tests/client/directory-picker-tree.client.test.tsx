// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Translate } from '../../src/client/locale.ts'
import type { TreeSnapshotData } from '../../src/client/tree/snapshot.ts'
import type { FsEntry } from '../../src/client/tree/upstream/client/shell/api.ts'

// Only I/O adapters are mocked: View → Body → TreePanel → FileTree, the shared
// primitives, compact-chain helpers and the directory-watch hook all run for real.
const state = vi.hoisted(() => ({
  prefsStatus: 'ready',
  prefs: { prefs: { explorerExclude: ['secret/**'], pluginSettings: {} } },
  trees: vi.fn(),
  search: vi.fn(),
  rename: vi.fn(),
  mkdir: vi.fn(),
  create: vi.fn(),
  remove: vi.fn(),
  upload: vi.fn(),
  external: vi.fn(),
  pin: vi.fn(),
  createApp: vi.fn(),
  probe: vi.fn(),
  run: vi.fn(),
  registryActions: vi.fn(),
  git: vi.fn(),
}))
vi.mock('../../src/client/tree/dialog-prefs.ts', () => ({
  useDialogPrefs: () => ({
    status: state.prefsStatus,
    retry: vi.fn(),
    store: { getSnapshot: () => state.prefs, subscribe: () => () => {}, updatePluginSettings: state.pin },
  }),
}))
vi.mock('../../src/client/tree/upstream/client/explorer/open-in-app.ts', () => ({
  createOpenInApp: state.createApp,
}))
vi.mock('../../src/client/tree/upstream/client/ui/git-status.ts', () => ({
  useGitStatus: state.git,
}))
vi.mock('../../src/client/tree/upstream/client/shell/api.ts', () => ({
  api: {
    fsTrees: state.trees,
    fsSearch: state.search,
    fsRename: state.rename,
    fsMkdir: state.mkdir,
    fsCreateFile: state.create,
    fsRemove: state.remove,
    uploadFile: state.upload,
    openExternal: state.external,
  },
  SidebarApiError: class extends Error {},
}))
import { AgentTreeView, type DirectoryPicker } from '../../src/client/tree/index.ts'
import { t as treeT } from '../../src/client/tree/upstream/client/locales/index.ts'

class WatchSocket {
  static OPEN = 1
  static instances: WatchSocket[] = []
  readyState = 1
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  send = vi.fn()
  close = vi.fn(() => {
    this.onclose?.()
  })
  constructor(readonly url: string) {
    WatchSocket.instances.push(this)
  }
  stale(path: string): void {
    this.onmessage?.({ data: JSON.stringify({ dir: path }) })
  }
}
const t: Translate = (key) => key
const service = {
  getFileActions: state.registryActions,
  getTreeToolbarActions: () => [],
  getTreeDocks: () => [],
  subscribe: () => () => {},
  getFileIcons: () => [],
  folderIcon: () => null,
  fileIcon: () => null,
}
function entry(path: string, isDir = true, compact = false): FsEntry {
  return { path, name: path.split('/').at(-1)!, isDir, compact, hidden: false, isSymlink: false, broken: false }
}
const levels: Record<string, FsEntry[]> = {
  '/workspace': [
    entry('/workspace/group', true, true),
    entry('/workspace/unused'),
    entry('/workspace/file.txt', false),
  ],
  '/workspace/group': [entry('/workspace/group/a', true, true)],
  '/workspace/group/a': [entry('/workspace/group/a/b')],
  '/workspace/group/a/b': [entry('/workspace/group/a/b/leafdir'), entry('/workspace/group/a/b/code.ts', false)],
  '/workspace/unused': [],
  '/other': [entry('/other/fresh')],
}
const data: TreeSnapshotData = {
  sessionId: 'seat',
  status: 'ready',
  workspaceRoot: '/workspace',
  checkouts: [{ path: '/workspace/group/a/b', repo: 'group', branch: 'main', status: null }],
}
const select = vi.fn(),
  open = vi.fn(),
  reference = vi.fn(),
  toggle = vi.fn(),
  retry = vi.fn()
function Harness(props: {
  data?: TreeSnapshotData
  visible?: boolean
  picker?: boolean
  selectedPath?: string | undefined
}) {
  const snapshot = props.data ?? data
  const [expanded, setExpanded] = React.useState<string[]>([])
  const [selectedPath, setSelectedPath] = React.useState(props.selectedPath)
  const picker: DirectoryPicker = {
    selectedPath,
    onSelect: (path) => {
      select(path)
      setSelectedPath(path)
    },
  }
  return (
    <AgentTreeView
      ctx={{}}
      service={service}
      scope={{ sessionId: snapshot.sessionId, ...(snapshot.workspaceRoot ? { cwd: snapshot.workspaceRoot } : {}) }}
      data={snapshot}
      onRetry={retry}
      visible={props.visible !== false}
      t={t}
      expanded={expanded}
      revealed={[]}
      onToggleDir={(path) => {
        toggle(path)
        setExpanded((current) =>
          current.includes(path) ? current.filter((item) => item !== path) : [...current, path],
        )
      }}
      onOpenFile={open}
      onReferenceFile={reference}
      {...(props.picker === false ? {} : { directoryPicker: picker })}
    />
  )
}
function row(path: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[role="button"][title="${path}"]`)
  if (!found) throw new Error(`Missing directory row ${path}`)
  return found
}
function noWritesOrOpens(): void {
  for (const operation of [
    state.rename,
    state.mkdir,
    state.create,
    state.remove,
    state.upload,
    state.external,
    state.pin,
    state.run,
    state.probe,
    state.createApp,
    state.registryActions,
    open,
    reference,
  ])
    expect(operation).not.toHaveBeenCalled()
}
beforeEach(() => {
  state.prefsStatus = 'ready'
  WatchSocket.instances = []
  vi.stubGlobal('WebSocket', WatchSocket)
  state.trees.mockImplementation(async (_scope: unknown, paths: string[]) => ({
    levels: paths.map((path) => ({ path, entries: levels[path] ?? [], truncated: false })),
  }))
  state.search.mockResolvedValue({
    matches: ['group/a/b/leafdir', 'unused', 'file.txt', 'group/a/b/code.ts'],
    dirs: ['group/a/b/leafdir', 'unused'],
    truncated: false,
  })
  state.createApp.mockImplementation(() => ({ probe: state.probe, available: () => false }))
  state.probe.mockResolvedValue(false)
  state.registryActions.mockReturnValue([
    { id: 'owned', label: 'Owned terminal', dirs: true, row: true, run: state.run },
  ])
  state.git.mockImplementation(() => ({ dirHasChanges: () => false, statusOf: () => undefined }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})
it('reads RPX once while the real directory picker is visible and marks matching directories', async () => {
  const fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      schemaVersion: 1,
      state: 'ready',
      panelUrl: null,
      directories: [
        { path: '/workspace/group', configPath: '/workspace/group/rpx.config.ts', hasConfig: true, services: [] },
      ],
    }),
  })
  vi.stubGlobal('fetch', fetch)
  render(<Harness />)
  await screen.findByText('b')
  await waitFor(() =>
    expect(document.querySelector('[data-dev-kit="agent-tree-rpx"]')?.getAttribute('data-rpx-directory')).toBe(
      '/workspace/group',
    ),
  )
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(new URL(String(fetch.mock.calls[0]![0])).pathname).toBe('/dev-kit/api/rpx')
  // In picker mode the badge selects its directory; there is no tab to open.
  fireEvent.click(document.querySelector('[data-dev-kit="agent-tree-rpx"]') as HTMLElement)
  expect(select).toHaveBeenLastCalledWith('/workspace/group')
})

it('disables picker compaction so every directory layer is selectable, keeps click/Enter/Space toggling and highlights root/controlled selection', async () => {
  render(<Harness selectedPath="/workspace/group/a" />)
  await screen.findByText('b')
  expect(row('/workspace/group/a').getAttribute('aria-pressed')).toBe('true')
  expect(row('/workspace/group/a/b').getAttribute('aria-pressed')).toBe('false')
  expect(screen.queryByText('group/a/b')).toBeNull()
  fireEvent.click(row('/workspace/group/a/b'))
  expect(select).toHaveBeenLastCalledWith('/workspace/group/a/b')
  expect(toggle.mock.calls.map((call) => call[0])).toEqual([
    '/workspace/group',
    '/workspace/group/a',
    '/workspace/group/a/b',
  ])
  await screen.findByText('leafdir')
  fireEvent.keyDown(row('/workspace/group/a/b'), { key: 'Enter' })
  expect(screen.queryByText('leafdir')).toBeNull()
  fireEvent.keyDown(row('/workspace/group/a/b'), { key: ' ' })
  expect(await screen.findByText('leafdir')).not.toBeNull()
  expect(select).toHaveBeenCalledTimes(3)
  fireEvent.click(row('/workspace'))
  expect(select).toHaveBeenLastCalledWith('/workspace')
  expect(row('/workspace').getAttribute('aria-pressed')).toBe('true')
  expect(row('/workspace/group/a/b').getAttribute('aria-pressed')).toBe('false')
  fireEvent.keyDown(row('/workspace'), { key: 'Enter' })
  fireEvent.keyDown(row('/workspace'), { key: ' ' })
  expect(select).toHaveBeenCalledTimes(6)
  expect(toggle).toHaveBeenCalledTimes(5) // two auto-expanded ancestors, three toggles of b; root stays open
  fireEvent.click(row('/workspace/group/a'))
  expect(select).toHaveBeenLastCalledWith('/workspace/group/a')
  expect(screen.queryByText('b')).toBeNull()
  fireEvent.click(row('/workspace/group'))
  expect(select).toHaveBeenLastCalledWith('/workspace/group')
  expect(screen.queryByText('a')).toBeNull()
  fireEvent.click(row('/workspace'))
  expect(select.mock.calls.map((call) => call[0])).toEqual([
    '/workspace/group/a/b',
    '/workspace/group/a/b',
    '/workspace/group/a/b',
    '/workspace',
    '/workspace',
    '/workspace',
    '/workspace/group/a',
    '/workspace/group',
    '/workspace',
  ])
  expect(screen.queryByText('code.ts')).toBeNull()
  noWritesOrOpens()
})
it('starts recent-only on each mount and intersects directory-only with the recent switch, while empty recent data keeps the workspace browsable', async () => {
  const view = render(<Harness />)
  await screen.findByText('b')
  expect(screen.queryByText('unused')).toBeNull()
  expect(screen.queryByText('file.txt')).toBeNull()
  expect(screen.getByRole('button', { name: /^agentTreeFilterLabel:/ }).textContent).toBe('agentTreeFilterRecent')
  fireEvent.click(screen.getByRole('button', { name: /^agentTreeFilterLabel:/ }))
  expect(await screen.findByText('unused')).not.toBeNull()
  expect(screen.getByRole('button', { name: /^agentTreeFilterLabel:/ }).textContent).toBe('agentTreeFilterAll')
  expect(screen.getByRole('button', { name: /^agentTreeFilterLabel:/ }).getAttribute('aria-pressed')).toBe('false')
  expect(screen.queryByText('file.txt')).toBeNull()
  view.unmount()
  render(<Harness />)
  await screen.findByText('b')
  expect(screen.queryByText('unused')).toBeNull()
  cleanup()
  state.trees.mockClear()
  render(<Harness data={{ ...data, checkouts: [] }} />)
  expect(await screen.findByText('unused')).not.toBeNull()
  expect(state.trees.mock.calls.every((call) => call[1].length === 1 && call[1][0] === '/workspace')).toBe(true)
  expect(screen.queryByText('a')).toBeNull() // picker never preloads/folds a collapsed singleton chain
  expect(screen.getByRole('button', { name: /^agentTreeFilterLabel:/ }).hasAttribute('disabled')).toBe(true)
  expect(screen.getByRole('button', { name: /^agentTreeFilterLabel:/ }).textContent).toBe('agentTreeFilterAll')
  expect(screen.getByText('agentTreeFilterEmpty')).toBeDefined()
  expect(screen.queryByText('file.txt')).toBeNull()
  fireEvent.click(row('/workspace/unused'))
  expect(select).toHaveBeenLastCalledWith('/workspace/unused')
  noWritesOrOpens()
})
it('selects directory search hits, never renders/opens file hits, and applies the live recent toggle to search results', async () => {
  render(<Harness />)
  await screen.findByText('b')
  const input = screen.getByRole('searchbox')
  fireEvent.change(input, { target: { value: 'leaf' } })
  const hit = await screen.findByRole('button', { name: 'group/a/b/leafdir' })
  expect(screen.queryByRole('button', { name: 'unused' })).toBeNull()
  expect(screen.queryByText('file.txt')).toBeNull()
  expect(screen.queryByText('group/a/b/code.ts')).toBeNull()
  expect(state.search).toHaveBeenCalledWith(
    { sessionId: 'seat', cwd: '/workspace' },
    'leaf',
    ['secret/**'],
    expect.any(AbortSignal),
  )
  fireEvent.click(hit)
  expect(select).toHaveBeenLastCalledWith('/workspace/group/a/b/leafdir')
  expect(toggle).toHaveBeenCalledWith('/workspace/group/a/b/leafdir')
  expect((input as HTMLInputElement).value).toBe('')
  expect(await screen.findByText('leafdir')).not.toBeNull()
  fireEvent.change(input, { target: { value: 'leaf' } })
  expect((await screen.findByRole('button', { name: 'group/a/b/leafdir' })).getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: /^agentTreeFilterLabel:/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'unused' }))
  expect(select).toHaveBeenLastCalledWith('/workspace/unused')
  noWritesOrOpens()
})
it('has no file-manager controls, reference, launch/menu actions or write/drop/clipboard side effects but retains search/refresh/sort', async () => {
  const clipboard = vi.fn()
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: clipboard } })
  render(<Harness />)
  await screen.findByText('b')
  expect(screen.getByRole('searchbox')).not.toBeNull()
  // Shared better-sidebar locale is intentionally used by its toolbar.
  const buttons = screen.getAllByRole('button')
  expect(buttons.length).toBe(7) // recent/refresh/sort plus root/group/a/b: every layer has its own row
  expect(document.querySelector('input[type="file"]')).toBeNull()
  expect(document.querySelector('[data-dev-kit-reference]')).toBeNull()
  expect(document.querySelector('[data-dev-kit="agent-tree-view"] style')).toBeNull()
  expect(screen.queryByRole('toolbar')).toBeNull()
  fireEvent.contextMenu(row('/workspace/group/a/b'))
  fireEvent.contextMenu(row('/workspace'))
  expect(screen.queryByRole('menu')).toBeNull()
  for (const key of ['F2', 'Delete', 'Backspace', 'c', 'v', 'x'])
    fireEvent.keyDown(row('/workspace/group/a/b'), { key, ctrlKey: true })
  const transfer = { types: ['Files'], files: [new File(['test'], 'new.txt')], dropEffect: '', getData: () => '' }
  fireEvent.dragEnter(row('/workspace'), { dataTransfer: transfer })
  fireEvent.dragOver(row('/workspace/group/a/b'), { dataTransfer: transfer })
  fireEvent.drop(row('/workspace/group/a/b'), { dataTransfer: transfer })
  fireEvent.drop(row('/workspace').parentElement!, { dataTransfer: transfer })
  expect(transfer.dropEffect).toBe('none')
  expect(clipboard).not.toHaveBeenCalled()
  noWritesOrOpens()
  expect(state.git.mock.calls.every((call) => call[1].visible === false)).toBe(true)
  // Refresh is still the existing icon button and re-lists; sort uses the shared Menu.
  const before = state.trees.mock.calls.length
  fireEvent.click(screen.getByRole('button', { name: treeT('refresh') }))
  await waitFor(() => expect(state.trees.mock.calls.length).toBeGreaterThan(before))
  fireEvent.click(screen.getByRole('button', { name: treeT('sort') }))
  fireEvent.click(await screen.findByRole('menuitem', { name: treeT('sortByType') }))
  expect(screen.queryByRole('menu')).toBeNull()
  noWritesOrOpens()
})
it('fences filesystem reads/watches by visibility and unmount, including a late batch that must not self-heal after disposal', async () => {
  const view = render(<Harness visible={false} />)
  expect(state.trees).not.toHaveBeenCalled()
  expect(WatchSocket.instances).toHaveLength(0)
  view.rerender(<Harness visible />)
  await screen.findByText('b')
  expect(WatchSocket.instances).toHaveLength(1)
  const first = WatchSocket.instances[0]!
  const before = state.trees.mock.calls.length
  view.rerender(<Harness visible={false} />)
  expect(first.close).toHaveBeenCalledOnce()
  act(() => first.stale('/workspace'))
  expect(state.trees).toHaveBeenCalledTimes(before)
  view.unmount()
  let answer!: (value: unknown) => void
  state.trees.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve
      }),
  )
  const late = render(<Harness />)
  const requests = state.trees.mock.calls.length
  const lastSocket = WatchSocket.instances.at(-1)!
  late.unmount()
  expect(lastSocket.close).toHaveBeenCalledOnce()
  await act(async () => {
    answer({ levels: [{ path: '/workspace', entries: levels['/workspace'], truncated: false }] })
    lastSocket.stale('/workspace')
  })
  expect(state.trees).toHaveBeenCalledTimes(requests)
  noWritesOrOpens()
})
it('aborts late search on hide/scope swap/unmount and never paints another Session snapshot', async () => {
  let answer!: (value: unknown) => void
  state.search.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve
      }),
  )
  const view = render(<Harness />)
  await screen.findByText('b')
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'late' } })
  await waitFor(() => expect(state.search).toHaveBeenCalledOnce())
  const signal = state.search.mock.calls[0]![3] as AbortSignal
  view.rerender(<Harness visible={false} />)
  expect(signal.aborted).toBe(true)
  const next: TreeSnapshotData = { ...data, sessionId: 'other', workspaceRoot: '/other', checkouts: [] }
  view.rerender(<Harness data={next} />)
  expect(await screen.findByText('fresh')).not.toBeNull()
  await act(async () => answer({ matches: ['old-folder'], dirs: ['old-folder'], truncated: false }))
  expect(screen.queryByText('old-folder')).toBeNull()
  expect(screen.queryByText('group/a/b')).toBeNull()
  // Passing a previous Session's snapshot is fail-closed, including its tree body.
  view.rerender(
    <AgentTreeView
      ctx={{}}
      service={service}
      scope={{ sessionId: 'wrong', cwd: '/other' }}
      data={data}
      visible
      t={t}
      onRetry={retry}
      expanded={[]}
      revealed={[]}
      onToggleDir={toggle}
      onOpenFile={open}
      directoryPicker={{ onSelect: select }}
    />,
  )
  expect(screen.getByRole('status').textContent).toBe('agentTreeLoading')
  expect(screen.queryByText('fresh')).toBeNull()
  view.unmount()
  noWritesOrOpens()
})
it('hides a pending inline file-manager edit when an existing view switches into picker mode without committing it', async () => {
  const view = render(<Harness picker={false} />)
  await screen.findByText('group/a/b')
  fireEvent.contextMenu(row('/workspace/group/a/b'))
  fireEvent.click(await screen.findByRole('menuitem', { name: treeT('rename') }))
  const edit = screen.getAllByRole('textbox').at(-1)!
  fireEvent.change(edit, { target: { value: 'should-not-write' } })
  view.rerender(<Harness picker />)
  expect(screen.queryAllByRole('textbox')).toHaveLength(0) // pending inline edit is hidden
  expect(screen.getAllByRole('searchbox')).toHaveLength(1) // only the retained search box
  fireEvent.blur(edit)
  expect(await screen.findByText('b')).not.toBeNull()
  expect(document.querySelector('input[type="file"]')).toBeNull()
  for (const operation of [
    state.rename,
    state.mkdir,
    state.create,
    state.remove,
    state.upload,
    state.external,
    state.pin,
  ])
    expect(operation).not.toHaveBeenCalled()
})
it('retains real TreePanel/FileTree DOM, compact-chain target and one newest marker through transient failed refreshes', async () => {
  const initial: TreeSnapshotData = { ...data, recentPath: '/workspace/group/a/b' }
  const view = render(<Harness picker={false} data={initial} />)
  await screen.findByText('group/a/b')
  const initialRow = row('/workspace/group/a/b')
  const calls = state.trees.mock.calls.length
  const marker = () => document.querySelector('[data-dev-kit="agent-tree-recent"]')
  expect(marker()!.getAttribute('data-directory-path')).toBe(initial.recentPath)
  view.rerender(<Harness picker={false} data={{ ...initial, status: 'failed' }} />)
  expect(screen.getByRole('alert').textContent).toContain('unavailable')
  expect(row('/workspace/group/a/b')).toBe(initialRow)
  expect(document.querySelectorAll('[data-dev-kit="agent-tree-recent"]')).toHaveLength(1)
  expect(marker()!.getAttribute('data-directory-path')).toBe(initial.recentPath)
  expect(screen.queryByText('unused')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'retry' }))
  expect(retry).toHaveBeenCalledOnce()
  view.rerender(<Harness picker={false} data={{ ...initial, status: 'unavailable' }} />)
  expect(row('/workspace/group/a/b')).toBe(initialRow)
  view.rerender(<Harness picker={false} data={initial} />)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(row('/workspace/group/a/b')).toBe(initialRow)
  expect(state.trees).toHaveBeenCalledTimes(calls)
  for (const operation of [
    state.rename,
    state.mkdir,
    state.create,
    state.remove,
    state.upload,
    state.external,
    state.pin,
    state.run,
    open,
    reference,
  ])
    expect(operation).not.toHaveBeenCalled()
})
it('preserves the ordinary explorer compact rows, file opens, references, menus and registered actions without the optional picker', async () => {
  render(<Harness picker={false} />)
  await screen.findByText('group/a/b')
  fireEvent.click(screen.getByRole('button', { name: 'agentTreeFilterLabel' }))
  fireEvent.click(await screen.findByText('file.txt'))
  expect(open).toHaveBeenCalledWith('/workspace/file.txt')
  fireEvent.click(row('/workspace/group/a/b').querySelector('button')!)
  expect(reference).toHaveBeenCalledWith('/workspace/group/a/b', true)
  fireEvent.contextMenu(row('/workspace/group/a/b'))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Owned terminal' }))
  expect(state.run).toHaveBeenCalledWith(expect.objectContaining({ path: '/workspace/group/a/b', isDir: true }))
  expect(document.querySelectorAll('input[type="file"]').length).toBe(3)
  expect(state.createApp).toHaveBeenCalled()
  expect(state.git.mock.calls.some((call) => call[1].visible === true)).toBe(true)
  expect(select).not.toHaveBeenCalled()
})
