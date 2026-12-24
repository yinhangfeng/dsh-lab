/**
 * The frame-wide handoff dialog: one requirement field, one generator pane, one
 * destination.
 *
 * It is a pure component on purpose. The entry owns the side conversation, the
 * fork, the delivery and the archival; this file only reads props and reports
 * intent. Nothing is delivered until **Hand off** is pressed, and a failed
 * delivery keeps the dialog open with its text intact so the reader can retry.
 */
import * as React from 'react'
import { Button, Input, Modal, SegmentedTabs, type SegmentedTab } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  HANDOFF_LIMITS,
  NO_TARGETS,
  byteLength,
  requirementReady,
  withinBytes,
  type HandoffDelivery,
  type HandoffExit,
  type HandoffPhase,
  type HandoffTarget,
} from './model.ts'
import type { LocaleKey } from '../locale.ts'
import css from './handoff.module.css'

/** Localized copy, with parameters for the two counted messages. */
export type HandoffTranslate = (key: LocaleKey, params?: Record<string, string | number>) => string

export interface HandoffConfirmInput {
  readonly requirement: string
  readonly text: string
  readonly exit: HandoffExit
  readonly delivery: HandoffDelivery
  readonly targetId: string | null
}

export interface HandoffDialogProps {
  readonly t: HandoffTranslate
  /** The generator's state; `text` is the live output while it writes. */
  readonly phase: HandoffPhase
  readonly exit: HandoffExit
  readonly delivery: HandoffDelivery
  /** Selectable Sessions, already filtered and ranked by the entry. */
  readonly targets?: readonly HandoffTarget[] | undefined
  readonly targetId: string | null
  /** Composer text captured when the dialog opened. */
  readonly initialRequirement: string
  /** Localized reason the source cannot hand off at all, when it cannot. */
  readonly blocked?: string | undefined
  /** Localized outcome of the last failed delivery. */
  readonly error?: string | undefined
  readonly delivering: boolean
  readonly onExit: (exit: HandoffExit) => void
  readonly onDelivery: (delivery: HandoffDelivery) => void
  readonly onTarget: (id: string) => void
  /** One action: a first draft, or another pass from the current context. */
  readonly onGenerate: (requirement: string) => void
  readonly onStop: () => void
  readonly onConfirm: (input: HandoffConfirmInput) => void
  readonly onClose: () => void
}

const EXIT_LABELS = {
  new: 'handoffExitNew',
  existing: 'handoffExitExisting',
  fork: 'handoffExitFork',
} as const satisfies Record<HandoffExit, LocaleKey>

/** The same three exits when the dialog is a phone width: the long labels wrap. */
const EXIT_LABELS_NARROW = {
  new: 'handoffExitNewShort',
  existing: 'handoffExitExistingShort',
  fork: 'handoffExitForkShort',
} as const satisfies Record<HandoffExit, LocaleKey>

const NARROW_QUERY = '(max-width: 520px)'

/** Tracks a phone-width viewport; jsdom has no matchMedia, so it degrades to wide. */
function useNarrow(): boolean {
  const [narrow, setNarrow] = React.useState(
    () => typeof window !== 'undefined' && (window.matchMedia?.(NARROW_QUERY).matches ?? false),
  )
  React.useEffect(() => {
    const query = window.matchMedia?.(NARROW_QUERY)
    if (!query) return
    const sync = () => setNarrow(query.matches)
    sync()
    query.addEventListener('change', sync)
    return () => query.removeEventListener('change', sync)
  }, [])
  return narrow
}

/** The Workspace and category, minus whatever the row already says as its title. */
function targetHint(row: HandoffTarget): readonly string[] {
  const parts = [row.category, row.workspace].filter(
    (part): part is string => part !== undefined && part !== '' && part !== row.title,
  )
  return parts
}

