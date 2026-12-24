import type { OrganizationClientController, OrganizationSnapshot } from '../../session-organization/types.ts'
import { ORGANIZATION_LIMITS, normalizedTaskSetName, taskSetNameKey } from '../../session-organization/types.ts'
import type { BlankCategoryApplyResult, BlankCategorySelection } from './BlankCategoryDialog.tsx'
import { organizationRequestId } from './controller.ts'

/**
 * The Host writes a roster and an assignment separately, so "create and file" is two
 * acknowledged writes in that order. This module owns the first one and hands the second
 * to the dialog's own apply closure: there is never a second assignment writer.
 */
export interface BlankCategoryCreateDependencies {
  readonly organization: Pick<OrganizationClientController, 'getSnapshot' | 'mutate' | 'subscribe' | 'refresh'>
  /** The already-scoped apply closure; creation only supplies its category id in category-only mode. */
  readonly apply: (selection: BlankCategorySelection) => Promise<BlankCategoryApplyResult>
  /** Own dialog, exact main selection, blank/input eligibility, and connection generation. */
  readonly current: () => boolean
  /** Bounded wait for the roster to settle after a conflict; the browser path keeps the default. */
  readonly readyTimeoutMs?: number
}

interface Created {
  readonly error?: 'conflict' | 'name-exists' | 'other'
}

export function createBlankCategoryCreate(
  dependencies: BlankCategoryCreateDependencies,
  workspaceId: string,
): (name: string) => Promise<BlankCategoryApplyResult> {
  const timeoutMs = dependencies.readyTimeoutMs ?? 2000
  let busy = false
  const current = () => dependencies.current()

  /** Resolve the roster by name: the Host refuses duplicate names, so this is one row at most. */
  const idOf = (key: string): string | undefined =>
    dependencies.organization
      .getSnapshot(workspaceId)
      .snapshot?.taskSets.find((row) => taskSetNameKey(row.name) === key)?.id

  const ensure = async (name: string, expectedRosterRevision: number): Promise<Created> => {
    const accepted = await dependencies.organization.mutate({
      action: 'create',
      requestId: organizationRequestId(),
      workspaceId,
      draft: { name, description: '' },
      expectedRosterRevision,
    })
    if (accepted) return {}
    const error = dependencies.organization.getSnapshot(workspaceId).error
    if (error === 'conflict') return { error: 'conflict' }
    if (error === 'name-exists') return { error: 'name-exists' }
    return { error: 'other' }
  }

  /** Another writer changed the roster between opening and confirming; re-read once, then retry. */
  const waitReady = (): Promise<OrganizationSnapshot | undefined> =>
    new Promise((resolve) => {
      let settled = false
      let unsubscribe: () => void = () => {}
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (value: OrganizationSnapshot | undefined) => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        unsubscribe()
        resolve(value)
      }
      const check = () => {
        const state = dependencies.organization.getSnapshot(workspaceId)
        if (state.status === 'ready' && state.snapshot !== undefined && !state.pending) finish(state.snapshot)
      }
      unsubscribe = dependencies.organization.subscribe(workspaceId, check)
      timer = setTimeout(() => finish(undefined), timeoutMs)
      dependencies.organization.refresh(workspaceId)
      check()
    })

  return async (candidate: string): Promise<BlankCategoryApplyResult> => {
    if (busy) return { status: 'failed', reason: 'createFailed' }
    busy = true
    try {
      const name = normalizedTaskSetName(candidate)
      if (name === '' || name.length > ORGANIZATION_LIMITS.name) return { status: 'failed', reason: 'createFailed' }
      if (!current()) return { status: 'cancelled' }
      const opening = dependencies.organization.getSnapshot(workspaceId)
      if (
        opening.status !== 'ready' ||
        opening.pending ||
        opening.snapshot === undefined ||
        opening.snapshot.classificationEnabled === false
      )
        return { status: 'failed', reason: 'categoryUnavailable' }

      const key = taskSetNameKey(name)
      let created = await ensure(name, opening.snapshot.rosterRevision)
      if (created.error === 'conflict') {
        const settled = await waitReady()
        if (settled === undefined) return { status: 'failed', reason: 'createConflict' }
        created = await ensure(name, settled.rosterRevision)
      }
      // A concurrent create of the same name is the same outcome as this one: file into it.
      if (created.error !== undefined && created.error !== 'name-exists') {
        return { status: 'failed', reason: created.error === 'conflict' ? 'createConflict' : 'createFailed' }
      }
      // The Host may refuse a name this tab has not seen yet; read the row that owns it before filing.
      if (created.error === 'name-exists' && idOf(key) === undefined) await waitReady()
      if (!current()) return { status: 'cancelled' }
      const id = idOf(key)
      if (id === undefined) return { status: 'failed', reason: 'createFailed' }

      const applied = await dependencies.apply({ taskSetId: id, mode: 'category', replaceDraft: false })
      if (applied.status === 'applied') return applied
      // The category exists, so every later failure is reported as a filing problem, not a create one.
      if (applied.status === 'cancelled') return { status: 'cancelled', createApplied: true }
      return {
        status: 'failed',
        reason: applied.status === 'failed' ? (applied.reason ?? 'assignmentFailed') : 'applyFailed',
        createApplied: true,
      }
    } catch {
      return { status: 'failed', reason: 'createFailed' }
    } finally {
      busy = false
    }
  }
}
