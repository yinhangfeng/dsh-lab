// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CodeServerPanel } from '../../src/client/CodeServerPanel.tsx'
import { COPY, KIND } from '../../src/client/code-server-model.ts'
import type { AgentTreeView } from '../../src/client/tree/index.ts'
import type { TreeSnapshotData } from '../../src/client/tree/snapshot.ts'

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
const iframe = () => screen.getByTitle('code-server') as HTMLIFrameElement
function setup(initialRoot = '/workspace/project', initiallyOpen = false, autoExpand = false) {
  const abort = new AbortController(),
    switched = vi.fn(),
    retry = vi.fn()
  let treeProps: React.ComponentProps<typeof AgentTreeView> | undefined
  // A contract fake for Panel ownership only; the real tree stack has its own DOM suite.
  function Tree(props: React.ComponentProps<typeof AgentTreeView>) {
    treeProps = props
    const [recent, setRecent] = React.useState(true)
    React.useEffect(() => {
      if (autoExpand && !props.expanded.includes('/workspace/parent')) props.onToggleDir('/workspace/parent')
    }, [])
    return (
      <div>
        <button onClick={() => setRecent((value) => !value)}>Only recent: {String(recent)}</button>
        {props.data.status === 'ready' ? (
          <>
            <button
              onClick={() => {
                props.onToggleDir('/workspace/next')
                props.directoryPicker?.onSelect('/workspace/next')
              }}
            >
              Select next directory
            </button>
            <button onClick={() => props.directoryPicker?.onSelect('/workspace/project')}>
              Select project directory
            </button>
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
  function Fixture({
    visible = true,
    current = true,
    status = 'ready' as 'ready' | 'failed' | 'loading',
    fail = false,
    tree = true,
  }) {
    const [root, setRoot] = React.useState(initialRoot),
      [open, setOpen] = React.useState(initiallyOpen)
    React.useEffect(() => {
      if (!visible || !current) setOpen(false)
    }, [visible, current])
    const data: TreeSnapshotData = { sessionId: 'seat', status, workspaceRoot: '/workspace', checkouts: [] }
    return (
      <CodeServerPanel
        sessionId="seat"
        root={root}
        TreeView={tree ? Tree : undefined}
        treeContext={{}}
        treeData={data}
        treeTranslate={(key) => key}
        open={open}
        onOpenChange={setOpen}
        onRetry={retry}
        frame={{
          tab: {
            kind: KIND,
            signal: abort.signal,
            visible,
            navigation: { params: { root: '/workspace/project', mode: 'sidebar' } },
          },
          current,
          disposed: false,
          config: {},
          pageOrigin: 'https://host.test',
          selectedRoot: root,
        }}
        t={(key) => COPY.en[key]}
        onSwitch={(path) => {
          switched(path)
          if (fail) return { ok: false, reason: 'invalid-config' }
          setRoot(path)
          return { ok: true }
        }}
      />
    )
  }
  return { abort, switched, retry, Fixture, getTreeProps: () => treeProps! }
}
function openPicker() {
  fireEvent.click(screen.getByRole('button', { name: /^Switch directory:/ }))
}
function selectNext() {
  fireEvent.click(screen.getByRole('button', { name: 'Select next directory' }))
}

describe('code-server directory tree Modal', () => {
  it('opens the shared workspace-rooted tree, not a flat Menu, and switches only on confirmation', () => {
    const f = setup()
    render(<f.Fixture />)
    const original = iframe()
    openPicker()
    expect(screen.getByRole('dialog', { name: 'Switch directory' }).querySelector('p')).toBeNull()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(f.getTreeProps().scope).toEqual({ sessionId: 'seat', cwd: '/workspace' })
    expect(f.getTreeProps().visible).toBe(true)
    expect(screen.getByRole('button', { name: 'Only recent: true' })).toBeDefined()
    selectNext()
    expect(iframe()).toBe(original)
    expect(f.switched).not.toHaveBeenCalled()
    expect(screen.getByTestId('picked-path').textContent).toBe('/workspace/next')
    fireEvent.click(screen.getByRole('button', { name: 'Switch directory' }))
    expect(f.switched).toHaveBeenCalledExactlyOnceWith('/workspace/next')
    expect(iframe()).not.toBe(original)
    expect(iframe().getAttribute('src')).toBe('https://host.test:8080/?folder=%2Fworkspace%2Fnext')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^Switch directory:/ }))
  })
  it('can confirm an initially open tree Modal under StrictMode setup replay', () => {
    const f = setup('/workspace/project', true)
    render(
      <React.StrictMode>
        <f.Fixture />
      </React.StrictMode>,
    )
    expect((screen.getByRole('button', { name: 'Switch directory' }) as HTMLButtonElement).disabled).toBe(false)
    selectNext()
    fireEvent.click(screen.getByRole('button', { name: 'Switch directory' }))
    expect(f.switched).toHaveBeenCalledExactlyOnceWith('/workspace/next')
    expect(iframe().getAttribute('src')).toContain('folder=%2Fworkspace%2Fnext')
  })
  it('cancels by button or Escape without reloading and restores trigger focus', () => {
    const f = setup()
    render(<f.Fixture />)
    const original = iframe()
    openPicker()
    selectNext()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(iframe()).toBe(original)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^Switch directory:/ }))
    openPicker()
    selectNext()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(f.switched).not.toHaveBeenCalled()
    expect(iframe()).toBe(original)
  })
  it('treats an equivalent normalized directory as the same selection', () => {
    const f = setup('/workspace/project/')
    render(<f.Fixture />)
    const original = iframe()
    openPicker()
    fireEvent.click(screen.getByRole('button', { name: 'Select project directory' }))
    fireEvent.click(screen.getByRole('button', { name: 'Switch directory' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(f.switched).not.toHaveBeenCalled()
    expect(iframe()).toBe(original)
  })
  it('remounts with recent-only and no expansion on reopen, fencing old tree callbacks', () => {
    const f = setup()
    render(<f.Fixture />)
    openPicker()
    const old = f.getTreeProps()
    fireEvent.click(screen.getByRole('button', { name: 'Only recent: true' }))
    selectNext()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    openPicker()
    expect(screen.getByRole('button', { name: 'Only recent: true' })).toBeDefined()
    expect(f.getTreeProps().expanded).toEqual([])
    expect(f.getTreeProps().directoryPicker?.selectedPath).toBe('/workspace/project')
    act(() => {
      old.directoryPicker?.onSelect('/old/late')
      old.onToggleDir('/old/late')
    })
    expect(f.getTreeProps().expanded).toEqual([])
    expect(f.getTreeProps().directoryPicker?.selectedPath).toBe('/workspace/project')
    expect(f.switched).not.toHaveBeenCalled()
  })
  it('clears old expansion before the newly mounted tree reveals recent ancestors', () => {
    const f = setup('/workspace/project', false, true)
    render(<f.Fixture />)
    openPicker()
    expect(f.getTreeProps().expanded).toEqual(['/workspace/parent'])
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    openPicker()
    expect(f.getTreeProps().expanded).toEqual(['/workspace/parent'])
  })
  it('drops the tree when hidden, stale or aborted without applying a pending selection', () => {
    const f = setup()
    const view = render(<f.Fixture />)
    const original = iframe()
    openPicker()
    selectNext()
    view.rerender(<f.Fixture visible={false} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(iframe()).toBe(original)
    view.rerender(<f.Fixture />)
    expect(screen.queryByRole('dialog')).toBeNull()
    openPicker()
    selectNext()
    view.rerender(<f.Fixture current={false} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByTitle('code-server')).toBeNull()
    view.rerender(<f.Fixture />)
    openPicker()
    selectNext()
    act(() => f.abort.abort())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByTitle('code-server')).toBeNull()
    expect(f.switched).not.toHaveBeenCalled()
  })
  it('uses tree loading and retry states, never confirming an unread or unavailable tree', () => {
    const f = setup()
    const view = render(<f.Fixture status="loading" />)
    const original = iframe()
    openPicker()
    expect((screen.getByRole('button', { name: 'Switch directory' }) as HTMLButtonElement).disabled).toBe(true)
    view.rerender(<f.Fixture status="failed" />)
    fireEvent.click(screen.getByRole('button', { name: 'Retry tree' }))
    expect(f.retry).toHaveBeenCalledOnce()
    view.rerender(<f.Fixture tree={false} />)
    expect(screen.getByRole('alert').textContent).toBe(COPY.en.directoryTreeUnavailable)
    expect((screen.getByRole('button', { name: 'Switch directory' }) as HTMLButtonElement).disabled).toBe(true)
    expect(iframe()).toBe(original)
  })
  it('ignores file-opening and unsafe selections instead of changing the editor', () => {
    const f = setup()
    render(<f.Fixture />)
    openPicker()
    const original = iframe(),
      props = f.getTreeProps()
    act(() => {
      props.onOpenFile('/workspace/readme.md')
      props.directoryPicker?.onSelect('javascript:alert(1)')
    })
    expect(f.getTreeProps().directoryPicker?.selectedPath).toBeUndefined()
    expect(screen.getByRole('alert').textContent).toBe(COPY.en['invalid-folder'])
    expect((screen.getByRole('button', { name: 'Switch directory' }) as HTMLButtonElement).disabled).toBe(true)
    expect(iframe()).toBe(original)
    expect(f.switched).not.toHaveBeenCalled()
  })
  it('keeps a refused switch in the Modal with an explicit failure and an unchanged editor', () => {
    const f = setup()
    render(<f.Fixture fail />)
    const original = iframe()
    openPicker()
    selectNext()
    fireEvent.click(screen.getByRole('button', { name: 'Switch directory' }))
    expect(screen.getByRole('alert').textContent).toBe(COPY.en['invalid-config'])
    expect(screen.getByRole('dialog')).toBeDefined()
    expect(iframe()).toBe(original)
  })
})
