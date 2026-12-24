import * as React from 'react'
import { Button, Input, Modal, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { rankByName } from './rank-by-name.ts'
import {
  ORGANIZATION_LIMITS,
  normalizedTaskSetName,
  taskSetNameKey,
  type OrganizationSnapshot,
  type TaskSet,
} from '../../session-organization/types.ts'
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
  | 'createFailed'
  | 'createConflict'
export interface BlankCategoryApplyResult {
  readonly status: 'applied' | 'confirm-replace' | 'failed' | 'cancelled'
  readonly reason?: BlankCategoryLocaleKey
  /** Informational only: the applying owner retains and checks the real draft token. */
  readonly confirmation?: string
  /** A later entry-setting failure does not roll back the acknowledged category write. */
  readonly categoryApplied?: boolean
  /** The category itself was created; only filing this blank into it is outstanding. */
  readonly createApplied?: boolean
}
export interface BlankCategoryDialogProps {
  readonly snapshot: OrganizationSnapshot
  readonly currentTaskSetId: string | null
  readonly presets: OrganizationPresetsState
  readonly onRetryPresets: () => void
  readonly categoryReadFailed?: boolean
  readonly onRetryCategories?: () => void
  readonly onApply: (selection: BlankCategorySelection) => Promise<BlankCategoryApplyResult>
  /**
   * Creates the typed name and files this blank into it. The owner performs both writes in
   * that order; this dialog never writes the roster on its own.
   */
  readonly onCreate: (name: string) => Promise<BlankCategoryApplyResult>
  readonly onClose: () => void
  readonly t: BlankCategoryTranslate
}

interface CategoryOption {
  readonly id: string
  readonly label: string
  readonly detail?: string
  readonly disabled?: boolean
}
/** One value for the whole dialog: unspecified, an existing category, or the typed new name. */
type BlankCategoryChoice =
  | { readonly kind: 'none' }
  | { readonly kind: 'existing'; readonly id: string }
  | { readonly kind: 'new' }

function groupOf(snapshot: OrganizationSnapshot, choice: BlankCategoryChoice): TaskSet | undefined {
  return choice.kind === 'existing' ? snapshot.taskSets.find((item) => item.id === choice.id) : undefined
}
function keyOf(choice: BlankCategoryChoice): string {
  return choice.kind === 'existing' ? `id:${choice.id}` : choice.kind
}
function optionKey(id: string): string {
  return id === '' ? 'none' : `id:${id}`
}
function previewKey(
  snapshot: OrganizationSnapshot,
  choice: BlankCategoryChoice,
  mode: BlankCategorySelection['mode'],
  name: string,
) {
  const group = groupOf(snapshot, choice)
  return JSON.stringify([
    snapshot.workspaceId,
    choice.kind,
    choice.kind === 'existing' ? choice.id : null,
    choice.kind === 'new' ? name : null,
    mode,
    group?.id,
    group?.prompt ?? snapshot.defaults?.prompt,
    group?.agentPreset ?? snapshot.defaults?.agentPreset,
  ])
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
  onCreate,
  onClose,
  t,
}: BlankCategoryDialogProps) {
  const id = React.useId()
  const [choice, setChoice] = React.useState<BlankCategoryChoice>(() =>
    currentTaskSetId === null ? { kind: 'none' } : { kind: 'existing', id: currentTaskSetId },
  )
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
  const [categoryCreated, setCategoryCreated] = React.useState(false)
  const [expanded, setExpanded] = React.useState(false)
  const [copyNotice, setCopyNotice] = React.useState<'copied' | 'copyFailed'>()
  const live = React.useRef(true)
  const epoch = React.useRef(0)
  const applying = React.useRef(false)
  const copying = React.useRef(false)
  const name = normalizedTaskSetName(query)
  const latest = React.useRef({ snapshot, choice, name, mode, onApply, onCreate, onClose })
  latest.current = { snapshot, choice, name, mode, onApply, onCreate, onClose }
  React.useEffect(() => {
    live.current = true
    return () => {
      live.current = false
      epoch.current++
    }
  }, [])

  const creating = choice.kind === 'new'
  const group = groupOf(snapshot, choice)
  const invalidCategory = choice.kind === 'existing' && group === undefined
  const classificationOff = snapshot.classificationEnabled === false
  // A new name has nothing configured to apply: the create path files the category only.
  const effectiveMode: BlankCategorySelection['mode'] = creating ? 'category' : mode
  const exact =
    name === '' ? undefined : snapshot.taskSets.find((item) => taskSetNameKey(item.name) === taskSetNameKey(name))
  const exactId = exact?.id
  const canCreate = name !== '' && exact === undefined
  const key = previewKey(snapshot, choice, effectiveMode, name)
  const confirming = confirmation === key
  React.useEffect(() => {
    setConfirmation(undefined)
    setExpanded(false)
    setCopyNotice(undefined)
  }, [key])
  // The typed name is the value while the create option is selected: emptying the search box
  // cancels that choice, and typing a name that already exists hands the value to that row.
  React.useEffect(() => {
    if (choice.kind !== 'new') return
    setConfirmation(undefined)
    setNotice(undefined)
    setCategoryApplied(false)
    setCategoryCreated(false)
    if (name === '') {
      setChoice({ kind: 'none' })
      return
    }
    if (exactId !== undefined) {
      setChoice({ kind: 'existing', id: exactId })
      setMode(loadEntryMode(snapshot.workspaceId, exactId))
    }
  }, [choice, exactId, name, snapshot.workspaceId])

  const options = React.useMemo<readonly CategoryOption[]>(() => {
    const rows: CategoryOption[] = [{ id: '', label: t('unspecified') }]
    for (const item of snapshot.taskSets) {
      rows.push({ id: item.id, label: item.name, ...(item.description === '' ? {} : { detail: item.description }) })
    }
    // A deleted selection is a refusal, not permission to silently apply Unspecified.
    if (invalidCategory && choice.kind === 'existing') rows.push({ id: choice.id, label: choice.id, disabled: true })
    return rows
  }, [snapshot.taskSets, invalidCategory, choice, t])
  const visibleOptions = React.useMemo(
    () =>
      rankByName(
        options.map((option) => ({ option, name: `${option.label} ${option.detail ?? ''}`, label: option.label })),
        query.trim(),
      ).map((item) => item.option),
    [options, query],
  )
  const visibleKeys = React.useMemo(
    () => new Set(visibleOptions.map((option) => optionKey(option.id))),
    [visibleOptions],
  )
  const selectedCaption = creating
    ? t('createOption', { name })
    : (options.find((option) => optionKey(option.id) === keyOf(choice))?.label ??
      (choice.kind === 'existing' ? choice.id : t('unspecified')))
  // A filtered or removed row must not look like "nothing is selected": say so under the search.
  const selectionHidden = !creating && !visibleKeys.has(keyOf(choice))
  const choicesDisabled = busy || classificationOff

  const rosterReady = presets.status === 'ready' && presets.available
  const prompt = group?.prompt ?? snapshot.defaults?.prompt
  const agentPreset = group?.agentPreset ?? snapshot.defaults?.agentPreset
  const preset =
    agentPreset === undefined
      ? presets.presets.find((item) => item.isDefault)
      : presets.presets.find((item) => item.id === agentPreset)
  const presetMissing = rosterReady && agentPreset !== undefined && preset === undefined
  const presetBroken = rosterReady && preset?.broken !== undefined
  const presetUsable = rosterReady && preset !== undefined && !presetBroken
  const disabled =
    busy ||
    categoryReadFailed ||
    invalidCategory ||
    classificationOff ||
    (effectiveMode === 'template' && !presetUsable) ||
    (creating && name === '')
  const presetCaption = preset?.name ?? preset?.id ?? agentPreset ?? t('presetSourceHost')

  const close = () => {
    if (!live.current) return
    live.current = false
    epoch.current++
    latest.current.onClose()
  }
  const resetFeedback = () => {
    setConfirmation(undefined)
    setNotice(undefined)
    setCategoryApplied(false)
    setCategoryCreated(false)
  }
  const changeCategory = (next: string) => {
    // An event saved before a roster refresh cannot select a removed category.
    if (applying.current || latest.current.snapshot.classificationEnabled === false) return
    if (next !== '' && !latest.current.snapshot.taskSets.some((item) => item.id === next)) return
    setChoice(next === '' ? { kind: 'none' } : { kind: 'existing', id: next })
    // The checkbox follows the category being selected, not the one being left.
    setMode(loadEntryMode(latest.current.snapshot.workspaceId, next === '' ? null : next))
    resetFeedback()
  }
  const changeCreate = () => {
    if (applying.current || latest.current.snapshot.classificationEnabled === false) return
    if (latest.current.name === '') return
    setChoice({ kind: 'new' })
    resetFeedback()
  }
  const changeMode = (next: BlankCategorySelection['mode'], target: string | null = group?.id ?? null) => {
    if (applying.current) return
    // Remember on toggle so the stored value always matches what that category shows now.
    saveEntryMode(latest.current.snapshot.workspaceId, target, next)
    setToggled((previous) => ({ ...previous, [target ?? '']: next }))
    // Toggling another row's checkbox only records that category's choice; it does not select it.
    if (target !== (group?.id ?? null)) return
    setMode(next)
    resetFeedback()
  }
  const apply = async () => {
    if (!live.current || applying.current || disabled) return
    applying.current = true
    setBusy(true)
    setNotice(undefined)
    // Feedback from an earlier press describes that write, not this one.
    setCategoryApplied(false)
    setCategoryCreated(false)
    const captured = epoch.current
    const current = latest.current
    try {
      const result =
        current.choice.kind === 'new'
          ? await current.onCreate(current.name)
          : await current.onApply({
              taskSetId: current.choice.kind === 'existing' ? current.choice.id : null,
              mode: current.mode,
              replaceDraft: confirming,
            })
      if (!live.current || epoch.current !== captured) return
      setCategoryApplied(result.categoryApplied === true)
      setCategoryCreated(result.createApplied === true)
      if (result.status === 'applied') close()
      else if (result.status === 'confirm-replace') {
        const latestProps = latest.current
        const latestKey = previewKey(
          latestProps.snapshot,
          latestProps.choice,
          latestProps.choice.kind === 'new' ? 'category' : latestProps.mode,
          latestProps.name,
        )
        if (latestKey !== key) {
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
        (groupOf(latest.current.snapshot, latest.current.choice)?.prompt ??
          latest.current.snapshot.defaults?.prompt) === text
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
            maxLength={ORGANIZATION_LIMITS.name}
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
              const selected = keyOf(choice) === optionKey(option.id)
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
            {/* The one create affordance, offered only while no category owns this name: it is a
                selectable value like any other row, and Confirm is what actually creates it. */}
            {canCreate && (
              <div className={css.choice} data-create="" data-selected={creating || undefined}>
                <label htmlFor={`${id}-create`} className={css.choicePick}>
                  <input
                    id={`${id}-create`}
                    className={css.choiceControl}
                    type="radio"
                    name={`${id}-category`}
                    value="__create__"
                    checked={creating}
                    disabled={choicesDisabled}
                    aria-labelledby={`${id}-create-name`}
                    onChange={changeCreate}
                  />
                  <span className={css.choiceCopy}>
                    <span id={`${id}-create-name`} className={css.choiceName}>
                      {t('createOption', { name })}
                    </span>
                  </span>
                </label>
              </div>
            )}
            {visibleOptions.length === 0 && !canCreate && (
              <p className={css.emptyChoices} role="status">
                {t('empty')}
              </p>
            )}
          </div>
          {creating && (
            <p className={css.hint} role="status">
              {t('createHint', { name })}
            </p>
          )}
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
        {effectiveMode === 'template' && (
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
            {categoryCreated && <>{t('categoryCreated')} </>}
            {categoryApplied && <>{t('categoryAlreadyApplied')} </>}
            {t(notice)}
          </p>
        )}
        {!notice && (categoryCreated || categoryApplied) && (
          <p className={css.hint} role="status">
            {categoryCreated ? t('categoryCreated') : t('categoryAlreadyApplied')}
          </p>
        )}
      </div>
    </Modal>
  )
}
