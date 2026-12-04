import * as React from 'react'
import clsx from 'clsx'
import {
  Button,
  IconChevronDownOutlineRegular,
  IconLayersOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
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
  /** `options` shares the hero's Workspace row; `row` is the narrow-screen accessory line. */
  readonly presentation?: BlankCategoryPlacement
}
export type BlankCategoryPlacement = 'row' | 'options'
/** Narrow layouts keep the accessory on its own line instead of squeezing the hero row. */
export const BLANK_CATEGORY_NARROW_VIEWPORT = '(max-width: 767px)'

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
  presentation = 'row',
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
  const loading = state.status === 'loading'
  const failed = state.status !== 'ready' && !loading
  const disabled = !enabled || loading || state.pending
  // No inline copy: the icon plus value stay quiet, and the tooltip explains a blocked or failed read.
  const tooltip = !enabled ? t('classificationOff') : failed ? t('readFailedRetry') : loading ? t('loading') : caption
  const trigger = (
    <Button
      size="sm"
      variant="ghost"
      className={css.trigger}
      aria-label={t('caption', { name: caption })}
      aria-haspopup={ready ? 'dialog' : undefined}
      aria-expanded={ready ? showing : undefined}
      disabled={disabled}
      onClick={failed ? () => void controller.refresh(workspaceId!) : open}
    >
      <IconLayersOutlineRegular size={14} className={css.icon} aria-hidden="true" />
      <span className={css.value}>{caption}</span>
      <IconChevronDownOutlineRegular size={12} aria-hidden="true" />
    </Button>
  )
  return (
    <div
      className={clsx(css.row, presentation === 'options' && css.inline)}
      data-dev-kit-blank-category=""
      data-presentation={presentation}
    >
      {/* A disabled button swallows pointer events, so the bubble anchors the wrapping span instead. */}
      <Tooltip label={tooltip} side="bottom" align={presentation === 'options' ? 'end' : 'center'} delayMs={400} portal>
        {disabled ? <span className={css.anchor}>{trigger}</span> : trigger}
      </Tooltip>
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

const subscribeViewport = (listener: () => void) => {
  const query = typeof window === 'undefined' ? undefined : window.matchMedia?.(BLANK_CATEGORY_NARROW_VIEWPORT)
  if (query === undefined) return () => {}
  query.addEventListener('change', listener)
  return () => query.removeEventListener('change', listener)
}
const narrowViewport = () =>
  typeof window === 'undefined' ? false : (window.matchMedia?.(BLANK_CATEGORY_NARROW_VIEWPORT)?.matches ?? false)

/** Reads the same breakpoint the CSS uses; an absent matchMedia keeps the wide layout. */
export function useNarrowViewport(): boolean {
  return React.useSyncExternalStore(subscribeViewport, narrowViewport, () => false)
}

/**
 * One accessory, two public seats: the hero's Workspace row on wide screens and the accessory
 * line above the composer on narrow ones. Exactly one of them renders, so only one dialog owner,
 * one lease and one poll lifetime can exist.
 */
export function BlankCategorySlot(props: BlankCategoryEntryProps & { readonly placement: BlankCategoryPlacement }) {
  const narrow = useNarrowViewport()
  if ((props.placement === 'row') !== narrow) return null
  return <BlankCategoryEntry {...props} presentation={props.placement} />
}
