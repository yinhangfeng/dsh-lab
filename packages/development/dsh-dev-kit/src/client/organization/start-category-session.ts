import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionInputResolver } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { OrganizationClientController } from '../../session-organization/types.ts'
import { entryOutcome, type EntryTemplate, type EntryTemplateOutcome } from './entry-template.ts'
import { connectEntrySession } from './connect-entry-session.ts'
import { organizationRequestId } from './controller.ts'

export interface CategorySessionDependencies {
  readonly workspace: Pick<UiWorkspace, 'connectWorkspace' | 'openSession'>
  readonly organization: OrganizationClientController
  readonly sessions: Pick<ISessions, 'using'> | undefined
  readonly input: SessionInputResolver | undefined
  /** The originating view and creation intent must still own this result after each await. */
  readonly current: () => boolean
  /** Cancel the retained binding's own readiness waiter without cancelling the Host Session. */
  readonly signal?: AbortSignal
}

/**
 * File the exact created OR reused blank before publishing navigation. A cwd reservation
 * cannot identify this Session: reuse emits no session/created, and another browser or
 * Workspace at the same path can consume it. The ordinary move's durable acknowledgement
 * and assignment fence protect the manual choice from late automatic classification.
 */
export async function startCategorySession(
  dependencies: CategorySessionDependencies,
  workspaceId: string,
  taskSetId: string,
  template?: EntryTemplate,
): Promise<EntryTemplateOutcome | undefined> {
  const { workspace, organization, current } = dependencies
  const ready = () => {
    const state = organization.getSnapshot(workspaceId)
    return (
      current() &&
      state.status === 'ready' &&
      !state.pending &&
      state.snapshot?.classificationEnabled !== false &&
      state.snapshot?.taskSets.some((group) => group.id === taskSetId) === true
    )
  }
  if (!ready()) return current() ? 'category-failed' : 'cancelled'
  try {
    const { sessionId, presetFallback } = await connectEntrySession(
      workspace,
      workspaceId as Parameters<UiWorkspace['connectWorkspace']>[0],
      template?.agentPreset,
      current,
    )
    if (!ready()) return current() ? 'category-failed' : 'cancelled'
    const assignment = organization
      .getSnapshot(workspaceId)
      .snapshot?.assignments.find((row) => row.sessionId === sessionId)
    const accepted = await organization.mutate({
      action: 'move',
      requestId: organizationRequestId(),
      workspaceId,
      sessionId,
      taskSetId,
      expectedAssignmentRevision: assignment?.revision ?? 0,
    })
    if (!current()) return 'cancelled'
    // Never open an unfiled Session after a rejected write or an unrelated success body.
    const stillFiled = () => {
      const confirmed = organization
        .getSnapshot(workspaceId)
        .snapshot?.assignments.find((row) => row.sessionId === sessionId)
      return (
        ready() &&
        confirmed?.taskSetId === taskSetId &&
        confirmed.source === 'manual' &&
        confirmed.revision === (assignment?.revision ?? 0) + 1
      )
    }
    if (!accepted || !stillFiled()) return 'category-failed'

    const open = () => {
      if (stillFiled()) workspace.openSession(sessionId)
    }
    const prompt = template?.prompt
    if (prompt === undefined) {
      open()
      return entryOutcome(undefined, presetFallback)
    }
    const { sessions, input } = dependencies
    if (!sessions || !input) {
      open()
      return entryOutcome('failed', presetFallback)
    }
    try {
      // `using` returns the callback value directly, not a RemoteResult envelope. Keep
      // its exact generation retained until navigation has acquired its own reference.
      return await sessions.using(
        sessionId,
        { source: 'workspaceOperation', ...(dependencies.signal === undefined ? {} : { signal: dependencies.signal }) },
        async (reference) => {
          await reference.ready
          if (!current()) return 'cancelled' as const
          if (!stillFiled()) return 'category-failed' as const
          const result = input.requestDraftInitialization(reference.binding, {
            prompt,
            whenDraftExists: 'keep',
          })
          open()
          return entryOutcome(
            result === 'applied' ? 'applied' : result === 'preserved' ? 'kept' : 'failed',
            presetFallback,
          )
        },
      )
    } catch {
      if (!current()) return 'cancelled'
      if (!stillFiled()) return 'category-failed'
      open()
      return entryOutcome('failed', presetFallback)
    }
  } catch {
    // Creation/assignment failure is not permission to start an unclassified Session.
    return current() ? 'category-failed' : 'cancelled'
  }
}
