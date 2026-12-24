import { describe, expect, it, vi } from 'vitest'
import type {
  OrganizationClientState,
  OrganizationMutation,
  OrganizationSnapshot,
} from '../../src/session-organization/types.ts'
import { createBlankCategoryCreate } from '../../src/client/organization/blank-category-create.ts'
import type {
  BlankCategoryApplyResult,
  BlankCategorySelection,
} from '../../src/client/organization/BlankCategoryDialog.tsx'

function snapshot(patch: Partial<OrganizationSnapshot> = {}): OrganizationSnapshot {
  return {
    schemaVersion: 1,
    workspaceId: 'ws-one',
    revision: 'r1',
    rosterRevision: 4,
    classificationEnabled: true,
    taskSets: [{ id: 'cat-a', name: 'Research', description: '', createdAt: 1, updatedAt: 1 }],
    assignments: [],
    sessionOrder: [],
    ...patch,
  }
}

type CreateOperation = Extract<OrganizationMutation, { action: 'create' }>
type Publish = (state: OrganizationClientState) => void

interface Harness {
  readonly controller: {
    getSnapshot: (workspaceId: string) => OrganizationClientState
    mutate: (operation: OrganizationMutation) => Promise<boolean>
    subscribe: (workspaceId: string, listener: () => void) => () => void
    refresh: (workspaceId: string) => void
  }
  readonly mutate: ReturnType<typeof vi.fn>
  readonly publish: Publish
  readonly state: () => OrganizationClientState
}

