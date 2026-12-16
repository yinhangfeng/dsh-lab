// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DirectorySwitcher } from '../../src/client/directory-switcher.tsx'
import type { AgentTreeView } from '../../src/client/tree/index.ts'
import type { ClientSnapshot } from '../../src/client/directory-types.ts'
import { snapshot as fixture } from './snapshot-fixture.ts'

beforeEach(() =>
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  ),
)
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
const labels = {
  title: 'Switch directory',
  close: 'Close',
  selected: 'Selected directory',
  choose: 'Choose a directory in the tree.',
  cancel: 'Cancel',
  confirm: 'Switch directory',
  unavailable: 'The directory tree is unavailable.',
}
function snapshot(sessionId = 'seat'): ClientSnapshot {
  const value = fixture('one') as unknown as ClientSnapshot
  value.sessionId = sessionId
  value.agents[0]!.sessionId = sessionId
  return value
}
/** A fresh Response per call: a body can be read once, and the picker re-reads on every open. */
function serveDirectories() {
  const fetch = vi.fn((input: RequestInfo | URL) => {
    const sessionId = new URL(String(input)).searchParams.get('sessionId') ?? 'seat'
    return Promise.resolve(new Response(JSON.stringify(snapshot(sessionId))))
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}
function setup({
  value = '/workspace/a',
  accept,
  onSwitch,
  disabled = false,
  tree = true,
  actions,
  rpxOptions,
  viewOptions,
}: {
  value?: string | null
  accept?: (path: string) => string | null
  onSwitch?: (path: string) => string | null
  disabled?: boolean
  tree?: boolean
  actions?: React.ReactNode
  rpxOptions?: { enabled?: boolean; stateDirectory?: string }
  viewOptions?: { workspaceOnly?: boolean; gitStatus?: boolean; agentMarkers?: boolean }
} = {}) {
  const switched = vi.fn()
  const switchTo = onSwitch ?? ((path: string) => (switched(path), null))
  let treeProps: React.ComponentProps<typeof AgentTreeView> | undefined
  function Tree(props: React.ComponentProps<typeof AgentTreeView>) {
    treeProps = props
    return (
      <div>
        {props.data.status === 'ready' ? (
          <>
            <button onClick={() => props.directoryPicker?.onSelect('/workspace/b')}>Select b</button>
            <button onClick={() => props.directoryPicker?.onSelect('/workspace/a')}>Select a</button>
            <button onClick={() => props.directoryPicker?.onSelect('/workspace/unsafe')}>Select unsafe</button>
          </>
        ) : (
          <div role="status">
            Tree {props.data.status}
            <button onClick={props.onRetry}>Retry tree</button>
          </div>
        )}
        <span data-testid="picked-path">{props.directoryPicker?.selectedPath}</span>
      </div>
    )
  }
  function Fixture(props: { sessionId?: string; disabled?: boolean; value?: string | null }) {
    return (
      <DirectorySwitcher
        sessionId={props.sessionId ?? 'seat'}
        value={props.value === undefined ? value : props.value}
        labels={labels}
        TreeView={tree ? Tree : undefined}
        treeContext={{}}
        treeTranslate={(key) => key}
        actions={actions}
        disabled={props.disabled ?? disabled}
        accept={accept}
        rpxOptions={rpxOptions}
        viewOptions={viewOptions}
        onSwitch={switchTo}
      />
    )
  }
  return { switched, Fixture, getTreeProps: () => treeProps! }
}
const trigger = () => screen.getByRole('button', { name: /^Switch directory/ })
function openPicker() {
  fireEvent.click(trigger())
}

describe('shared directory switcher', () => {
  it('shows the whole path in one trigger row and reads no directory snapshot before opening', async () => {
    const fetch = serveDirectories()
    const f = setup()
    render(<f.Fixture />)
    expect(trigger().textContent).toBe('/workspace/a')
    expect(fetch).not.toHaveBeenCalled()
    openPicker()
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    expect(new URL(String(fetch.mock.calls[0]![0])).searchParams.get('sessionId')).toBe('seat')
  })

  it('opens the workspace tree and switches only after confirmation', async () => {
    serveDirectories()
    const f = setup()
    render(<f.Fixture />)
    openPicker()
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Switch directory' })).toBeDefined())
    expect(screen.queryByRole('menu')).toBeNull()
    expect(f.getTreeProps().scope).toEqual({ sessionId: 'seat', cwd: '/workspace' })
    expect(f.getTreeProps().visible).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Select b' }))
    expect(f.switched).not.toHaveBeenCalled()
    expect(screen.getByTestId('picked-path').textContent).toBe('/workspace/b')
    fireEvent.click(screen.getByRole('button', { name: 'Switch directory' }))
    expect(f.switched).toHaveBeenCalledExactlyOnceWith('/workspace/b')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger())
  })

  it('rejects a candidate the caller does not accept, keeping confirm disabled', async () => {
    serveDirectories()
    const f = setup({ accept: (path) => (path === '/workspace/unsafe' ? 'Not a usable directory.' : null) })
    render(<f.Fixture />)
    openPicker()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Select unsafe' })).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: 'Select unsafe' }))
    expect(screen.getByRole('alert').textContent).toBe('Not a usable directory.')
    expect(screen.getByTestId('picked-path').textContent).toBe('')
    expect((screen.getByRole('button', { name: 'Switch directory' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('keeps a refused switch open with the failure text', async () => {
    serveDirectories()
    const f = setup({ onSwitch: () => 'That page cannot be opened.' })
    render(<f.Fixture />)
    openPicker()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Select b' })).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: 'Select b' }))
    fireEvent.click(screen.getByRole('button', { name: 'Switch directory' }))
    expect(screen.getByRole('alert').textContent).toBe('That page cannot be opened.')
    expect(screen.getByRole('dialog')).toBeDefined()
  })

  it('treats the directory already shown as the same selection', async () => {
    serveDirectories()
    const f = setup()
    render(<f.Fixture />)
    openPicker()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Select a' })).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: 'Select a' }))
    fireEvent.click(screen.getByRole('button', { name: 'Switch directory' }))
    expect(f.switched).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('cancels by button or Escape without switching', async () => {
    serveDirectories()
    const f = setup()
    render(<f.Fixture />)
    openPicker()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Select b' })).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: 'Select b' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(f.switched).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(trigger())
    openPicker()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Select b' })).toBeDefined())
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(f.switched).not.toHaveBeenCalled()
  })

  it('disables the trigger and closes an open dialog when the page is parked', async () => {
    serveDirectories()
    const f = setup()
    const view = render(<f.Fixture />)
    openPicker()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Select b' })).toBeDefined())
    view.rerender(<f.Fixture disabled />)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect((trigger() as HTMLButtonElement).disabled).toBe(true)
    expect(f.switched).not.toHaveBeenCalled()
  })

  it('closes and fences a dialog when the Session changes', async () => {
    serveDirectories()
    const f = setup()
    const view = render(<f.Fixture />)
    openPicker()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Select b' })).toBeDefined())
    const stale = f.getTreeProps()
    view.rerender(<f.Fixture sessionId="other" />)
    expect(screen.queryByRole('dialog')).toBeNull()
    act(() => {
      stale.directoryPicker?.onSelect('/workspace/b')
      stale.onToggleDir('/workspace/b')
    })
    expect(f.switched).not.toHaveBeenCalled()
  })

  it('reports an unavailable explorer instead of confirming', async () => {
    serveDirectories()
    const f = setup({ tree: false })
    render(<f.Fixture />)
    openPicker()
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The directory tree is unavailable.'))
    expect((screen.getByRole('button', { name: 'Switch directory' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('keeps the caller actions in the trigger row', () => {
    const f = setup({ actions: <button>Console</button> })
    render(<f.Fixture />)
    const row = document.querySelector('[data-dev-kit="directory-switcher"]') as HTMLElement
    expect(row.querySelector('button')?.textContent).toBe('/workspace/a')
    expect(row.querySelector('[role="toolbar"]')?.textContent).toContain('Console')
  })
})

it('passes RPX options to the tree so the picker can mark RPX directories', async () => {
  serveDirectories()
  const f = setup({ rpxOptions: { enabled: true, stateDirectory: '/state' } })
  render(<f.Fixture />)
  openPicker()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Select b' })).toBeDefined())
  expect(f.getTreeProps().rpxOptions).toEqual({ enabled: true, stateDirectory: '/state' })
})

it('passes the DevKit display settings into the picker snapshot', async () => {
  const fetch = vi.fn((input: RequestInfo | URL) => {
    const sessionId = new URL(String(input)).searchParams.get('sessionId') ?? 'seat'
    const value = snapshot(sessionId)
    value.agents[0]!.directories.push({
      id: 'outside',
      repo: 'outside',
      branch: 'main',
      kind: 'primary',
      path: '/elsewhere/outside',
      presence: 'present',
      lastTime: 100,
    })
    return Promise.resolve(new Response(JSON.stringify(value)))
  })
  vi.stubGlobal('fetch', fetch)
  const hidden = setup({ viewOptions: { workspaceOnly: true } })
  const shown = setup({ viewOptions: { workspaceOnly: false } })
  const first = render(<hidden.Fixture />)
  openPicker()
  await waitFor(() => expect(hidden.getTreeProps().data.status).toBe('ready'))
  expect(hidden.getTreeProps().data.checkouts.map((row) => row.path)).not.toContain('/elsewhere/outside')
  first.unmount()
  cleanup()
  render(<shown.Fixture />)
  openPicker()
  await waitFor(() => expect(shown.getTreeProps().data.status).toBe('ready'))
  expect(shown.getTreeProps().data.checkouts.map((row) => row.path)).toContain('/elsewhere/outside')
})
