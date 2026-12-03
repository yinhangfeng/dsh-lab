// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FactoryComponentPropsOf } from '@deepseek-ai/dsh-client-ui-slots'
import type { DirectoryFlowOwnerProps, WorkspacePickerInput } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { WorkspaceAdd } from '../../src/client/organization/WorkspaceAdd.tsx'
import { ORGANIZATION_COPY } from '../../src/client/organization/locale.ts'
import type { OrganizationBodyProps } from '../../src/client/organization/contracts.ts'

// Test-only Factory stand-in: verifies the caller's public contract and instance lifecycle,
// not Host Loader, real directory-picker behavior or the upstream Factory implementation.
function WorkspacePickerFactory(props: FactoryComponentPropsOf<'workspace.picker'>) {
  const [flowOpen, setFlowOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string>()
  const snapshot = props.useWorkspaces((value) => value)
  const workspaces = snapshot.items
  const openFlow = React.useCallback(() => {
    props.onClose()
    setError(undefined)
    setFlowOpen(true)
  }, [props.onClose])
  React.useEffect(() => {
    if (props.open && snapshot.phase === 'ready' && workspaces.length === 0 && !flowOpen && !busy) openFlow()
  }, [props.open, snapshot.phase, workspaces.length, flowOpen, busy, openFlow])
  const owner: DirectoryFlowOwnerProps = {
    open: flowOpen,
    busy,
    onPicked: (path) => {
      setBusy(true)
      return props
        .createWorkspace({ path })
        .then((workspace) => {
          setFlowOpen(false)
          props.onPick(workspace.workspaceId)
        })
        .catch((reason: unknown) => {
          setFlowOpen(false)
          setError(reason instanceof Error ? reason.message : String(reason))
        })
        .finally(() => setBusy(false))
    },
    onCancel: () => setFlowOpen(false),
    onError: (message) => {
      setFlowOpen(false)
      setError(message)
    },
  }
  return (
    <>
      {props.open && workspaces.length > 0 && (
        <div role="menu">
          {workspaces.map(
            (workspace: { workspaceId: Parameters<WorkspacePickerInput['onPick']>[0]; title: string }) => (
              <button key={workspace.workspaceId} role="menuitem" onClick={() => props.onPick(workspace.workspaceId)}>
                {workspace.title}
              </button>
            ),
          )}
          <button role="menuitem" onClick={openFlow}>
            menu.addWorkspace
          </button>
        </div>
      )}
      {props.renderSlot('workspace.picker.directoryFlow', owner)}
      {error && (
        <div role="dialog" aria-label="Adoption failed">
          {error}
          <button onClick={openFlow}>folderError.retry</button>
        </div>
      )}
    </>
  )
}
afterEach(cleanup)

/** Fake Factory, directory interaction and registry; no native RPC, filesystem or Host writes. */
function harness() {
  let available = true
  let flowOwner: DirectoryFlowOwnerProps | undefined
  const availability = new Set<() => void>()
  const createWorkspace = vi.fn(async ({ path }: { path: string }) => ({ workspaceId: 'created', path }))
  const picker = vi.fn()
  const workspaceSnapshot = {
    phase: 'ready',
    items: [{ workspaceId: 'existing', title: 'Existing', path: '/existing' }],
  }
  const useAvailable: OrganizationBodyProps['useWorkspaceAddAvailable'] = (select) =>
    select(
      React.useSyncExternalStore(
        (notify) => {
          availability.add(notify)
          return () => {
            availability.delete(notify)
          }
        },
        () => available,
      ),
    )
  function DirectoryFlow(owner: DirectoryFlowOwnerProps) {
    flowOwner = owner
    return owner.open ? (
      <div role="dialog" aria-label="Directory browser">
        <button disabled={owner.busy} onClick={() => owner.onPicked('/chosen')}>
          Use directory
        </button>
        <button disabled={owner.busy} onClick={owner.onCancel}>
          Cancel directory
        </button>
      </div>
    ) : null
  }
  const renderFactorySlot: OrganizationBodyProps['renderFactorySlot'] = (name, input) => {
    expect(name).toBe('workspace.picker')
    picker(name, input)
    const props = {
      ...(input as WorkspacePickerInput),
      useWorkspaces: (select: (value: typeof workspaceSnapshot) => unknown) => select(workspaceSnapshot),
      useDirectoryFlow: (select: (value: boolean) => unknown) => select(available),
      createWorkspace,
      renderSlot: (slot: string, owner: DirectoryFlowOwnerProps) => {
        expect(slot).toBe('workspace.picker.directoryFlow')
        return <DirectoryFlow {...owner} />
      },
      t: (key: string) => key,
    } as unknown as FactoryComponentPropsOf<'workspace.picker'>
    return <WorkspacePickerFactory {...props} />
  }
  const props = {
    enabled: true,
    useWorkspaceAddAvailable: useAvailable,
    useWorkspaces: ((select) => select(workspaceSnapshot)) as OrganizationBodyProps['useWorkspaces'],
    renderFactorySlot,
    t: (key: string) => (ORGANIZATION_COPY.en as Record<string, string>)[key] ?? key,
  }
  return {
    props,
    picker,
    createWorkspace,
    flow: () => flowOwner!,
    available: (value: boolean) => {
      available = value
      for (const notify of availability) notify()
    },
    noWorkspaces: () => {
      workspaceSnapshot.items = []
    },
    baseline: (phase: string) => {
      workspaceSnapshot.phase = phase
    },
  }
}
function openAdd() {
  fireEvent.click(screen.getByRole('button', { name: ORGANIZATION_COPY.en.addWorkspace }))
}
async function openDirectory() {
  openAdd()
  fireEvent.click(await screen.findByRole('menuitem', { name: 'menu.addWorkspace' }))
  return screen.findByRole('dialog', { name: 'Directory browser' })
}

describe('official Workspace picker integration', () => {
  it('keeps the same Factory mounted after onClose consumes the menu, then adopts the picked directory', async () => {
    const h = harness()
    render(<WorkspaceAdd {...h.props} />)
    expect(h.picker).toHaveBeenCalledTimes(1)
    expect(h.picker.mock.calls[0]![1].open).toBe(false)
    await openDirectory()
    expect(h.picker.mock.lastCall![1].open).toBe(false)
    expect(h.flow().open).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Use directory' }))
    await act(async () => {})
    expect(h.createWorkspace).toHaveBeenCalledExactlyOnceWith({ path: '/chosen' })
    expect(screen.queryByRole('dialog', { name: 'Directory browser' })).toBeNull()
    expect(screen.queryByText(ORGANIZATION_COPY.en.addWorkspaceFailed)).toBeNull()
  })

  it('lets the official flow cancel without creating or reporting an add failure, then reopen', async () => {
    const h = harness()
    render(<WorkspaceAdd {...h.props} />)
    await openDirectory()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel directory' }))
    expect(h.createWorkspace).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByText(ORGANIZATION_COPY.en.addWorkspaceFailed)).toBeNull()
    await openDirectory()
    expect(h.flow().open).toBe(true)
  })

  it('uses the official adoption error and Choose again flow instead of a boolean failure notice', async () => {
    const h = harness()
    h.createWorkspace.mockRejectedValueOnce(new Error('Directory is unreadable'))
    render(<WorkspaceAdd {...h.props} />)
    await openDirectory()
    fireEvent.click(screen.getByRole('button', { name: 'Use directory' }))
    expect(await screen.findByText('Directory is unreadable')).toBeTruthy()
    expect(screen.queryByText(ORGANIZATION_COPY.en.addWorkspaceFailed)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'folderError.retry' }))
    expect(await screen.findByRole('dialog', { name: 'Directory browser' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Use directory' }))
    await act(async () => {})
    expect(h.createWorkspace).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('uses the official direct-to-directory behavior when no Workspaces exist', async () => {
    const h = harness()
    h.noWorkspaces()
    render(<WorkspaceAdd {...h.props} />)
    openAdd()
    expect(await screen.findByRole('dialog', { name: 'Directory browser' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'menu.addWorkspace' })).toBeNull()
  })

  it('does not leave a second open request queued while an empty-workspace native-style chooser is pending', async () => {
    const h = harness()
    h.noWorkspaces()
    render(<WorkspaceAdd {...h.props} />)
    openAdd()
    expect(await screen.findByRole('dialog', { name: 'Directory browser' })).toBeTruthy()
    openAdd()
    expect(h.picker.mock.lastCall![1].open).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel directory' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(h.createWorkspace).not.toHaveBeenCalled()
    openAdd()
    expect(await screen.findByRole('dialog', { name: 'Directory browser' })).toBeTruthy()
  })

  it('retains the open request while the Workspace baseline is pending, then hands it to the settled empty picker', async () => {
    const h = harness()
    h.noWorkspaces()
    h.baseline('pending')
    const view = render(<WorkspaceAdd {...h.props} />)
    openAdd()
    expect(h.picker.mock.lastCall![1].open).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
    h.baseline('ready')
    view.rerender(<WorkspaceAdd {...h.props} />)
    expect(await screen.findByRole('dialog', { name: 'Directory browser' })).toBeTruthy()
    expect(h.picker.mock.lastCall![1].open).toBe(false)
  })

  it('selecting an existing Workspace neither creates a Session nor adopts another directory', async () => {
    const h = harness()
    render(<WorkspaceAdd {...h.props} />)
    openAdd()
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Existing' }))
    expect(h.createWorkspace).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(h.picker.mock.lastCall![1].open).toBe(false)
  })

  it('withdraws the add control and owned flow when the occupant unloads and starts a fresh interaction on return', async () => {
    const h = harness()
    render(<WorkspaceAdd {...h.props} />)
    await openDirectory()
    act(() => h.available(false))
    expect(screen.queryByRole('button', { name: ORGANIZATION_COPY.en.addWorkspace })).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    act(() => h.available(true))
    expect(screen.getByRole('button', { name: ORGANIZATION_COPY.en.addWorkspace })).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(h.picker.mock.lastCall![1].open).toBe(false)
  })

  it('retires the Factory on tab suspension; a late adoption cannot reopen the replacement instance', async () => {
    const h = harness()
    let finish!: (value: { workspaceId: string; path: string }) => void
    h.createWorkspace.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const view = render(<WorkspaceAdd {...h.props} />)
    await openDirectory()
    fireEvent.click(screen.getByRole('button', { name: 'Use directory' }))
    expect(h.flow().busy).toBe(true)
    view.rerender(<WorkspaceAdd {...h.props} enabled={false} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    view.rerender(<WorkspaceAdd {...h.props} />)
    await act(async () => {
      finish({ workspaceId: 'created', path: '/chosen' })
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(h.picker.mock.lastCall![1].open).toBe(false)
    expect(h.createWorkspace).toHaveBeenCalledTimes(1)
    await openDirectory()
  })
})
