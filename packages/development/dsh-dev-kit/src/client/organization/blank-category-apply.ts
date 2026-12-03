import type { ISessions, SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { InputState, SessionInput, SessionInputResolver } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { OrganizationClientController, OrganizationSnapshot } from '../../session-organization/types.ts'
import type { BlankCategoryApplyResult, BlankCategorySelection } from './BlankCategoryDialog.tsx'
import type { BlankCategoryLocaleKey } from './blank-category-locale.ts'
import type { OrganizationPresetsState } from './presets-controller.ts'
import { organizationRequestId } from './controller.ts'

/** Only the public, strict in-place Remote: never Session creation or navigation. */
export type BlankCategoryPresetRemote = Pick<ClientRemote['agentPresets'], 'select'>
export interface BlankCategoryApplyDependencies {
  readonly organization: Pick<OrganizationClientController, 'getSnapshot' | 'mutate'>
  readonly sessions: Pick<ISessions, 'using' | 'binding'> | undefined
  readonly input: SessionInputResolver | undefined
  readonly getPresets: () => OrganizationPresetsState
  readonly getPresetRemote: () => BlankCategoryPresetRemote | undefined
  /** Own dialog, exact main selection, blank/input eligibility, and connection/service generation. */
  readonly current: () => boolean
  /** Cancels this caller's readiness waiter, never a shared Host operation. */
  readonly signal?: AbortSignal
}
interface Plan {
  readonly snapshot: OrganizationSnapshot
  readonly prompt: string | undefined
  readonly preset: string | undefined
  readonly configuration: string
}
interface DraftToken {
  readonly draft: string
  readonly draftRev: number
  readonly attachmentIds: readonly string[]
}
interface Confirmation {
  readonly binding: SessionBinding
  readonly taskSetId: string | null
  readonly configuration: string
  readonly assignment: string
  readonly draft: DraftToken
}

function draftToken(state: InputState): DraftToken {
  return { draft: state.draft, draftRev: state.draftRev, attachmentIds: [...state.attachmentIds] }
}
function sameDraft(left: DraftToken, right: DraftToken): boolean {
  return (
    left.draft === right.draft &&
    left.draftRev === right.draftRev &&
    left.attachmentIds.length === right.attachmentIds.length &&
    left.attachmentIds.every((id, index) => id === right.attachmentIds[index])
  )
}
function editable(state: InputState): boolean {
  return state.phase === 'plain' || state.phase === 'claimed'
}
function assignmentToken(snapshot: OrganizationSnapshot, sessionId: string): string {
  const row = snapshot.assignments.find((item) => item.sessionId === sessionId)
  return JSON.stringify([row?.taskSetId ?? null, row?.source, row?.revision ?? 0])
}

/**
 * One dialog owns one closure and its one-use replacement confirmation. All writes address
 * the exact retained blank. Remote/category commits cannot be rolled back by cancellation;
 * late results only lose permission to touch the draft or another view.
 */
export function createBlankCategoryApply(
  dependencies: BlankCategoryApplyDependencies,
  workspaceId: string,
  sessionId: string,
): (selection: BlankCategorySelection) => Promise<BlankCategoryApplyResult> {
  let busy = false
  let confirmation: Confirmation | undefined
  const current = () => !dependencies.signal?.aborted && dependencies.current()
  const fail = (reason: BlankCategoryLocaleKey, categoryApplied = false): BlankCategoryApplyResult => ({
    status: 'failed',
    reason,
    ...(categoryApplied ? { categoryApplied: true } : {}),
  })
  const cancelled = (categoryApplied = false): BlankCategoryApplyResult => ({
    status: 'cancelled',
    ...(categoryApplied ? { categoryApplied: true } : {}),
  })
  const readPlan = (selection: BlankCategorySelection): Plan | BlankCategoryLocaleKey => {
    const state = dependencies.organization.getSnapshot(workspaceId)
    const snapshot = state.snapshot
    if (
      state.status !== 'ready' ||
      state.pending ||
      snapshot === undefined ||
      snapshot.workspaceId !== workspaceId ||
      snapshot.classificationEnabled === false
    )
      return 'categoryUnavailable'
    const group = snapshot.taskSets.find((item) => item.id === selection.taskSetId)
    if (selection.taskSetId !== null && group === undefined) return 'categoryUnavailable'
    const prompt = group?.prompt ?? snapshot.defaults?.prompt
    const configuredPreset = group?.agentPreset ?? snapshot.defaults?.agentPreset
    let preset: string | undefined
    let presetDescription: unknown
    if (selection.mode === 'template') {
      const roster = dependencies.getPresets()
      if (roster.status !== 'ready' || !roster.available) return 'presetUnavailable'
      const candidates =
        configuredPreset === undefined
          ? roster.presets.filter((item) => item.isDefault)
          : roster.presets.filter((item) => item.id === configuredPreset)
      const row = candidates.length === 1 ? candidates[0] : undefined
      if (row === undefined || row.broken !== undefined || !row.id) return 'presetUnavailable'
      const remote = dependencies.getPresetRemote()
      if (remote === undefined || typeof remote.select !== 'function') return 'presetUnavailable'
      preset = row.id
      presetDescription = [row.id, row.name, row.description, row.isDefault, row.broken]
    }
    return {
      snapshot,
      prompt: prompt?.trim() === '' ? undefined : prompt,
      preset,
      // Own move changes the record revision, not the configuration preview. Include category
      // and default fields separately so a changed source cannot silently reuse a confirmation.
      configuration: JSON.stringify([
        workspaceId,
        selection.taskSetId,
        selection.mode,
        group === undefined
          ? null
          : [group.id, group.name, group.description, group.prompt, group.agentPreset, group.updatedAt],
        snapshot.defaults?.prompt,
        snapshot.defaults?.agentPreset,
        presetDescription,
      ]),
    }
  }
  const eligible = (binding: SessionBinding): boolean => {
    if (dependencies.sessions?.binding(binding.sessionId) !== binding || binding.sessionId !== sessionId) return false
    const session = binding.session.getSnapshot()
    return (
      session.sessionId === sessionId &&
      session.openState === 'open' &&
      session.blank &&
      !session.removed &&
      session.subagent === null &&
      !session.running &&
      !session.promptAttempted &&
      !session.awaitingFirstTurn &&
      session.pendingSubmissions.length === 0
    )
  }
  const remember = (binding: SessionBinding, selection: BlankCategorySelection, plan: Plan, draft: DraftToken) => {
    confirmation = {
      binding,
      taskSetId: selection.taskSetId,
      configuration: plan.configuration,
      assignment: assignmentToken(plan.snapshot, sessionId),
      draft,
    }
  }

  return async (selection) => {
    if (!current()) {
      confirmation = undefined
      return cancelled()
    }
    if (busy) return fail('applyFailed')
    busy = true
    let categoryApplied = false
    try {
      const sessions = dependencies.sessions
      if (sessions === undefined) return fail('sessionUnavailable')
      if (
        (selection.mode !== 'category' && selection.mode !== 'template') ||
        (selection.taskSetId !== null && typeof selection.taskSetId !== 'string') ||
        typeof selection.replaceDraft !== 'boolean'
      )
        return fail('applyFailed')
      const initial = readPlan(selection)
      if (typeof initial === 'string') {
        confirmation = undefined
        return fail(initial)
      }
      return await sessions.using(
        sessionId as Parameters<ISessions['using']>[0],
        { source: 'workspaceOperation', ...(dependencies.signal === undefined ? {} : { signal: dependencies.signal }) },
        async (reference): Promise<BlankCategoryApplyResult> => {
          const binding = await reference.ready
          if (!current()) return cancelled()
          if (!eligible(binding)) {
            confirmation = undefined
            return fail('sessionUnavailable')
          }
          let plan = readPlan(selection)
          if (typeof plan === 'string') {
            confirmation = undefined
            return fail(plan)
          }
          if (plan.configuration !== initial.configuration) {
            confirmation = undefined
            return fail('configChanged')
          }
          let facade: SessionInput | undefined
          let expectedDraft: DraftToken | undefined
          if (selection.mode === 'template') {
            const resolver = dependencies.input
            if (
              plan.prompt !== undefined &&
              (resolver === undefined ||
                typeof resolver.for !== 'function' ||
                typeof resolver.requestDraftInitialization !== 'function')
            )
              return fail('promptFailed')
            if (resolver !== undefined) {
              try {
                facade = resolver.for(binding.ctx)
              } catch {
                return fail('promptFailed')
              }
              if (!editable(facade.state.getSnapshot())) return fail('sessionUnavailable')
            }
            if (plan.prompt !== undefined) {
              expectedDraft = draftToken(facade!.state.getSnapshot())
              const previous = confirmation
              const confirm = (reason?: BlankCategoryLocaleKey): BlankCategoryApplyResult => {
                remember(binding, selection, plan as Plan, expectedDraft!)
                return { status: 'confirm-replace', ...(reason === undefined ? {} : { reason }) }
              }
              if (selection.replaceDraft && previous !== undefined) {
                if (
                  previous.binding !== binding ||
                  previous.taskSetId !== selection.taskSetId ||
                  previous.configuration !== plan.configuration ||
                  previous.assignment !== assignmentToken(plan.snapshot, sessionId)
                ) {
                  confirmation = undefined
                  return fail('configChanged')
                }
                if (!sameDraft(previous.draft, expectedDraft)) return confirm('draftChanged')
              } else if (expectedDraft.draft !== '' || expectedDraft.attachmentIds.length > 0) {
                return confirm()
              }
            }
          }
          // Confirmation is consumed before the first await that can commit Host state.
          confirmation = undefined
          const before = plan.snapshot.assignments.find((item) => item.sessionId === sessionId)
          const expectedRevision = before?.revision ?? 0
          let accepted: boolean
          try {
            accepted = await dependencies.organization.mutate({
              action: 'move',
              requestId: organizationRequestId(),
              workspaceId,
              sessionId,
              taskSetId: selection.taskSetId,
              expectedAssignmentRevision: expectedRevision,
            })
          } catch {
            return current() ? fail('assignmentFailed') : cancelled()
          }
          const filed = () => {
            const snapshot = dependencies.organization.getSnapshot(workspaceId).snapshot
            const row = snapshot?.assignments.find((item) => item.sessionId === sessionId)
            return (
              snapshot?.workspaceId === workspaceId &&
              row?.taskSetId === selection.taskSetId &&
              row.source === 'manual' &&
              row.revision === expectedRevision + 1
            )
          }
          categoryApplied = accepted && filed()
          if (!current()) return cancelled(categoryApplied)
          if (!categoryApplied) return fail('assignmentFailed')
          if (!eligible(binding)) return fail('sessionUnavailable', true)
          if (selection.mode === 'category') {
            const latest = readPlan(selection)
            if (typeof latest === 'string') return fail(latest, true)
            return { status: 'applied', categoryApplied: true }
          }

          // Recheck the exact acknowledged assignment, live config, and editor after EVERY
          // asynchronous step. A later draft is not covered by the earlier confirmation.
          const recheck = (): BlankCategoryApplyResult | undefined => {
            if (!current()) return cancelled(true)
            if (!eligible(binding)) return fail('sessionUnavailable', true)
            if (!filed()) return fail('assignmentFailed', true)
            const latest = readPlan(selection)
            if (typeof latest === 'string') return fail(latest, true)
            if (latest.configuration !== initial.configuration) return fail('configChanged', true)
            plan = latest
            if (facade !== undefined) {
              const input = facade.state.getSnapshot()
              if (!editable(input)) return fail('sessionUnavailable', true)
              if (expectedDraft !== undefined && !sameDraft(expectedDraft, draftToken(input))) {
                remember(binding, selection, latest, draftToken(input))
                return { status: 'confirm-replace', reason: 'draftChanged', categoryApplied: true }
              }
            } else if (expectedDraft !== undefined) return fail('promptFailed', true)
            return undefined
          }
          const afterMove = recheck()
          if (afterMove !== undefined) return afterMove
          const remote = dependencies.getPresetRemote()
          if (remote === undefined || typeof remote.select !== 'function') return fail('presetUnavailable', true)
          let selected: Awaited<ReturnType<BlankCategoryPresetRemote['select']>>
          try {
            selected = await remote.select(binding.sessionId, plan.preset!)
          } catch {
            if (!current()) return cancelled(true)
            return fail('presetFailed', true)
          }
          const afterPreset = recheck()
          if (afterPreset !== undefined) return afterPreset
          if (!selected.ok || selected.value !== plan.preset) return fail('presetFailed', true)
          if (plan.prompt !== undefined) {
            // No await between the final token check and the synchronous guarded write.
            try {
              const initialized = dependencies.input!.requestDraftInitialization(binding, {
                prompt: plan.prompt,
                whenDraftExists: 'replace',
              })
              if (initialized !== 'applied') return fail('promptFailed', true)
            } catch {
              return fail('promptFailed', true)
            }
          }
          return { status: 'applied', categoryApplied: true }
        },
      )
    } catch {
      confirmation = undefined
      return current()
        ? fail(categoryApplied ? 'applyFailed' : 'sessionUnavailable', categoryApplied)
        : cancelled(categoryApplied)
    } finally {
      if (!current()) confirmation = undefined
      busy = false
    }
  }
}
