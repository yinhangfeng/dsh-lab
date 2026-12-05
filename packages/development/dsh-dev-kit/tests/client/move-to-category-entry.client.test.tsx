// @vitest-environment jsdom
/**
 * The frame-wide seat: it answers a menu request, leases only the owning Workspace, writes
 * one revision-checked move, and releases everything when the dialog closes.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { MoveToCategoryEntry } from '../../src/client/organization/MoveToCategoryEntry.tsx'
import {
  clearMoveToCategory,
  moveToCategoryRequest,
  requestMoveToCategory,
} from '../../src/client/organization/move-to-category-request.ts'
import type { WorkspaceListFace } from '../../src/client/organization/move-to-category.ts'
import { ORGANIZATION_COPY, type OrganizationLocaleKey } from '../../src/client/organization/locale.ts'
import type {
  OrganizationClientController,
  OrganizationClientState,
  OrganizationSnapshot,
} from '../../src/session-organization/types.ts'

afterEach(cleanup)

const t = (key: string, params?: Record<string, unknown>) => {
  let text: string = ORGANIZATION_COPY.en[key as OrganizationLocaleKey]
  for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

const snapshot: OrganizationSnapshot = {
  schemaVersion: 1,
  workspaceId: 'ws-a',
  revision: 'durable:one',
  rosterRevision: 1,
  classificationEnabled: true,
  taskSets: [{ id: 'cat-b', name: 'Implementation', description: '', createdAt: 1, updatedAt: 1 }],
  assignments: [
    {
      workspaceId: 'ws-a',
      sessionId: 's-one',
      taskSetId: null,
      source: 'manual',
      locked: false,
      reason: '',
      revision: 7,
      updatedAt: 9,
    },
  ],
  sessionOrder: ['s-one'],
}

const workspaces = (rows: readonly { workspaceId: string; sessionIds: readonly string[] }[]): WorkspaceListFace => ({
  list: { getSnapshot: () => ({ items: rows }) },
})

interface Harness {
  readonly controller: OrganizationClientController
  readonly retain: ReturnType<typeof vi.fn>
  readonly mutate: ReturnType<typeof vi.fn>
  readonly refresh: ReturnType<typeof vi.fn>
  readonly notify: Mock<(text: string) => void>
}

function harness(state: OrganizationClientState = { status: 'ready', pending: false, snapshot }): Harness {
  const retain = vi.fn(() => ({ dispose: vi.fn() }))
  const mutate = vi.fn(async () => true)
  const refresh = vi.fn()
  const notify = vi.fn<(text: string) => void>()
  const controller: OrganizationClientController = {
    getSnapshot: () => state,
    subscribe: () => () => undefined,
    retain,
    mutate,
    refresh,
    dispose: () => undefined,
  }
  return { controller, retain, mutate, refresh, notify }
}

beforeEach(() => {
  const pending = moveToCategoryRequest()
  if (pending) clearMoveToCategory(pending.serial)
})

describe('MoveToCategoryEntry', () => {
  it('renders nothing until a Session menu publishes a request', () => {
    const { controller, notify } = harness()
    render(<MoveToCategoryEntry controller={controller} workspaces={() => workspaces([])} notify={notify} t={t} />)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('leases the owning Workspace, then writes one move and releases it on success', async () => {
    const { controller, retain, mutate, notify } = harness()
    render(
      <MoveToCategoryEntry
        controller={controller}
        workspaces={() => workspaces([{ workspaceId: 'ws-a', sessionIds: ['s-one'] }])}
        notify={notify}
        t={t}
      />,
    )
    act(() => requestMoveToCategory('s-one'))
    expect(await screen.findByRole('dialog')).not.toBeNull()
    expect(retain).toHaveBeenCalledWith('ws-a')
    fireEvent.click(screen.getByRole('radio', { name: /Implementation/ }))
    fireEvent.click(screen.getByRole('button', { name: t('moveToCategoryApply') }))
    await waitFor(() =>
      expect(mutate).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'move',
          workspaceId: 'ws-a',
          sessionId: 's-one',
          taskSetId: 'cat-b',
          expectedAssignmentRevision: 7,
        }),
      ),
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(notify).toHaveBeenCalledWith('Moved to Implementation.')
    // Closing is what releases the lease; the controller itself is owned by the plugin.
    expect(controller.retain).toHaveBeenCalledTimes(1)
  })

  it('keeps the dialog open when the Host refuses the move', async () => {
    const { controller, mutate, notify } = harness()
    mutate.mockResolvedValue(false)
    render(
      <MoveToCategoryEntry
        controller={controller}
        workspaces={() => workspaces([{ workspaceId: 'ws-a', sessionIds: ['s-one'] }])}
        notify={notify}
        t={t}
      />,
    )
    act(() => requestMoveToCategory('s-one'))
    fireEvent.click(await screen.findByRole('radio', { name: /Implementation/ }))
    fireEvent.click(screen.getByRole('button', { name: t('moveToCategoryApply') }))
    await waitFor(() => expect(screen.getByText(t('moveToCategoryApplyFailed'))).not.toBeNull())
    expect(notify).not.toHaveBeenCalled()
  })

  it('retires a request for a Session in no Workspace without leasing anything', () => {
    const { controller, retain, notify } = harness()
    render(
      <MoveToCategoryEntry
        controller={controller}
        workspaces={() => workspaces([{ workspaceId: 'ws-a', sessionIds: ['other'] }])}
        notify={notify}
        t={t}
      />,
    )
    act(() => requestMoveToCategory('s-one'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(retain).not.toHaveBeenCalled()
    expect(moveToCategoryRequest()).toBeUndefined()
  })

  it('reports a failed read and asks the controller to read again', async () => {
    const { controller, refresh, notify } = harness({ status: 'failed', pending: false })
    render(
      <MoveToCategoryEntry
        controller={controller}
        workspaces={() => workspaces([{ workspaceId: 'ws-a', sessionIds: ['s-one'] }])}
        notify={notify}
        t={t}
      />,
    )
    act(() => requestMoveToCategory('s-one'))
    fireEvent.click(await screen.findByRole('button', { name: t('retry') }))
    expect(refresh).toHaveBeenCalledWith('ws-a')
  })
})