export function HandoffDialog({
  t,
  phase,
  exit,
  delivery,
  targets = NO_TARGETS,
  targetId,
  initialRequirement,
  blocked,
  error,
  delivering,
  onExit,
  onDelivery,
  onTarget,
  onGenerate,
  onStop,
  onConfirm,
  onClose,
}: HandoffDialogProps) {
  const id = React.useId()
  const narrow = useNarrow()
  const [requirement, setRequirement] = React.useState(initialRequirement)
  const [result, setResult] = React.useState('')
  const [query, setQuery] = React.useState('')
  const live = React.useRef(true)
  React.useEffect(
    () => () => {
      live.current = false
    },
    [],
  )
  // The generator's output is the editable text until the reader changes it: the
  // effect keys on the text itself, so a keystroke never gets overwritten.
  const generated = phase.kind === 'generated' || phase.kind === 'failed' ? phase.text : undefined
  React.useEffect(() => {
    if (generated !== undefined) setResult(generated)
  }, [generated])

  const generating = phase.kind === 'generating'
  // A brief on a long Session can take a minute or two; a bare "writing" reads as
  // stuck, so the count is on screen from the first second.
  const [elapsed, setElapsed] = React.useState(0)
  React.useEffect(() => {
    if (!generating) {
      setElapsed(0)
      return
    }
    const started = Date.now()
    setElapsed(0)
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000)
    return () => clearInterval(timer)
  }, [generating])
  const busy = generating || delivering
  const needsBrief = exit !== 'fork'
  const brief = needsBrief ? result.trim() : requirement.trim()
  const tooLong = needsBrief && !withinBytes(brief)
  const visibleTargets = React.useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (needle === '') return targets
    return targets.filter((row) =>
      `${row.title} ${row.workspace ?? ''} ${row.category ?? ''}`.toLowerCase().includes(needle),
    )
  }, [query, targets])
  const chosen = targets.find((row) => row.id === targetId)
  const canConfirm =
    !busy &&
    blocked === undefined &&
    brief !== '' &&
    !tooLong &&
    (exit !== 'existing' || chosen !== undefined) &&
    (exit !== 'fork' || requirementReady(requirement))
  const canGenerate = !busy && blocked === undefined && requirementReady(requirement)
  const labels = narrow ? EXIT_LABELS_NARROW : EXIT_LABELS
  const exitItems: readonly [SegmentedTab<HandoffExit>, ...SegmentedTab<HandoffExit>[]] = [
    { value: 'new', id: `${id}-exit-new`, panelId: `${id}-panel-new`, label: t(labels.new) },
    { value: 'existing', id: `${id}-exit-existing`, panelId: `${id}-panel-existing`, label: t(labels.existing) },
    { value: 'fork', id: `${id}-exit-fork`, panelId: `${id}-panel-fork`, label: t(labels.fork) },
  ]
  const close = () => {
    if (delivering) return
    onClose()
  }

  return (
    <Modal
      open
      title={t('handoffTitle')}
      closeLabel={t('handoffClose')}
      onClose={close}
      className={css.dialog}
      contentClassName={css.content}
      footer={
        <>
          <Button onClick={close} disabled={delivering}>
            {t('cancel')}
          </Button>
          <Button
            variant="primary"
            disabled={!canConfirm}
            onClick={() =>
              onConfirm({
                requirement: requirement.trim(),
                text: brief,
                exit,
                delivery,
                targetId: exit === 'existing' ? targetId : null,
              })
            }
          >
            {t(delivering ? 'handoffDelivering' : 'handoffConfirm')}
          </Button>
        </>
      }
    >
      <div className={css.body}>
        <SegmentedTabs size="sm" label={t('handoffExit')} value={exit} onChange={onExit} items={exitItems} />

        {blocked !== undefined && (
          <p className={css.error} role="alert">
            {blocked}
          </p>
        )}

        <div className={css.field}>
          <label className={css.label} htmlFor={`${id}-requirement`}>
            {t('handoffRequirement')}
          </label>
          <textarea
            id={`${id}-requirement`}
            className={css.textarea}
            rows={3}
            value={requirement}
            disabled={blocked !== undefined || delivering}
            data-modal-autofocus={exit === 'fork' ? '' : undefined}
            placeholder={t('handoffRequirementPlaceholder')}
            onChange={(event) => setRequirement(event.currentTarget.value)}
          />
        </div>

        {needsBrief && (
          <div className={css.field}>
            <div className={css.resultHead}>
              <span className={css.label}>{t('handoffResult')}</span>
              <span className={css.meta}>
                {generating ? (
                  t('handoffGenerating', { seconds: elapsed })
                ) : (
                  <>
                    {byteLength(result)} / {HANDOFF_LIMITS.textBytes} B
                  </>
                )}
              </span>
            </div>
            <textarea
              className={css.textarea}
              rows={9}
              value={generating ? (phase as { text: string }).text : result}
              readOnly={generating}
              aria-label={t('handoffResult')}
              placeholder={t('handoffResultHint')}
              onChange={(event) => setResult(event.currentTarget.value)}
            />
            <div className={css.actions}>
              {generating ? (
                <Button size="sm" variant="outline" onClick={onStop}>
                  {t('handoffStop')}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!canGenerate}
                  onClick={() => onGenerate(requirement.trim())}
                >
                  {t(result.trim() === '' ? 'handoffGenerate' : 'handoffRegenerate')}
                </Button>
              )}
            </div>
            {generating && <p className={css.hint}>{t('handoffGeneratingHint')}</p>}
            {phase.kind === 'failed' && (
              <>
                <p className={css.error} role="alert">
                  {t('handoffFailed')}
                </p>
                {phase.detail !== undefined && phase.detail !== '' && <p className={css.hint}>{phase.detail}</p>}
              </>
            )}
            {!generating && result.trim() === '' && phase.kind === 'generated' && (
              <p className={css.error} role="alert">
                {t('handoffResultEmpty')}
              </p>
            )}
            {tooLong && (
              <p className={css.error} role="alert">
                {t('handoffTooLong', { limit: HANDOFF_LIMITS.textBytes / 1024 })}
              </p>
            )}
          </div>
        )}

        {exit === 'existing' && (
          <div className={css.field}>
            <span className={css.label}>{t('handoffTarget')}</span>
            <Input
              type="search"
              value={query}
              aria-label={t('handoffTargetSearch')}
              placeholder={t('handoffTargetSearch')}
              autoComplete="off"
              disabled={delivering}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
            <div className={css.targets} role="radiogroup" aria-label={t('handoffTarget')}>
              {visibleTargets.map((row) => {
                const rowId = `${id}-target-${row.id}`
                const current = row.id === targetId
                return (
                  <label key={row.id} htmlFor={rowId} className={css.target} data-selected={current || undefined}>
                    <input
                      id={rowId}
                      type="radio"
                      name={`${id}-target`}
                      className={css.targetControl}
                      value={row.id}
                      checked={current}
                      disabled={delivering}
                      onChange={() => onTarget(row.id)}
                    />
                    <span className={css.targetCopy}>
                      <span className={css.targetName}>{row.title}</span>
                      {/* A nameless Session is titled by its Workspace; repeating it
                          underneath would read as two different things. */}
                      {targetHint(row).length > 0 && <span className={css.hint}>{targetHint(row).join(' · ')}</span>}
                    </span>
                    {row.running === true && <span className={css.meta}>{t('handoffTargetRunning')}</span>}
                  </label>
                )
              })}
              {visibleTargets.length === 0 && (
                <p className={css.hint} role="status">
                  {t('handoffTargetEmpty')}
                </p>
              )}
            </div>
          </div>
        )}

        {exit === 'fork' && <p className={css.hint}>{t('handoffExitForkHint')}</p>}

        {needsBrief && (
          <div className={css.field}>
            <span className={css.label}>{t('handoffDelivery')}</span>
            <SegmentedTabs
              size="sm"
              label={t('handoffDelivery')}
              value={delivery}
              onChange={onDelivery}
              items={[
                {
                  value: 'draft',
                  id: `${id}-delivery-draft`,
                  panelId: `${id}-panel-draft`,
                  label: t('handoffDeliveryDraft'),
                },
                {
                  value: 'send',
                  id: `${id}-delivery-send`,
                  panelId: `${id}-panel-send`,
                  label: t('handoffDeliverySend'),
                },
              ]}
            />
            <p className={css.hint}>
              {t(delivery === 'draft' ? 'handoffDeliveryDraftHint' : 'handoffDeliverySendHint')}
            </p>
          </div>
        )}

        {error !== undefined && (
          <p className={css.error} role="alert">
            {error}
          </p>
        )}
      </div>
    </Modal>
  )
}
