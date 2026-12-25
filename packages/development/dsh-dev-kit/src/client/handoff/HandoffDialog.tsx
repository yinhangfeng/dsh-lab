/**
 * The frame-wide handoff dialog: the picked text, one destination, one delivery.
 *
 * It is a pure component on purpose. The entry owns the target roster, the
 * delivery and the notice; this file only reads props and reports intent. The
 * text arrives already written — it is the message the reader picked — so there
 * is nothing to generate: the reader may still edit it, then choose where it
 * goes. A failed delivery keeps the dialog open with its text intact.
 */
import * as React from 'react'
import { Button, Modal, SegmentedTabs, type SegmentedTab } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  HANDOFF_LIMITS,
  NO_TARGETS,
  byteLength,
  withinBytes,
  type HandoffDelivery,
  type HandoffExit,
  type HandoffTarget,
} from './model.ts'
import { TargetPicker } from './TargetPicker.tsx'
import type { LocaleKey } from '../locale.ts'
import css from './handoff.module.css'

/** Localized copy, with parameters for the two counted messages. */
export type HandoffTranslate = (key: LocaleKey, params?: Record<string, string | number>) => string

export interface HandoffConfirmInput {
  readonly text: string
  readonly exit: HandoffExit
  readonly delivery: HandoffDelivery
  readonly targetId: string | null
}

export interface HandoffDialogProps {
  readonly t: HandoffTranslate
  /** The picked message's text; the reader can edit it before delivery. */
  readonly text: string
  readonly exit: HandoffExit
  readonly delivery: HandoffDelivery
  /** Selectable Sessions, already filtered and ranked by the entry. */
  readonly targets?: readonly HandoffTarget[] | undefined
  readonly targetId: string | null
  /** Localized reason the source cannot hand off at all, when it cannot. */
  readonly blocked?: string | undefined
  /** Localized outcome of the last failed delivery. */
  readonly error?: string | undefined
  readonly delivering: boolean
  readonly onExit: (exit: HandoffExit) => void
  readonly onDelivery: (delivery: HandoffDelivery) => void
  readonly onTarget: (id: string) => void
  readonly onConfirm: (input: HandoffConfirmInput) => void
  readonly onClose: () => void
}

const EXIT_LABELS = {
  new: 'handoffExitNew',
  existing: 'handoffExitExisting',
} as const satisfies Record<HandoffExit, LocaleKey>

/** The same two exits when the dialog is a phone width: the long labels wrap. */
const EXIT_LABELS_NARROW = {
  new: 'handoffExitNewShort',
  existing: 'handoffExitExistingShort',
} as const satisfies Record<HandoffExit, LocaleKey>

/** The confirm button names what it will do, not the feature it belongs to. */
const DELIVERY_CONFIRM = {
  draft: 'handoffFillDraft',
  send: 'handoffSendNow',
} as const satisfies Record<HandoffDelivery, LocaleKey>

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

export function HandoffDialog({
  t,
  text,
  exit,
  delivery,
  targets = NO_TARGETS,
  targetId,
  blocked,
  error,
  delivering,
  onExit,
  onDelivery,
  onTarget,
  onConfirm,
  onClose,
}: HandoffDialogProps) {
  const id = React.useId()
  const narrow = useNarrow()
  // The prop is the message's own text. Keying the reset on it means a new pick
  // replaces the editor, while a keystroke survives the entry's re-renders.
  const [draft, setDraft] = React.useState(text)
  React.useEffect(() => {
    setDraft(text)
  }, [text])

  const bytes = byteLength(draft)
  const tooLong = !withinBytes(draft)
  const trimmed = draft.trim()
  const chosen = targets.find((row) => row.id === targetId)
  const canConfirm =
    !delivering && blocked === undefined && trimmed !== '' && !tooLong && (exit !== 'existing' || chosen !== undefined)
  const labels = narrow ? EXIT_LABELS_NARROW : EXIT_LABELS
  const exitItems: readonly [SegmentedTab<HandoffExit>, ...SegmentedTab<HandoffExit>[]] = [
    { value: 'new', id: `${id}-exit-new`, panelId: `${id}-panel-new`, label: t(labels.new) },
    { value: 'existing', id: `${id}-exit-existing`, panelId: `${id}-panel-existing`, label: t(labels.existing) },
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
                text: trimmed,
                exit,
                delivery,
                targetId: exit === 'existing' ? targetId : null,
              })
            }
          >
            {t(delivering ? 'handoffDelivering' : DELIVERY_CONFIRM[delivery])}
          </Button>
        </>
      }
    >
      <div className={css.body}>
        <div className={css.field}>
          <div className={css.labelRow}>
            <span className={css.label}>{t('handoffText')}</span>
            <span className={css.meta} data-handoff-counter>
              {t('handoffTextCounter', { used: bytes, limit: HANDOFF_LIMITS.textBytes })}
            </span>
          </div>
          <textarea
            className={css.textarea}
            rows={6}
            value={draft}
            disabled={delivering}
            spellCheck={false}
            aria-label={t('handoffText')}
            onChange={(event) => setDraft(event.target.value)}
          />
          <p className={css.hint}>{t('handoffTextHint')}</p>
          {tooLong && (
            <p className={css.error} role="alert">
              {t('handoffTooLong', { limit: HANDOFF_LIMITS.textBytes })}
            </p>
          )}
        </div>

        <div className={css.field}>
          <span className={css.label}>{t('handoffTarget')}</span>
          <SegmentedTabs label={t('handoffTarget')} value={exit} onChange={onExit} items={exitItems} />
          {exit === 'existing' && (
            <div className={css.target}>
              {targets.length === 0 ? (
                <p className={css.hint} role="status">
                  {t('handoffTargetEmpty')}
                </p>
              ) : (
                <TargetPicker
                  t={t}
                  id={id}
                  targets={targets}
                  targetId={targetId}
                  disabled={delivering}
                  onTarget={onTarget}
                />
              )}
            </div>
          )}
        </div>

        {exit === 'existing' ? (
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
        ) : (
          // A new Session has no one to send to yet: it always starts as a draft.
          <p className={css.hint}>{t('handoffNewDraftOnly')}</p>
        )}

        {blocked !== undefined && (
          <p className={css.error} role="alert">
            {blocked}
          </p>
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
