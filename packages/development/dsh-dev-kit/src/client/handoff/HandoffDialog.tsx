/**
 * The frame-wide handoff dialog: the picked text, one destination, two actions.
 *
 * It is a pure component on purpose. The entry owns the target roster, the
 * delivery and the notice; this file only reads props and reports intent. The
 * text arrives already written — it is the message the reader picked — so there
 * is nothing to generate: the reader may still edit it, then choose where it
 * goes. The two footer actions name the delivery, so there is no separate
 * "delivery mode" to set first. A failed delivery keeps the dialog open with its
 * text intact.
 */
import * as React from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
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
  /** Selectable Sessions, already filtered and ranked by the entry. */
  readonly targets?: readonly HandoffTarget[] | undefined
  /** The chosen Session; `null` is the new-Session destination. */
  readonly targetId: string | null
  /** Localized reason the source cannot hand off at all, when it cannot. */
  readonly blocked?: string | undefined
  /** Localized outcome of the last failed delivery. */
  readonly error?: string | undefined
  readonly delivering: boolean
  readonly onTarget: (id: string | null) => void
  readonly onConfirm: (input: HandoffConfirmInput) => void
  readonly onClose: () => void
}

export function HandoffDialog({
  t,
  text,
  targets = NO_TARGETS,
  targetId,
  blocked,
  error,
  delivering,
  onTarget,
  onConfirm,
  onClose,
}: HandoffDialogProps) {
  const id = React.useId()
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
  const isNew = targetId === null
  const exit: HandoffExit = isNew ? 'new' : 'existing'
  const ready = !delivering && blocked === undefined && trimmed !== '' && !tooLong
  // A new Session only takes a draft: it does not exist until the draft opens it.
  const canDraft = ready && (isNew || chosen !== undefined)
  const canSend = canDraft && !isNew
  const close = () => {
    if (delivering) return
    onClose()
  }
  const submit = (delivery: HandoffDelivery) => {
    if (delivery === 'draft' ? !canDraft : !canSend) return
    onConfirm({
      text: trimmed,
      exit,
      delivery,
      targetId: isNew ? null : targetId,
    })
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
            variant="outline"
            disabled={!canSend}
            title={isNew ? t('handoffNewDraftOnly') : undefined}
            onClick={() => submit('send')}
          >
            {t('handoffSendNow')}
          </Button>
          <Button variant="primary" disabled={!canDraft} onClick={() => submit('draft')}>
            {t('handoffFillDraft')}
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
          <span className={css.label}>{t('handoffExit')}</span>
          <div className={css.target}>
            <TargetPicker
              t={t}
              id={id}
              targets={targets}
              targetId={targetId}
              disabled={delivering}
              onTarget={onTarget}
            />
          </div>
          {isNew && <p className={css.hint}>{t('handoffNewDraftOnly')}</p>}
        </div>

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
