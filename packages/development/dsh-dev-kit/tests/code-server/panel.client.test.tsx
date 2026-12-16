// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CodeServerPanel } from '../../src/client/CodeServerPanel.tsx'
import { COPY, KIND } from '../../src/client/code-server-model.ts'
import type { AgentTreeView } from '../../src/client/tree/index.ts'
import type { ClientSnapshot } from '../../src/client/directory-types.ts'
import { snapshot as fixture } from '../client/snapshot-fixture.ts'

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
function snapshot(sessionId = 'seat'): ClientSnapshot {
  const value = fixture('one') as unknown as ClientSnapshot
  value.sessionId = sessionId
  value.agents[0]!.sessionId = sessionId
  return value
}
/** A fresh Response per call: the picker re-reads on every open. */
function serveDirectories(status = 200) {
  const fetch = vi.fn((input: RequestInfo | URL) => {
    const sessionId = new URL(String(input)).searchParams.get('sessionId') ?? 'seat'
    return Promise.resolve(
      status === 200 ? new Response(JSON.stringify(snapshot(sessionId))) : new Response('{}', { status }),
    )
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}
function setup({
  root = '/workspace/a',
  visible = true,
  current = true,
  fail = false,
  tree = true,
}: {
  root?: string
  visible?: boolean
  current?: boolean
  fail?: boolean
  tree?: boolean
} = {}) {
  const abort = new AbortController(),
    switched = vi.fn()
  let treeProps: React.ComponentProps<typeof AgentTreeView> | undefined
  // A contract fake for Panel ownership only; the real tree stack has its own DOM suite.
  function Tree(props: React.ComponentProps<typeof AgentTreeView>) {
    treeProps = props
    return (
      <div>
        {props.data.status === 'ready' ? (
          <>
            <button onClick={() => props.directoryPicker?.onSelect('/workspace/b')}>Select next directory</button>
            <button onClick={() => props.directoryPicker?.onSelect('javascript:alert(1)')}>Select unsafe path</button>
          </>
        ) : (
          <div role="status">Tree {props.data.status}</div>
        )}
        <span data-testid="picked-path">{props.directoryPicker?.selectedPath}</span>
      </div>
    )
  }
  function Fixture(props: { visible?: boolean; current?: boolean }) {
    const [shownRoot, setRoot] = React.useState(root)
    return (
      <CodeServerPanel
        sessionId="seat"
        root={shownRoot}
        TreeView={tree ? Tree : undefined}
        treeContext={{}}
        treeTranslate={(key) => key}
        t={(key) => COPY.en[key]}
        frame={{
          tab: {
            kind: KIND,
            signal: abort.signal,
            visible: props.visible ?? visible,
            navigation: { params: { root: '/workspace/a', mode: 'sidebar' } },
          },
          current: props.current ?? current,
          disposed: false,
          config: {},
          pageOrigin: 'https://host.test',
          selectedRoot: shownRoot,
        }}
        onSwitch={(path) => {
          switched(path)
          if (fail) return { ok: false, reason: 'invalid-config' }
          setRoot(path)
          return { ok: true }
        }}
      />
    )
  }
  return { abort, switched, Fixture, getTreeProps: () => treeProps! }
}
const trigger = () => screen.getByRole('button', { name: /^Switch directory/ })
function openPicker() {
  fireEvent.click(trigger())
}
async function pickNext() {
  await waitFor(() => expect(screen.getByRole('button', { name: 'Select next directory' })).toBeDefined())
  fireEvent.click(screen.getByRole('button', { name: 'Select next directory' }))
}

describe('code-server directory switcher', () => {
  it('shows the current absolute path and reloads the frame only after confirmation', async () => {
    serveDirectories()
    const f = setup()
    render(<f.Fixture />)
    const original = iframe()
    expect(trigger().textContent).toBe('/workspace/a')
    openPicker()
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Switch directory' })).toBeDefined())
    expect(f.getTreeProps().scope).toEqual({ sessionId: 'seat', cwd: '/workspace' })
    await pickNext()
    expect(f.switched).not.toHaveBeenCalled()
    expect(iframe()).toBe(original)
    fireEvent.click(screen.getByRole('button', { name: 'Switch directory' }))
    expect(f.switched).toHaveBeenCalledExactlyOnceWith('/workspace/b')
    expect(iframe().getAttribute('src')).toBe('https://host.test:8080/?folder=%2Fworkspace%2Fb')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps a refused switch in the dialog with the code-server failure text', async () => {
    serveDirectories()
    const f = setup({ fail: true })
    render(<f.Fixture />)
    const original = iframe()
    openPicker()
    await pickNext()
    fireEvent.click(screen.getByRole('button', { name: 'Switch directory' }))
    expect(screen.getByRole('alert').textContent).toBe(COPY.en['invalid-config'])
    expect(screen.getByRole('dialog')).toBeDefined()
    expect(iframe()).toBe(original)
  })

  it('rejects an unsafe path the tree reports instead of switching to it', async () => {
    serveDirectories()
    const f = setup()
    render(<f.Fixture />)
    openPicker()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Select unsafe path' })).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: 'Select unsafe path' }))
    expect(screen.getByRole('alert').textContent).toBe(COPY.en['invalid-folder'])
    expect(f.getTreeProps().directoryPicker?.selectedPath).toBeUndefined()
    expect((screen.getByRole('button', { name: 'Switch directory' }) as HTMLButtonElement).disabled).toBe(true)
    expect(f.switched).not.toHaveBeenCalled()
  })

  it('disables the switcher while the tab is parked and renders the frame alone when ineligible', () => {
    serveDirectories()
    const f = setup()
    const view = render(<f.Fixture visible={false} />)
    // A parked tab stays out of the accessibility tree; the control must still be inert.
    const parked = screen.getByRole('button', { name: /^Switch directory/, hidden: true })
    expect((parked as HTMLButtonElement).disabled).toBe(true)
    view.rerender(<f.Fixture current={false} />)
    // No switcher at all for a stale Session: the frame owns the whole tab.
    expect(screen.queryByRole('button', { name: /^Switch directory/, hidden: true })).toBeNull()
    expect(screen.getByRole('alert').textContent).toBe(COPY.en['stale-session'])
  })

  it('closes an open dialog when the tab is parked or aborted, without applying a selection', async () => {
    serveDirectories()
    const f = setup()
    const view = render(<f.Fixture />)
    const original = iframe()
    openPicker()
    await pickNext()
    view.rerender(<f.Fixture visible={false} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(iframe()).toBe(original)
    view.rerender(<f.Fixture />)
    openPicker()
    await pickNext()
    act(() => f.abort.abort())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByTitle('code-server')).toBeNull()
    expect(f.switched).not.toHaveBeenCalled()
  })

  it('reports the unavailable tree instead of confirming', async () => {
    serveDirectories()
    const f = setup({ tree: false })
    render(<f.Fixture />)
    openPicker()
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(COPY.en.directoryTreeUnavailable))
    expect((screen.getByRole('button', { name: 'Switch directory' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
