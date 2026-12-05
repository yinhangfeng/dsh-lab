/**
 * The Session menu's Move-to-category rule: present only where a roster can exist, and
 * decided from state the Client already holds rather than from a request.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  moveToCategoryActions,
  workspaceOf,
  type WorkspaceListFace,
} from '../../src/client/organization/move-to-category.ts'
import type { OrganizationClientState } from '../../src/session-organization/types.ts'
import { ORGANIZATION_COPY, type OrganizationLocaleKey } from '../../src/client/organization/locale.ts'

const t = (key: OrganizationLocaleKey) => ORGANIZATION_COPY.en[key]

const workspaces = (rows: readonly { workspaceId: string; sessionIds: readonly string[] }[]): WorkspaceListFace => ({
  list: { getSnapshot: () => ({ items: rows }) },
})

function deps(overrides: {
  workspaces?: WorkspaceListFace | undefined
  state?: OrganizationClientState
  request?: (sessionId: string) => void
}) {
  return {
    controller: { getSnapshot: () => overrides.state ?? { status: 'loading' as const, pending: false } },
    workspaces: () => overrides.workspaces,
    t,
    request: overrides.request ?? vi.fn(),
  }
}

const target = { sessionId: 'one', displayTitle: 'Title' }

describe('move-to-category Session menu entry', () => {
  it('resolves the owning Workspace from native membership only', () => {
    const face = workspaces([
      { workspaceId: 'ws-a', sessionIds: ['one'] },
      { workspaceId: 'ws-b', sessionIds: ['two'] },
    ])
    expect(workspaceOf('two', face)).toBe('ws-b')
    expect(workspaceOf('missing', face)).toBeUndefined()
    expect(workspaceOf('one', undefined)).toBeUndefined()
  })

  it('offers one entry for a Session in a Workspace and requests it on click', () => {
    const request = vi.fn()
    const actions = moveToCategoryActions(
      target,
      deps({
        workspaces: workspaces([{ workspaceId: 'ws-a', sessionIds: ['one'] }]),
        state: { status: 'ready', pending: false },
        request,
      }),
    )
    expect(actions).toHaveLength(1)
    expect(actions[0]!.id).toBe('move-to-category')
    expect(actions[0]!.label).toBe(ORGANIZATION_COPY.en.moveToCategory)
    actions[0]!.run?.()
    expect(request).toHaveBeenCalledWith('one')
  })

  it('stays absent without a Workspace, without a Session id, or with categories switched off', () => {
    const request = vi.fn()
    const elsewhere = deps({ workspaces: workspaces([{ workspaceId: 'ws-a', sessionIds: ['other'] }]), request })
    expect(moveToCategoryActions(target, elsewhere)).toEqual([])
    expect(moveToCategoryActions({}, elsewhere)).toEqual([])
    expect(moveToCategoryActions(undefined, elsewhere)).toEqual([])
    const off = deps({
      workspaces: workspaces([{ workspaceId: 'ws-a', sessionIds: ['one'] }]),
      state: { status: 'ready', pending: false, snapshot: { classificationEnabled: false } as never },
      request,
    })
    expect(moveToCategoryActions(target, off)).toEqual([])
    expect(request).not.toHaveBeenCalled()
  })

  it('keeps the entry while the Workspace state has not arrived, so a cold cache is not a dead end', () => {
    const actions = moveToCategoryActions(
      target,
      deps({ workspaces: workspaces([{ workspaceId: 'ws-a', sessionIds: ['one'] }]) }),
    )
    expect(actions).toHaveLength(1)
  })

  it('keeps the entry for a legacy snapshot that omits the classification flag', () => {
    const actions = moveToCategoryActions(
      target,
      deps({
        workspaces: workspaces([{ workspaceId: 'ws-a', sessionIds: ['one'] }]),
        state: { status: 'ready', pending: false, snapshot: {} as never },
      }),
    )
    expect(actions).toHaveLength(1)
  })
})
