import * as React from 'react'
import { Button, IconListPenOutlineRegular, Modal, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { OrganizationBatchJobDTO, OrganizationBatchItemDTO } from '../../session-organization/batch-types.ts'
import type { OrganizationCatalogController } from './catalog-controller.ts'
import type { OrganizationBatchClientState, OrganizationBatchController } from './batch-controller.ts'
import type { OrganizationBatchLocaleKey, OrganizationBatchTranslate } from './batch-locale.ts'
import css from './batch.module.css'

export interface OrganizationBatchPanelProps {
  /** Stable native WorkspaceId supplied by the parent, never derived from cwd. */
  readonly workspaceId: string
  readonly controller: OrganizationBatchController
  /** Retained for registration compatibility; model policy belongs to DevKit settings. */
  readonly catalog?: OrganizationCatalogController
  readonly active?: boolean
  readonly wide?: boolean
  readonly unclassified?: number
  /** Exact eligible native root Sessions, independent of search and display filters. */
  readonly sessionIds: readonly string[]
  /**
   * The caller already named these Sessions, so a category they carry is not a reason
   * to skip them: this is a single-Session reclassify rather than a Workspace sweep.
   */
  readonly reclassify?: boolean
  /** Controlled mode: the caller owns the trigger and the panel only renders the dialog. */
  readonly open?: boolean
  readonly onOpenChange?: (open: boolean) => void
  /** Refresh the owned classification list only after the Host acknowledges application. */
  readonly onApplied?: (() => void) | undefined
  readonly t: OrganizationBatchTranslate
}
export function organizationBatchMessage(state: OrganizationBatchClientState): OrganizationBatchLocaleKey | undefined {
  if (state.error === 'conflict') return 'conflict'
  if (state.error === 'cancelled') return 'dropped'
  if (state.status === 'loading') return 'loading'
  if (state.status === 'unavailable') return 'unavailable'
  if (state.status === 'invalid') return 'invalid'
  if (state.status === 'failed') return 'failed'
  if (state.capabilities?.available === false) return 'modelUnavailable'
  return undefined
}
function useBatch(controller: OrganizationBatchController, workspaceId: string) {
  const subscribe = React.useCallback(
    (notify: () => void) => controller.subscribe(workspaceId, notify),
    [controller, workspaceId],
  )
  const read = React.useCallback(() => controller.getSnapshot(workspaceId), [controller, workspaceId])
  return React.useSyncExternalStore(subscribe, read, read)
}
/** Safe codes already present in the DTO, grouped without any provider text. */
export function organizationBatchFailures(job: OrganizationBatchJobDTO) {
  const groups = new Map<
    string,
    { stage?: OrganizationBatchItemDTO['stage']; code?: OrganizationBatchItemDTO['code']; count: number }
  >()
  for (const item of job.items) {
    if (item.status !== 'failed') continue
    const key = JSON.stringify([item.stage ?? null, item.code ?? null])
    const group = groups.get(key)
    if (group) group.count++
    else groups.set(key, { stage: item.stage, code: item.code, count: 1 })
  }
  return [...groups.values()].sort((a, b) => b.count - a.count)
}
/** Counts describe suggestions until application, then actual named-category moves. */
function BatchFacts({ job, t }: { job: OrganizationBatchJobDTO; t: OrganizationBatchTranslate }) {
  const applied = job.phase === 'applied'
  const categorized = applied
    ? job.items.filter((item) => item.status === 'applied' && item.taskSetId != null).length
    : (job.proposalCount ?? 0)
  const notNeeded = job.items.filter(
    (item) => item.status === 'unchanged' || (item.status === 'skipped' && item.code === 'keep'),
  ).length
  const done = job.counts.total - job.counts.pending - job.counts.active
  const categories = new Map<string, number>()
  for (const item of job.items) {
    if (
      (item.status === 'proposed' || (applied && item.status === 'applied' && item.taskSetId != null)) &&
      item.taskSetName
    )
      categories.set(item.taskSetName, (categories.get(item.taskSetName) ?? 0) + 1)
  }
  return (
    <>
      <progress className={css.progress} aria-label={t('progress')} value={done} max={job.counts.total || 1} />
      <p className={css.counts}>
        <span>
          {t(applied ? 'applied' : 'proposed')} <strong>{categorized}</strong>
        </span>
        <span>
          {t('notNeeded')} <strong>{notNeeded}</strong>
        </span>
        <span data-failed={job.counts.failed > 0 ? '' : undefined}>
          {t('failedCount')} <strong>{job.counts.failed}</strong>
        </span>
      </p>
      {categories.size > 0 && (
        <details>
          <summary>{t('results')}</summary>
          <ul className={css.results}>
            {[...categories].map(([name, count]) => (
              <li key={name}>
                {name}: {count}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  )
}
interface BatchInteraction {
  jobId?: string | undefined
  operation?: Promise<unknown> | undefined
  dismiss?: boolean
  uncertain?: boolean
}
/** One open interaction owns one run. Historical jobs never become its result. */
export function BatchPanel({
  workspaceId,
  controller,
  active = true,
  wide = true,
  unclassified,
  sessionIds,
  reclassify = false,
  open: controlledOpen,
  onOpenChange,
  onApplied,
  t,
}: OrganizationBatchPanelProps) {
  const state = useBatch(controller, workspaceId)
  const [openScope, setOpenScope] = React.useState<{ workspaceId: string; controller: OrganizationBatchController }>()
  const [runId, setRunId] = React.useState<string>()
  const uncontrolled = openScope?.workspaceId === workspaceId && openScope?.controller === controller
  const controlled = controlledOpen !== undefined
  const open = controlled ? controlledOpen === true : uncontrolled
  const enabled = active && wide && !!workspaceId
  const scope = React.useRef(0)
  const interactionRef = React.useRef<BatchInteraction>()
  const previousScope = React.useRef({ workspaceId, controller })
  const close = () => {
    scope.current++
    setRunId(undefined)
    setOpenScope(undefined)
    onOpenChange?.(false)
  }
  React.useEffect(() => {
    if (previousScope.current.workspaceId !== workspaceId || previousScope.current.controller !== controller) {
      scope.current++
      setRunId(undefined)
      setOpenScope(undefined)
      onOpenChange?.(false)
    }
    previousScope.current = { workspaceId, controller }
  }, [workspaceId, controller])
  React.useEffect(() => {
    scope.current++
    setRunId(undefined)
    if (!open || !enabled) {
      if (!enabled && open) {
        setOpenScope(undefined)
        onOpenChange?.(false)
      }
      return
    }
    const interaction: BatchInteraction = {}
    interactionRef.current = interaction
    const lease = controller.retain(workspaceId, true)
    return () => {
      scope.current++
      if (interactionRef.current === interaction) interactionRef.current = undefined
      // Pagehide/reload or a different view must not cancel a recoverable run.
      // Its exact receipt survives in this browser; only X/Cancel discards it.
      if ((lease.persistent === true && !interaction.dismiss) || (!interaction.operation && !interaction.jobId))
        return lease.dispose()
      // An explicit dismissal outlives the view even with a readable receipt.
      // Keep admission until its exact identity is known, then discard it; an
      // unreadable receipt uses the same fallback to avoid orphaning its preview.
      void (async () => {
        try {
          await interaction.operation
          const job = controller.getSnapshot(workspaceId).jobs.find((entry) => entry.jobId === interaction.jobId)
          if (
            (interaction.dismiss || lease.persistent !== true) &&
            job?.preview === true &&
            job.phase === 'preview' &&
            (job.state === 'running' || job.state === 'completed')
          )
            await controller.cancel(workspaceId, job.jobId)
        } finally {
          lease.dispose()
        }
      })()
    }
  }, [open, enabled, controller, workspaceId])
  React.useEffect(() => {
    const interaction = interactionRef.current
    if (!open || !enabled || !interaction || interaction.operation) return
    if (state.status === 'ready' && !state.pending && state.ownedJobId) {
      interaction.jobId = state.ownedJobId
      interaction.uncertain = false
      setRunId(state.ownedJobId)
    } else if (state.ownedAttempt && !interaction.jobId) {
      interaction.uncertain = true
    } else if (!state.ownedAttempt) {
      interaction.uncertain = false
    }
  }, [open, enabled, controller, workspaceId, state.status, state.pending, state.ownedJobId, state.ownedAttempt])
  const job = state.jobs.find((entry) => entry.jobId === runId)
  const ready = state.status === 'ready' && !state.pending
  const running = job?.state === 'running'
  const canStart =
    ready &&
    !state.jobs.some((entry) => entry.state === 'running') &&
    sessionIds.length > 0 &&
    state.capabilities?.available !== false &&
    interactionRef.current?.uncertain !== true
  const message =
    organizationBatchMessage(state) ??
    (interactionRef.current?.uncertain && !state.pending ? 'unknownOutcome' : undefined)
  const discard = async (interaction: BatchInteraction, generation: number) => {
    if (interaction.uncertain) return
    const currentJob = controller.getSnapshot(workspaceId).jobs.find((entry) => entry.jobId === interaction.jobId)
    if (
      !currentJob ||
      currentJob.phase === 'applied' ||
      (currentJob.state !== 'running' && currentJob.state !== 'completed')
    ) {
      if (scope.current === generation) close()
      return
    }
    const operation = controller.cancel(workspaceId, currentJob.jobId)
    interaction.operation = operation
    const success = await operation
    if (interaction.operation === operation) interaction.operation = undefined
    interaction.dismiss = false
    if (success && scope.current === generation) close()
  }
  const start = async () => {
    const interaction = interactionRef.current
    if (!canStart || !interaction) return
    const generation = scope.current
    interaction.uncertain = true
    const operation = controller.startPreview(
      workspaceId,
      sessionIds,
      reclassify === true ? { reclassify: true } : undefined,
    )
    interaction.operation = operation
    const jobId = await operation
    if (jobId) {
      interaction.jobId = jobId
      interaction.uncertain = false
    }
    if (interaction.operation === operation) interaction.operation = undefined
    if (scope.current !== generation) return
    if (!jobId) {
      interaction.uncertain = controller.getSnapshot(workspaceId).error !== 'not-found'
      if (interaction.dismiss && !interaction.uncertain) close()
      interaction.dismiss = false
      return
    }
    if (interaction.dismiss) await discard(interaction, generation)
    else setRunId(jobId)
  }
  const apply = async () => {
    const interaction = interactionRef.current
    if (!job || !ready || !interaction) return
    const generation = scope.current
    const operation = controller.apply(workspaceId, job.jobId)
    interaction.operation = operation
    const success = await operation
    if (interaction.operation === operation) interaction.operation = undefined
    interaction.dismiss = false
    if (success && scope.current === generation) {
      onApplied?.()
      if (scope.current === generation) close()
    }
  }
  const cancel = async () => {
    const interaction = interactionRef.current
    if (!interaction) return
    if (interaction.operation) {
      interaction.dismiss = true
      return
    }
    await discard(interaction, scope.current)
  }
  const retryable =
    job?.items.filter((item) => item.status === 'failed' && item.retryable).map((item) => item.sessionId) ?? []
  const retry = async () => {
    const interaction = interactionRef.current
    if (!job || !ready || !retryable.length || !interaction) return
    const generation = scope.current
    interaction.uncertain = true
    const operation = controller.retryPreview(workspaceId, job.jobId, retryable)
    interaction.operation = operation
    const jobId = await operation
    if (jobId) {
      interaction.jobId = jobId
      interaction.uncertain = false
    }
    if (interaction.operation === operation) interaction.operation = undefined
    if (scope.current !== generation) return
    if (!jobId) {
      interaction.uncertain = controller.getSnapshot(workspaceId).error !== 'not-found'
      if (interaction.dismiss && !interaction.uncertain) close()
      interaction.dismiss = false
      return
    }
    if (interaction.dismiss) await discard(interaction, generation)
    else setRunId(jobId)
  }
  const finished = job !== undefined && !running
  const applicable = job?.preview === true && job.phase === 'preview' && job.state === 'completed'
  return (
    <>
      {!controlled && unclassified !== 0 && (
        <Tooltip label={t(workspaceId ? 'open' : 'noWorkspace')} portal>
          <Button
            size="sm"
            icon={<IconListPenOutlineRegular size={14} />}
            disabled={!enabled}
            onClick={() => setOpenScope({ workspaceId, controller })}
            aria-label={t('open')}
            aria-expanded={open}
          >
            {unclassified === undefined ? null : <span className={css.triggerCount}>{unclassified}</span>}
          </Button>
        </Tooltip>
      )}
      <Modal
        open={open && enabled}
        title={t('title')}
        closeLabel={t('close')}
        onClose={() => void cancel()}
        contentClassName={css.content}
        footer={
          finished ? (
            <>
              {retryable.length > 0 && job.phase === 'preview' && (
                <Button
                  size="sm"
                  disabled={
                    !ready || state.capabilities?.available === false || interactionRef.current?.uncertain === true
                  }
                  onClick={() => void retry()}
                >
                  {t(state.pending === 'retry' ? 'retrying' : 'retryFailed')}
                </Button>
              )}
              <Button size="sm" disabled={!ready} onClick={() => void cancel()}>
                {t(state.pending === 'cancel' ? 'cancelling' : 'cancel')}
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={!ready || !applicable || interactionRef.current?.uncertain === true}
                onClick={() => void apply()}
              >
                {t(state.pending === 'apply' ? 'applying' : 'apply')}
              </Button>
            </>
          ) : running ? (
            <Button size="sm" disabled={!ready} onClick={() => void cancel()}>
              {t(state.pending === 'cancel' ? 'cancelling' : 'cancel')}
            </Button>
          ) : (
            <Button size="sm" variant="primary" disabled={!canStart} onClick={() => void start()}>
              {t(state.pending === 'start' ? 'starting' : 'start')}
            </Button>
          )
        }
      >
        <div className={css.panel}>
          {message && (
            <p className={css.notice} role="status">
              {t(message)}
            </p>
          )}
          {(state.status === 'failed' || state.status === 'invalid' || state.status === 'unavailable') &&
            !state.pending && (
              <Button size="sm" onClick={() => controller.refresh(workspaceId, runId)}>
                {t('retryRequest')}
              </Button>
            )}
          {job && <BatchFacts job={job} t={t} />}
        </div>
      </Modal>
    </>
  )
}