/** A roster stub: the test decides what the Host answers for the create write. */
function harness(
  onCreate: (operation: CreateOperation, publish: Publish, current: OrganizationSnapshot) => boolean,
  initial = snapshot(),
): Harness {
  let state: OrganizationClientState = { status: 'ready', pending: false, snapshot: initial }
  const listeners = new Set<() => void>()
  const publish: Publish = (next) => {
    state = next
    for (const listener of listeners) listener()
  }
  const mutate = vi.fn(async (operation: OrganizationMutation) => {
    if (operation.action !== 'create') return true
    return onCreate(operation, publish, state.snapshot!)
  })
  return {
    controller: {
      getSnapshot: () => state,
      mutate,
      subscribe: (_workspaceId, listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      refresh: vi.fn(),
    },
    mutate,
    publish,
    state: () => state,
  }
}

/** The Host always answers with the whole roster; minting a row here mirrors that. */
function created(current: OrganizationSnapshot, name: string, id = 'cat-new'): OrganizationSnapshot {
  return {
    ...current,
    rosterRevision: current.rosterRevision + 1,
    taskSets: [...current.taskSets, { id, name, description: '', createdAt: 1, updatedAt: 1 }],
  }
}

const applied = (): BlankCategoryApplyResult => ({ status: 'applied' })

describe('create a category from the new session category dialog', () => {
  it('creates the trimmed name and files the blank through the same apply closure', async () => {
    const h = harness((operation, publish, current) => {
      publish({ status: 'ready', pending: false, snapshot: created(current, operation.draft.name) })
      return true
    })
    const apply = vi
      .fn<(selection: BlankCategorySelection) => Promise<BlankCategoryApplyResult>>()
      .mockResolvedValue(applied())
    const create = createBlankCategoryCreate({ organization: h.controller, apply, current: () => true }, 'ws-one')
    await expect(create('  Weekly   review  ')).resolves.toEqual({ status: 'applied' })
    expect(h.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'create',
        workspaceId: 'ws-one',
        draft: { name: 'Weekly review', description: '' },
        expectedRosterRevision: 4,
      }),
    )
    // Category-only: a brand-new name has no entry settings to apply.
    expect(apply).toHaveBeenCalledExactlyOnceWith({ taskSetId: 'cat-new', mode: 'category', replaceDraft: false })
  })

  it('files into the existing category when the name is already taken', async () => {
    const h = harness(
      (_operation, publish, current) => {
        publish({ status: 'failed', pending: false, error: 'name-exists', snapshot: current })
        return false
      },
      snapshot({
        taskSets: [{ id: 'cat-taken', name: 'Weekly Review', description: '', createdAt: 1, updatedAt: 1 }],
      }),
    )
    const apply = vi
      .fn<(selection: BlankCategorySelection) => Promise<BlankCategoryApplyResult>>()
      .mockResolvedValue(applied())
    const create = createBlankCategoryCreate({ organization: h.controller, apply, current: () => true }, 'ws-one')
    await expect(create('weekly review')).resolves.toEqual({ status: 'applied' })
    expect(apply).toHaveBeenCalledExactlyOnceWith({ taskSetId: 'cat-taken', mode: 'category', replaceDraft: false })
  })

  it('re-reads the roster once after a conflict and retries with the new revision', async () => {
    let attempt = 0
    const h = harness((operation, publish, current) => {
      attempt++
      if (attempt === 1) {
        publish({ status: 'failed', pending: false, error: 'conflict', snapshot: current })
        return false
      }
      publish({ status: 'ready', pending: false, snapshot: created(current, operation.draft.name) })
      return true
    })
    // The refresh stands in for the controller's own poll: the roster comes back one revision later.
    h.controller.refresh = vi.fn(() =>
      h.publish({ status: 'ready', pending: false, snapshot: { ...h.state().snapshot!, rosterRevision: 5 } }),
    )
    const apply = vi
      .fn<(selection: BlankCategorySelection) => Promise<BlankCategoryApplyResult>>()
      .mockResolvedValue(applied())
    const create = createBlankCategoryCreate({ organization: h.controller, apply, current: () => true }, 'ws-one')
    await expect(create('Weekly review')).resolves.toEqual({ status: 'applied' })
    expect(h.mutate).toHaveBeenCalledTimes(2)
    expect(h.mutate).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRosterRevision: 5 }))
  })

  it('refuses with the conflict reason when the retry conflicts too', async () => {
    const h = harness((_operation, publish, current) => {
      publish({ status: 'failed', pending: false, error: 'conflict', snapshot: current })
      return false
    })
    h.controller.refresh = vi.fn(() =>
      h.publish({ status: 'ready', pending: false, snapshot: { ...h.state().snapshot!, rosterRevision: 6 } }),
    )
    const apply = vi
      .fn<(selection: BlankCategorySelection) => Promise<BlankCategoryApplyResult>>()
      .mockResolvedValue(applied())
    const create = createBlankCategoryCreate({ organization: h.controller, apply, current: () => true }, 'ws-one')
    await expect(create('Weekly review')).resolves.toEqual({ status: 'failed', reason: 'createConflict' })
    expect(apply).not.toHaveBeenCalled()
  })

  it('reports a created category whose filing failed as a filing problem', async () => {
    const h = harness((operation, publish, current) => {
      publish({ status: 'ready', pending: false, snapshot: created(current, operation.draft.name) })
      return true
    })
    const apply = vi
      .fn<(selection: BlankCategorySelection) => Promise<BlankCategoryApplyResult>>()
      .mockResolvedValue({ status: 'failed', reason: 'assignmentFailed' })
    const create = createBlankCategoryCreate({ organization: h.controller, apply, current: () => true }, 'ws-one')
    await expect(create('Weekly review')).resolves.toEqual({
      status: 'failed',
      reason: 'assignmentFailed',
      createApplied: true,
    })
  })

  it('never writes for an empty or over-long name and refuses a read-only roster', async () => {
    const h = harness(() => true)
    const apply = vi
      .fn<(selection: BlankCategorySelection) => Promise<BlankCategoryApplyResult>>()
      .mockResolvedValue(applied())
    const create = createBlankCategoryCreate({ organization: h.controller, apply, current: () => true }, 'ws-one')
    await expect(create('   ')).resolves.toEqual({ status: 'failed', reason: 'createFailed' })
    await expect(create('x'.repeat(81))).resolves.toEqual({ status: 'failed', reason: 'createFailed' })
    expect(h.mutate).not.toHaveBeenCalled()
    h.publish({ status: 'ready', pending: false, snapshot: snapshot({ classificationEnabled: false }) })
    await expect(create('Weekly review')).resolves.toEqual({ status: 'failed', reason: 'categoryUnavailable' })
    expect(h.mutate).not.toHaveBeenCalled()
  })

  it('drops its write permission when the dialog it belongs to is gone', async () => {
    const h = harness(() => true)
    const apply = vi
      .fn<(selection: BlankCategorySelection) => Promise<BlankCategoryApplyResult>>()
      .mockResolvedValue(applied())
    let live = true
    const create = createBlankCategoryCreate({ organization: h.controller, apply, current: () => live }, 'ws-one')
    live = false
    await expect(create('Weekly review')).resolves.toEqual({ status: 'cancelled' })
    expect(h.mutate).not.toHaveBeenCalled()
  })
})
