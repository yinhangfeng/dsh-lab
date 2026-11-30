import * as React from 'react'
import { Button, Input, Modal, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { rankByName } from './rank-by-name.ts'
import type { OrganizationSnapshot, TaskSet } from '../../session-organization/types.ts'
import type { OrganizationPresetsState } from './presets-controller.ts'
import type { BlankCategoryLocaleKey, BlankCategoryTranslate } from './blank-category-locale.ts'
import { loadEntryMode, saveEntryMode } from './blank-category-entry-mode.ts'
import css from './blank-category-dialog.module.css'

export interface BlankCategorySelection {
  readonly taskSetId: string | null
  readonly mode: 'category' | 'template'
  readonly replaceDraft: boolean
}
export type BlankCategoryApplyReason =
  | 'sessionUnavailable'
  | 'categoryUnavailable'
  | 'presetUnavailable'
  | 'presetFailed'
  | 'promptFailed'
  | 'assignmentFailed'
  | 'draftChanged'
  | 'configChanged'
  | 'applyFailed'
export interface BlankCategoryApplyResult {
  readonly status: 'applied' | 'confirm-replace' | 'failed' | 'cancelled'
  readonly reason?: BlankCategoryLocaleKey
  /** Informational only: the applying owner retains and checks the real draft token. */
  readonly confirmation?: string
  /** A later entry-setting failure does not roll back the acknowledged category write. */
  readonly categoryApplied?: boolean
}
export interface BlankCategoryDialogProps {
  readonly snapshot: OrganizationSnapshot
  readonly currentTaskSetId: string | null
  readonly presets: OrganizationPresetsState
  readonly onRetryPresets: () => void
  readonly categoryReadFailed?: boolean
  readonly onRetryCategories?: () => void
  readonly onApply: (selection: BlankCategorySelection) => Promise<BlankCategoryApplyResult>
  readonly onClose: () => void
  readonly t: BlankCategoryTranslate
}

interface CategoryOption {
  readonly id: string
  readonly label: string
  readonly detail?: string
  readonly disabled?: boolean
}

function entryOf(snapshot: OrganizationSnapshot, taskSetId: string | null) {
  const group = snapshot.taskSets.find((item) => item.id === taskSetId)
  return {
    group,
    prompt: group?.prompt ?? snapshot.defaults?.prompt,
    agentPreset: group?.agentPreset ?? snapshot.defaults?.agentPreset,
  }
}
function previewKey(snapshot: OrganizationSnapshot, taskSetId: string | null, mode: BlankCategorySelection['mode']) {
  const { group, prompt, agentPreset } = entryOf(snapshot, taskSetId)
  return JSON.stringify([snapshot.workspaceId, taskSetId, mode, group?.id, prompt, agentPreset])
}

/**
 * Pure UI. The registering owner supplies one scoped snapshot and owns all Session writes.
 * The entry-settings checkbox is the one exception: it is a per-category local preference,
 * remembered on toggle and re-read whenever the selected category changes.
 */
export function BlankCategoryDialog(props: BlankCategoryDialogProps) {
  // Never let a new Workspace inherit another Workspace's menu choice or replacement confirmation.
  // The registering owner additionally keys this component by Session identity.
  return <BlankCategoryDialogBody key={props.snapshot.workspaceId} {...props} />
}

function BlankCategoryDialogBody({
  snapshot,
  currentTaskSetId,
  presets,
  onRetryPresets,
  categoryReadFailed = false,
  onRetryCategories,
  onApply,
  onClose,
  t,
}: BlankCategoryDialogProps) {
  const id = React.useId()
  const [taskSetId, setTaskSetId] = React.useState<string | null>(currentTaskSetId)
  const [query, setQuery] = React.useState('')
  // Each category remembers its own checkbox; an unremembered category opens checked.
  const [mode, setMode] = React.useState<BlankCategorySelection['mode']>(() =>
    loadEntryMode(snapshot.workspaceId, currentTaskSetId),
  )
  // Choices toggled in this dialog, by row id; they re-render a row whose checkbox changed while unselected.
  const [toggled, setToggled] = React.useState<Record<string, BlankCategorySelection['mode']>>({})
  const [busy, setBusy] = React.useState(false)
  const [confirmation, setConfirmation] = React.useState<string>()
  const [notice, setNotice] = React.useState<BlankCategoryLocaleKey>()
  const [categoryApplied, setCategoryApplied] = React.useState(false)
  const [expanded, setExpanded] = React.useState(false)
  const [copyNotice, setCopyNotice] = React.useState<'copied' | 'copyFailed'>()
  const live = React.useRef(true)
  const epoch = React.useRef(0)
  const applying = React.useRef(false)
  const copying = React.useRef(false)
  const latest = React.useRef({ snapshot, taskSetId, mode, onApply, onClose })
  latest.current = { snapshot, taskSetId, mode, onApply, onClose }
  React.useEffect(() => {
    live.current = true
    return () => {
      live.current = false
      epoch.current++
    }
  }, [])

  const { group, prompt, agentPreset } = entryOf(snapshot, taskSetId)
  const invalidCategory = taskSetId !== null && group === undefined
  const classificationOff = snapshot.classificationEnabled === false
  const key = previewKey(snapshot, taskSetId, mode)
  const confirming = confirmation === key
  React.useEffect(() => {
    setConfirmation(undefined)
    setExpanded(false)
    setCopyNotice(undefined)
  }, [key])

  const options = React.useMemo<readonly CategoryOption[]>(() => {
    const rows: CategoryOption[] = [{ id: '', label: t('unspecified') }]
    for (const item of snapshot.taskSets) {
      rows.push({ id: item.id, label: item.name, ...(item.description === '' ? {} : { detail: item.description }) })
    }
    // A deleted selection is a refusal, not permission to silently apply Unspecified.
    if (invalidCategory && taskSetId !== null) rows.push({ id: taskSetId, label: taskSetId, disabled: true })
    return rows
  }, [snapshot.taskSets, invalidCategory, taskSetId, t])
  const visibleOptions = React.useMemo(
    () =>
      rankByName(
        options.map((option) => ({ option, name: `${option.label} ${option.detail ?? ''}`, label: option.label })),
        query.trim(),
      ).map((item) => item.option),
    [options, query],
  )
  const selectedCaption =
    options.find((option) => option.id === (taskSetId ?? ''))?.label ?? taskSetId ?? t('unspecified')
  // A filtered or removed row must not look like "nothing is selected": say so under the search.
  const selectionHidden = !visibleOptions.some((option) => option.id === (taskSetId ?? ''))
  const choicesDisabled = busy || classificationOff

  const rosterReady = presets.status === 'ready' && presets.available
  const preset =
    agentPreset === undefined
      ? presets.presets.find((item) => item.isDefault)
      : presets.presets.find((item) => item.id === agentPreset)
  const presetMissing = rosterReady && agentPreset !== undefined && preset === undefined
  const presetBroken = rosterReady && preset?.broken !== undefined
  const presetUsable = rosterReady && preset !== undefined && !presetBroken
  const disabled =
    busy || categoryReadFailed || invalidCategory || classificationOff || (mode === 'template' && !presetUsable)
  const presetCaption = preset?.name ?? preset?.id ?? agentPreset ?? t('presetSourceHost')

  const close = () => {
    if (!live.current) return
    live.current = false
    epoch.current++
    latest.current.onClose()
  }
  const changeCategory = (next: string) => {
    // An event saved before a roster refresh cannot select a removed category.
    if (applying.current || latest.current.snapshot.classificationEnabled === false) return
    if (next !== '' && !latest.current.snapshot.taskSets.some((item) => item.id === next)) return
    setTaskSetId(next === '' ? null : next)
    // The checkbox follows the category being selected, not the one being left.
    setMode(loadEntryMode(latest.current.snapshot.workspaceId, next === '' ? null : next))
    setConfirmation(undefined)
    setNotice(undefined)
    setCategoryApplied(false)
  }
  const changeMode = (next: BlankCategorySelection['mode'], target: string | null = taskSetId) => {
    if (applying.current) return
    // Remember on toggle so the stored value always matches what that category shows now.
    saveEntryMode(latest.current.snapshot.workspaceId, target, next)
    setToggled((previous) => ({ ...previous, [target ?? '']: next }))
    // Toggling another row's checkbox only records that category's choice; it does not select it.
    if (target !== taskSetId) return
    setMode(next)
    setConfirmation(undefined)
    setNotice(undefined)
    setCategoryApplied(false)
  }
  const apply = async () => {
    if (!live.current || applying.current || disabled) return
    applying.current = true
    setBusy(true)
    setNotice(undefined)
    const captured = epoch.current
    const selection = { taskSetId, mode, replaceDraft: confirming }
    try {
      const result = await latest.current.onApply(selection)
      if (!live.current || epoch.current !== captured) return
      setCategoryApplied(result.categoryApplied === true)
      if (result.status === 'applied') close()
      else if (result.status === 'confirm-replace') {
        const current = latest.current
        if (previewKey(current.snapshot, current.taskSetId, current.mode) !== key) {
          setConfirmation(undefined)
          setNotice('configChanged')
        } else {
          setConfirmation(key)
          if (result.reason) setNotice(result.reason)
        }
      } else if (result.status === 'failed') {
        setConfirmation(undefined)
        setNotice(result.reason ?? 'applyFailed')
      } else setConfirmation(undefined)
    } catch {
      if (live.current && epoch.current === captured) {
        setConfirmation(undefined)
        setNotice('applyFailed')
      }
    } finally {
      applying.current = false
      if (live.current && epoch.current === captured) setBusy(false)
    }
  }
  const copy = async () => {
    if (prompt === undefined || copying.current || !live.current) return
    copying.current = true
    const captured = epoch.current
    const text = prompt
    try {
      const copied = await writeClipboard(text)
      if (
        live.current &&
        epoch.current === captured &&
        entryOf(latest.current.snapshot, latest.current.taskSetId).prompt === text
      )
        setCopyNotice(copied ? 'copied' : 'copyFailed')
    } finally {
      copying.current = false
    }
  }
  const source = (field: 'prompt' | 'preset', selected: TaskSet | undefined) => {
    if ((field === 'prompt' ? selected?.prompt : selected?.agentPreset) !== undefined)
      return t(field === 'prompt' ? 'promptSourceCategory' : 'presetSourceCategory', { name: selected!.name })
    if ((field === 'prompt' ? snapshot.defaults?.prompt : snapshot.defaults?.agentPreset) !== undefined)
      return t(field === 'prompt' ? 'promptSourceWorkspace' : 'presetSourceWorkspace')
    return undefined
  }
  const promptSource = source('prompt', group)
  const presetSource = source('preset', group)

  return (
    <Modal
      open
      title={t('title')}
      closeLabel={t('close')}
      onClose={close}
      className={css.dialog}
      contentClassName={css.content}
      footer={
        <>
          <Button onClick={close}>{t('cancel')}</Button>
          <Button variant="primary" disabled={disabled} onClick={() => void apply()}>
            {t(busy ? 'applying' : confirming ? 'confirmReplace' : 'apply')}
          </Button>
        </>
      }
    >
      <div className={css.body} aria-busy={busy}>
        {categoryReadFailed && (
          <div className={css.field}>
            <p className={css.error} role="alert">
              {t('readFailed')}
            </p>
            {onRetryCategories && (
              <div>
                <Button size="sm" variant="outline" disabled={busy} onClick={onRetryCategories}>
                  {t('retry')}
                </Button>
              </div>
            )}
          </div>
        )}
        <div className={css.field}>
          <span id={`${id}-category-label`} className={css.label}>
            {t('category')}
          </span>
          <Input
            type="search"
            className={css.categorySearch}
            aria-label={t('search')}
            placeholder={t('search')}
            autoComplete="off"
            value={query}
            disabled={choicesDisabled}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          {/* A column heading over the checkbox column: the sentence is said once, right above the boxes it explains. */}
          <p id={`${id}-entry-caption`} className={css.entryCaption}>
            {t('applyEntrySettings')}
          </p>
          <div
            className={css.choices}
            role="radiogroup"
            aria-labelledby={`${id}-category-label`}
            aria-invalid={invalidCategory}
          >
            {visibleOptions.map((option) => {
              const choiceId = `${id}-category-${option.id === '' ? 'none' : `id-${option.id}`}`
              const selected = option.id === (taskSetId ?? '')
              const rowDisabled = choicesDisabled || option.disabled === true
              return (
                <div key={option.id} className={css.choice} data-selected={selected || undefined}>
                  <label htmlFor={choiceId} className={css.choicePick}>
                    <input
                      id={choiceId}
                      className={css.choiceControl}
                      type="radio"
                      name={`${id}-category`}
                      value={option.id}
                      checked={selected}
                      data-modal-autofocus={selected && !rowDisabled ? '' : undefined}
                      disabled={rowDisabled}
                      aria-labelledby={`${choiceId}-name`}
                      aria-describedby={option.detail === undefined ? undefined : `${choiceId}-detail`}
                      onChange={() => changeCategory(option.id)}
                    />
                    <span className={css.choiceCopy}>
                      <span id={`${choiceId}-name`} className={css.choiceName}>
                        {option.label}
                      </span>
                      {option.detail !== undefined && (
                        <span id={`${choiceId}-detail`} className={css.hint}>
                          {option.detail}
                        </span>
                      )}
                    </span>
                  </label>
                  {/* Every row carries its own remembered checkbox; the selected one drives the preview. */}
                  <label htmlFor={`${choiceId}-entry`} className={css.choiceEntry}>
                    <input
                      id={`${choiceId}-entry`}
                      className={css.choiceControl}
                      type="checkbox"
                      checked={
                        selected
                          ? mode === 'template'
                          : (toggled[option.id] ??
                              loadEntryMode(snapshot.workspaceId, option.id === '' ? null : option.id)) === 'template'
                      }
                      disabled={rowDisabled}
                      aria-label={t('applyEntrySettingsFor', { name: option.label })}
                      onChange={(event) =>
                        changeMode(
                          event.currentTarget.checked ? 'template' : 'category',
                          option.id === '' ? null : option.id,
                        )
                      }
                      aria-describedby={`${id}-entry-caption`}
                    />
                  </label>
                </div>
              )
            })}
            {visibleOptions.length === 0 && (
              <p className={css.emptyChoices} role="status">
                {t('empty')}
              </p>
            )}
          </div>
          {selectionHidden && (
            <p className={css.hint} role="status">
              {t('hiddenSelection', { name: selectedCaption })}
            </p>
          )}
          {invalidCategory && (
            <p className={css.error} role="alert">
              {t('categoryUnavailable')}
            </p>
          )}
          {classificationOff && (
            <p className={css.error} role="alert">
              {t('classificationOff')}
            </p>
          )}
        </div>
        {mode === 'template' && (
          <section className={css.preview} aria-labelledby={`${id}-preview`}>
            <h3 id={`${id}-preview`} className={css.label}>
              {t('preview')}
            </h3>
            <section className={css.previewField} aria-labelledby={`${id}-prompt-label`}>
              <div className={css.previewLabel}>
                <h4 id={`${id}-prompt-label`} className={css.label}>
                  {t('prompt')}
                </h4>
                {promptSource !== undefined && <span className={css.source}>{promptSource}</span>}
              </div>
              {prompt === undefined ? (
                <p className={css.hint}>{t('promptNone')}</p>
              ) : (
                <>
                  <pre
                    id={`${id}-prompt`}
                    className={expanded ? css.fullPrompt : css.prompt}
                    tabIndex={expanded ? 0 : undefined}
                    aria-label={t('promptFull')}
                  >
                    {expanded ? prompt : prompt.length > 240 ? `${Array.from(prompt).slice(0, 240).join('')}…` : prompt}
                  </pre>
                  <div className={css.promptActions}>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-expanded={expanded}
                      aria-controls={`${id}-prompt`}
                      onClick={() => setExpanded((value) => !value)}
                    >
                      {t(expanded ? 'collapsePrompt' : 'expandPrompt')}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => void copy()}>
                      {t('copyPrompt')}
                    </Button>
                  </div>
                  {copyNotice && (
                    <p className={css.hint} role="status">
                      {t(copyNotice)}
                    </p>
                  )}
                </>
              )}
            </section>
            <section className={css.previewField} aria-labelledby={`${id}-preset-label`}>
              <div className={css.previewLabel}>
                <h4 id={`${id}-preset-label`} className={css.label}>
                  {t('preset')}
                </h4>
                {presetSource !== undefined && <span className={css.source}>{presetSource}</span>}
              </div>
              <p className={css.presetName}>
                <span>{presetCaption}</span>
                {preset?.isDefault && <span className={css.source}>{t('presetDefault')}</span>}
              </p>
              {preset?.name !== undefined && <p className={css.presetId}>{preset.id}</p>}
              {presetMissing && <p className={css.error}>{t('presetMissing', { name: agentPreset! })}</p>}
              {presetBroken && <p className={css.error}>{t('presetBroken', { reason: preset!.broken! })}</p>}
              {rosterReady && preset === undefined && agentPreset === undefined && (
                <p className={css.error}>{t('presetUnavailable')}</p>
              )}
              {presets.status === 'loading' && (
                <p className={css.hint} role="status">
                  {t('presetsLoading')}
                </p>
              )}
              {presets.status === 'idle' && <p className={css.hint}>{t('presetUnverified')}</p>}
              {presets.status === 'unavailable' && <p className={css.hint}>{t('presetsUnavailable')}</p>}
              {presets.status === 'failed' && <p className={css.error}>{t('presetsReadFailed')}</p>}
              {presets.status === 'failed' && (
                <div>
                  <Button size="sm" variant="outline" disabled={busy} onClick={onRetryPresets}>
                    {t('retry')}
                  </Button>
                </div>
              )}
            </section>
          </section>
        )}
        {confirming && (
          <section className={css.confirmation} aria-labelledby={`${id}-confirmation`}>
            <h3 id={`${id}-confirmation`} className={css.label}>
              {t('confirmTitle')}
            </h3>
            <p className={css.hint}>{t('confirmHint')}</p>
          </section>
        )}
        {notice && (
          <p className={css.error} role="alert">
            {categoryApplied && <>{t('categoryAlreadyApplied')} </>}
            {t(notice)}
          </p>
        )}
        {categoryApplied && !notice && (
          <p className={css.hint} role="status">
            {t('categoryAlreadyApplied')}
          </p>
        )}
      </div>
    </Modal>
  )
}
