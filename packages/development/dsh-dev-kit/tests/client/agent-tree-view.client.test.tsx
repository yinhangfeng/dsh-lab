// @vitest-environment jsdom
import * as React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { AgentTreeDataProps } from '../../src/client/agent-tree-data.tsx'
const state = vi.hoisted(() => ({ status: 'ready', retry: vi.fn(), body: {} as Record<string, any> }))
vi.mock('../../src/client/tree/dialog-prefs.ts', () => ({
  useDialogPrefs: () => ({ status: state.status, retry: state.retry, store: {} }),
}))
vi.mock('../../src/client/tree/agent-tree.tsx', () => ({
  AgentTreeBody: (props: Record<string, any>) => {
    state.body = props
    return (
      <div data-testid="body">
        {props.bodyNotice}
        <button onClick={() => props.onFilterChange?.(!props.filterOverride)}>filter</button>
      </div>
    )
  },
}))
vi.mock('../../src/client/tree/upstream/client/locales.ts', () => ({ attachLocale: vi.fn() }))
import { AgentTreeView, createLauncher } from '../../src/client/tree/index.ts'
const props = {
  ctx: {},
  scope: { sessionId: 'one', cwd: '/workspace' },
  visible: true,
  t: (key: any) => key,
  expanded: [],
  revealed: [],
  onToggleDir: vi.fn(),
  onOpenFile: vi.fn(),
  onRetry: vi.fn(),
  data: {
    sessionId: 'one',
    status: 'ready' as const,
    workspaceRoot: '/workspace',
    checkouts: [],
    recentPath: '/workspace/b',
  },
}
beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, json: async () => ({ schemaVersion: 1, state: 'ready', directories: [] }) }),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  state.status = 'ready'
  state.retry.mockClear()
})
it('renders exactly one workspace-root body, defaults filtered on each Modal mount and never builds a MRU forest', () => {
  const view = render(<AgentTreeView {...props} />)
  expect(screen.getAllByTestId('body')).toHaveLength(1)
  expect(document.querySelector('details')).toBeNull()
  expect(state.body.scope.cwd).toBe('/workspace')
  expect(state.body.directoryData).toBe(props.data)
  expect(state.body.filterOverride).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'filter' }))
  expect(state.body.filterOverride).toBe(false)
  view.unmount()
  render(<AgentTreeView {...props} />)
  expect(state.body.filterOverride).toBe(true)
})
it('keeps the body/toolbar mounted behind explicit settings loading/failure notices with retry', () => {
  state.status = 'error'
  const view = render(<AgentTreeView {...props} />)
  expect(screen.getAllByTestId('body')).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: 'retry' }))
  expect(state.retry).toHaveBeenCalledOnce()
  state.status = 'loading'
  view.rerender(<AgentTreeView {...props} />)
  expect(screen.getByRole('status').textContent).toBe('agentTreeLoading')
})
it('registers the original tab body with its real prefs, expansion, visibility and public reference callback', async () => {
  const ctx = new Context(),
    release = vi.fn()
  const registered = new Map<
    string,
    { id: string; order?: number; single?: boolean; component: (props: unknown) => unknown; title: () => string }
  >()
  ctx.provide('betterSidebar')
  ctx.set('betterSidebar', {
    registerTab: (value: { id: string }) => {
      registered.set(value.id, value as never)
      return release
    },
  })
  const rpxOptions = { enabled: false, stateDirectory: '/preview/rpx' }
  const renderData = vi.fn((value: AgentTreeDataProps) => value.render(props.data, props.onRetry, rpxOptions))
  const launcher = createLauncher(ctx, { renderData })
  const descriptor = registered.get('dev-kit:agent-tree')!
  const rpxTab = registered.get('dev-kit:rpx')!
  // The RPX tab is its own single-instance pane next to the tree.
  expect(rpxTab.single).toBe(true)
  expect(rpxTab.order).toBe(31)
  expect(rpxTab.title()).toBe('agentTreeRpxTabTitle')
  const reference = vi.fn(),
    store = {},
    expanded = ['/workspace/b']
  const element = descriptor.component({
    scope: props.scope,
    ctx,
    store,
    tab: { visible: false },
    expanded,
    onReferenceFile: reference,
  }) as React.ReactElement
  render(element)
  expect(renderData).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'one', visible: false }))
  // The host reports its bottom panel, so a right-sidebar tab arrives parked while it
  // is on screen; the mounted body still reads and draws the tree.
  expect(state.body.visible).toBe(true)
  expect(state.body.tab).toBeUndefined()
  expect(state.body.sidebarStore).toBe(store)
  expect(state.body.onReferenceFile).toBe(reference)
  expect(state.body.expanded).toBe(expanded)
  expect(state.body.directoryData).toBe(props.data)
  expect(state.body.rpxOptions).toEqual(rpxOptions)
  expect(descriptor.title()).toBe('agentTreeTitle')
  launcher.dispose()
  expect(release).toHaveBeenCalledTimes(2)
  await ctx.fiber.dispose()
})
it('fails closed without the public tab registry', async () => {
  const ctx = new Context()
  expect(() => createLauncher(ctx)).toThrow('agent-tree-sidebar-unavailable')
  await ctx.fiber.dispose()
})

it('passes a shared RPX summary to the single tree body rather than rebuilding the old forest', async () => {
  const directory = {
    path: '/workspace/b',
    hasConfig: true,
    configPath: '/workspace/b/rpx.config.ts',
    checkoutRoot: null,
    services: [{ uid: 'a'.repeat(32), id: 'web', to: null, url: 'https://preview.localhost' }],
  }
  const fetch = vi
    .fn()
    .mockResolvedValue({ ok: true, json: async () => ({ schemaVersion: 1, state: 'ready', directories: [directory] }) })
  vi.stubGlobal('fetch', fetch)
  render(<AgentTreeView {...props} />)
  await waitFor(() => expect(state.body.rpxView.byPath.get('/workspace/b')).toEqual(directory))
  expect(screen.getAllByTestId('body')).toHaveLength(1)
  expect(document.querySelector('details')).toBeNull()
  expect(fetch).toHaveBeenCalledOnce()
})

it('skips RPX discovery in picker mode but still reads when switched to a regular view', async () => {
  const fetch = vi.mocked(globalThis.fetch)
  const view = render(<AgentTreeView {...props} directoryPicker={{ onSelect: vi.fn() }} />)
  expect(fetch).not.toHaveBeenCalled()
  view.rerender(<AgentTreeView {...props} />)
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  expect(new URL(String(fetch.mock.calls[0]![0])).pathname).toBe('/dev-kit/api/rpx')
})

it('starts no RPX discovery in a hidden or settings-unavailable view', () => {
  const fetch = vi.mocked(globalThis.fetch)
  const view = render(<AgentTreeView {...props} visible={false} />)
  expect(fetch).not.toHaveBeenCalled()
  state.status = 'loading'
  view.rerender(<AgentTreeView {...props} />)
  expect(fetch).not.toHaveBeenCalled()
})
