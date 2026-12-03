import * as React from 'react'
import { Button, IconChevronDownOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { OrganizationClientController, OrganizationClientState } from '../../session-organization/types.ts'
import {
  BlankCategoryDialog,
  type BlankCategoryApplyResult,
  type BlankCategorySelection,
} from './BlankCategoryDialog.tsx'
import type { BlankCategoryTranslate } from './blank-category-locale.ts'
import { BlankCategoryHeroContext } from './blank-category-hero.tsx'
import { organizationAssignments } from './model.ts'
import type { OrganizationPresetsController } from './presets-controller.ts'
import css from './blank-category-entry.module.css'

/** Public Workspace projection consumed by this view; no cwd or private navigation state. */
export interface BlankCategoryWorkspaces {
  readonly items: readonly { readonly workspaceId: string; readonly sessionIds: readonly string[] }[]
  readonly phase: string
  readonly state: string
  readonly archivedSessionIds: readonly string[]
}

export interface BlankCategoryIntent {
  readonly current: () => boolean
  readonly signal: AbortSignal
}
export type BlankCategoryApply = (selection: BlankCategorySelection) => Promise<BlankCategoryApplyResult>
export type BlankCategoryEntryProps = Pick<
  PropsRuntime<'conversation.input.dock'>,
  'sessionId' | 'useSession' | 'useWorkspaces'
> & {
  readonly controller: OrganizationClientController
  readonly presets: OrganizationPresetsController
  readonly createApply: (workspaceId: string, sessionId: string, intent: BlankCategoryIntent) => BlankCategoryApply
  readonly t: BlankCategoryTranslate
  readonly lifecycle?: { readonly getSnapshot: () => number; readonly subscribe: (listener: () => void) => () => void }
  readonly visible?: boolean
}

const EMPTY: OrganizationClientState = Object.freeze({ status: 'loading', pending: false })
const STABLE_LIFECYCLE = { getSnapshot: () => 0, subscribe: (_listener: () => void) => () => {} }
interface DialogIntent {
  readonly scope: object
  readonly abort: AbortController
  readonly apply: BlankCategoryApply
}

/** One native blank, not a cwd reservation or an independently remembered workspace choice. */
export function BlankCategoryEntry({
  sessionId,
  useSession,
  useWorkspaces,
  controller,
  presets,
  createApply,
  t,
  lifecycle = STABLE_LIFECYCLE,
  visible = true,
}: BlankCategoryEntryProps) {
  const lifecycleRevision = React.useSyncExternalStore(
    lifecycle.subscribe,
    lifecycle.getSnapshot,
    lifecycle.getSnapshot,
  )
  const hero = React.useContext(BlankCategoryHeroContext)
  const session = useSession((value) => value)
  const workspaces = useWorkspaces((value: BlankCategoryWorkspaces) => value)
  const workspace = workspaces.items.find((item) => item.sessionIds.includes(sessionId))
  const workspaceId = workspace?.workspaceId
  const eligible =
    hero &&
    visible &&
    session.sessionId === sessionId &&
    session.openState === 'open' &&
    session.blank &&
    !session.removed &&
    !session.subagent &&
    !session.running &&
    !session.promptAttempted &&
    !session.awaitingFirstTurn &&
    session.pendingSubmissions.length === 0 &&
    workspaces.phase === 'ready' &&
    workspaces.state !== 'error' &&
    !workspaces.archivedSessionIds.includes(sessionId) &&
    workspaceId !== undefined
  const scope = React.useMemo(
    () => ({}),
    [eligible, sessionId, workspaceId, controller, createApply, lifecycleRevision],
  )
  const live = React.useRef({ eligible, scope })
  live.current = { eligible, scope }
  const activeDialog = React.useRef<DialogIntent | null>(null)
  const [dialog, setDialog] = React.useState<DialogIntent | null>(null)
  const subscribe = React.useCallback(
    (listener: () => void) =>
      eligible && workspaceId !== undefined ? controller.subscribe(workspaceId, listener) : () => {},
    [controller, eligible, workspaceId],
  )
  const getSnapshot = React.useCallback(
    () => (eligible && workspaceId !== undefined ? controller.getSnapshot(workspaceId) : EMPTY),
    [controller, eligible, workspaceId],
  )
  const state = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const presetState = React.useSyncExternalStore(presets.subscribe, presets.getSnapshot, presets.getSnapshot)
  React.useEffect(() => {
    if (!eligible || workspaceId === undefined) return
    const lease = controller.retain(workspaceId)
    return () => lease.dispose()
  }, [controller, eligible, workspaceId, lifecycleRevision])
  React.useLayoutEffect(() => {
    return () => {
      const owned = activeDialog.current
      if (owned?.scope === scope) {
        owned.abort.abort()
        activeDialog.current = null
      }
    }
  }, [scope])
  const showing = dialog !== null && dialog.scope === scope && eligible
  React.useEffect(() => {
    if (!showing) return
    const lease = presets.retain()
    return () => lease.dispose()
  }, [presets, showing, scope])
  const close = React.useCallback(() => {
    activeDialog.current?.abort.abort()
    activeDialog.current = null
    setDialog(null)
  }, [])
  const snapshot = state.snapshot
  const enabled = snapshot?.classificationEnabled !== false
  const ready = state.status === 'ready' && snapshot !== undefined && enabled
  // Removing a workspace or switching its classification off closes only this owned dialog.
  React.useLayoutEffect(() => {
    if (showing && (snapshot === undefined || !enabled)) close()
  }, [close, enabled, showing, snapshot])
  const open = () => {
    if (!live.current.eligible || live.current.scope !== scope || !ready || workspaceId === undefined) return
    if (activeDialog.current?.scope === scope) return
    const abort = new AbortController()
    const current = () =>
      !abort.signal.aborted &&
      live.current.eligible &&
      live.current.scope === scope &&
      activeDialog.current?.abort === abort
    const next: DialogIntent = {
      scope,
      abort,
      apply: createApply(workspaceId, sessionId, { current, signal: abort.signal }),
    }
    activeDialog.current = next
    setDialog(next)
  }
  if (!eligible) return null
  const assignedId = organizationAssignments(snapshot).get(sessionId)?.taskSetId ?? null
  const category = snapshot?.taskSets.find((item) => item.id === assignedId)
  const caption = category?.name ?? t('unspecified')
  const failed = state.status !== 'ready' && state.status !== 'loading'
  return (
    <div className={css.row} data-dev-kit-blank-category="">
      <Button
        size="sm"
        variant="ghost"
        className={css.trigger}
        aria-label={t('caption', { name: caption })}
        aria-haspopup="dialog"
        aria-expanded={showing}
        disabled={!ready || state.pending}
        onClick={open}
      >
        <span className={css.caption}>{t('caption', { name: caption })}</span>
        <IconChevronDownOutlineRegular size={12} aria-hidden="true" />
      </Button>
      {state.status === 'loading' && (
        <span className={css.hint} role="status">
          {t('loading')}
        </span>
      )}
      {failed && (
        <>
          <span className={css.hint} role="alert">
            {t('readFailed')}
          </span>
          <Button size="sm" variant="ghost" onClick={() => void controller.refresh(workspaceId!)}>
            {t('retry')}
          </Button>
        </>
      )}
      {!enabled && <span className={css.hint}>{t('classificationOff')}</span>}
      {showing && snapshot !== undefined && enabled && (
        <BlankCategoryDialog
          key={sessionId + ':' + workspaceId}
          snapshot={snapshot}
          currentTaskSetId={assignedId}
          presets={presetState}
          onRetryPresets={() => void presets.refresh()}
          categoryReadFailed={failed}
          onRetryCategories={() => controller.refresh(workspaceId!)}
          onApply={dialog.apply}
          onClose={close}
          t={t}
        />
      )}
    </div>
  )
}
