/**
 * The frame-wide picker behind one Session menu click: a search field over the owning
 * Workspace's category roster, plus **Uncategorized**.
 *
 * It is a pure component on purpose. The entry that owns the request, the controller lease
 * and the write passes data and one callback in, so this file never reads a service and a
 * test never needs a Context. Nothing is applied until **Move** is pressed, and the dialog
 * stays open on a failed write so the reader can retry without reopening the menu.
 */
import * as React from 'react'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { rankByName } from './rank-by-name.ts'
import type { OrganizationClientState, OrganizationSnapshot } from '../../session-organization/types.ts'
import type { OrganizationLocaleKey } from './locale.ts'
import css from './move-to-category.module.css'

/** Localized copy; the entry binds it from the plugin namespace. */
export type MoveToCategoryTranslate = (key: OrganizationLocaleKey, params?: Record<string, unknown>) => string

export interface MoveToCategoryDialogProps {
  /** The owning Workspace's current organization snapshot, once the lease has it. */
  readonly snapshot: OrganizationSnapshot | undefined
  readonly status: OrganizationClientState['status']
  /** The Session's current category, or null when it is Uncategorized. */
  readonly currentTaskSetId: string | null
  /** Apply one choice; false keeps the dialog open and reports the failure. */
  readonly onApply: (taskSetId: string | null) => Promise<boolean>
  readonly onClose: () => void
  /** Ask the entry to read the roster again after a failed read. */
  readonly onRetry: () => void
  readonly t: MoveToCategoryTranslate
}

interface Choice {
  readonly id: string
  readonly label: string
  readonly detail?: string
}

export function MoveToCategoryDialog({
  snapshot,
  status,
  currentTaskSetId,
  onApply,
  onClose,
  onRetry,
  t,
}: MoveToCategoryDialogProps) {
  const id = React.useId()
  const [selected, setSelected] = React.useState<string | null>(currentTaskSetId)
  const [query, setQuery] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [failed, setFailed] = React.useState(false)
  const live = React.useRef(true)
  // The roster arrives after the menu closed, so the initial choice is adopted once the
  // snapshot is readable — never again, or a poll would overwrite the reader's own pick.
  const adopted = React.useRef(false)
  React.useEffect(
    () => () => {
      live.current = false
    },
    [],
  )
  const ready = status === 'ready' && snapshot !== undefined
  React.useEffect(() => {
    if (!ready || adopted.current) return
    adopted.current = true
    setSelected(currentTaskSetId)
  }, [ready, currentTaskSetId])

  const classificationOff = snapshot?.classificationEnabled === false
  const choices = React.useMemo<readonly Choice[]>(() => {
    const rows: Choice[] = [{ id: '', label: t('uncategorized') }]
    for (const group of snapshot?.taskSets ?? []) {
      rows.push({
        id: group.id,
        label: group.name,
        ...(group.description === '' ? {} : { detail: group.description }),
      })
    }
    return rows
  }, [snapshot?.taskSets, t])
  const visible = React.useMemo(
    () =>
      rankByName(
        choices.map((choice) => ({
          option: choice,
          name: `${choice.label} ${choice.detail ?? ''}`,
          label: choice.label,
        })),
        query.trim(),
      ).map((item) => item.option),
    [choices, query],
  )
  const changed = (selected ?? null) !== currentTaskSetId
  const disabled = busy || !ready || classificationOff || !changed
  const close = () => {
    if (busy) return
    onClose()
  }
  const apply = async () => {
    if (disabled) return
    setBusy(true)
    setFailed(false)
    try {
      const applied = await onApply(selected)
      if (!live.current) return
      setBusy(false)
      if (applied) onClose()
      else setFailed(true)
    } catch {
      if (!live.current) return
      setBusy(false)
      setFailed(true)
    }
  }

  return (
    <Modal
      open
      title={t('moveToCategory')}
      description={t('moveToCategoryPrompt')}
      closeLabel={t('close')}
      onClose={close}
      className={css.dialog}
      contentClassName={css.content}
      footer={
        <>
          <Button onClick={close}>{t('cancel')}</Button>
          <Button variant="primary" disabled={disabled} onClick={() => void apply()}>
            {t(busy ? 'moveToCategoryMoving' : 'moveToCategoryApply')}
          </Button>
        </>
      }
    >
      <div className={css.body} aria-busy={busy}>
        {status === 'loading' && (
          <p className={css.hint} role="status">
            {t('moveToCategoryLoading')}
          </p>
        )}
        {status !== 'loading' && !ready && (
          <div className={css.field}>
            <p className={css.error} role="alert">
              {t('moveToCategoryReadFailed')}
            </p>
            <div>
              <Button size="sm" variant="outline" disabled={busy} onClick={onRetry}>
                {t('retry')}
              </Button>
            </div>
          </div>
        )}
        {ready && (
          <div className={css.field}>
            <Input
              type="search"
              className={css.search}
              aria-label={t('moveToCategorySearch')}
              placeholder={t('moveToCategorySearch')}
              autoComplete="off"
              value={query}
              disabled={busy || classificationOff}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
            <div className={css.choices} role="radiogroup" aria-label={t('moveToCategory')}>
              {visible.map((choice) => {
                const choiceId = `${id}-category-${choice.id === '' ? 'none' : `id-${choice.id}`}`
                const current = choice.id === (selected ?? '')
                return (
                  <label key={choice.id} htmlFor={choiceId} className={css.choice} data-selected={current || undefined}>
                    <input
                      id={choiceId}
                      className={css.choiceControl}
                      type="radio"
                      name={`${id}-category`}
                      value={choice.id}
                      checked={current}
                      data-modal-autofocus={current && !busy && !classificationOff ? '' : undefined}
                      disabled={busy || classificationOff}
                      aria-labelledby={`${choiceId}-name`}
                      onChange={() => {
                        setSelected(choice.id === '' ? null : choice.id)
                        setFailed(false)
                      }}
                    />
                    <span className={css.choiceCopy}>
                      <span id={`${choiceId}-name`} className={css.choiceName}>
                        {choice.label}
                      </span>
                      {choice.detail !== undefined && <span className={css.hint}>{choice.detail}</span>}
                      {choice.id === (currentTaskSetId ?? '') && (
                        <span className={css.hint}>{t('moveToCategoryCurrent')}</span>
                      )}
                    </span>
                  </label>
                )
              })}
              {visible.length === 0 && (
                <p className={css.emptyChoices} role="status">
                  {t('moveToCategoryEmpty')}
                </p>
              )}
            </div>
            {classificationOff && (
              <p className={css.error} role="alert">
                {t('moveToCategoryClassificationOff')}
              </p>
            )}
            {!classificationOff && (snapshot?.taskSets.length ?? 0) === 0 && (
              <p className={css.hint} role="status">
                {t('moveToCategoryNoCategories')}
              </p>
            )}
            {failed && (
              <p className={css.error} role="alert">
                {t('moveToCategoryApplyFailed')}
              </p>
            )}
          </div>
        )}
      </div>
    </Modal>
  )
}
