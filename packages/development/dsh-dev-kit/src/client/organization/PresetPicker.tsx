import * as React from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './organization.module.css'
import { SearchableModelPicker, type ModelPickerOption } from './SearchableModelPicker.tsx'
import type { OrganizationPresetsController } from './presets-controller.ts'
import type { OrganizationLocaleKey } from './locale.ts'

export interface PresetPickerLabels {
  readonly inherit: string
  readonly unavailable: string
  readonly broken: (reason: string) => string
  readonly choose: string
  readonly search: string
  readonly empty: string
}

/**
 * Agent-preset chooser for the category and Workspace dialogs.
 *
 * The roster is read only while a dialog is open, so an untouched profile issues no
 * request. A Host without a preset registry leaves the field as a single "inherit" entry
 * with an explanation: the rest of the dialog keeps working instead of failing.
 */
export function PresetPicker({
  id,
  controller,
  value,
  onChange,
  disabled,
  labels,
  t,
}: {
  readonly id?: string
  readonly controller: OrganizationPresetsController
  readonly value: string
  readonly onChange: (value: string) => void
  readonly disabled: boolean
  readonly labels: PresetPickerLabels
  readonly t: (key: OrganizationLocaleKey, params?: Record<string, string>) => string
}) {
  const state = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
  React.useEffect(() => {
    const lease = controller.retain()
    return () => lease.dispose()
  }, [controller])
  const options = React.useMemo<readonly ModelPickerOption[]>(() => {
    const rows: ModelPickerOption[] = [{ id: '', label: labels.inherit }]
    for (const preset of state.presets) {
      rows.push({
        id: preset.id,
        label: preset.name ?? preset.id,
        ...(preset.broken === undefined
          ? preset.description === undefined
            ? {}
            : { detail: preset.description }
          : { detail: labels.broken(preset.broken) }),
      })
    }
    // Only a successfully read roster can establish that a saved id is missing. Until
    // then the trigger retains the raw id; choosing inherit can always clear it.
    if (
      state.status === 'ready' &&
      state.available &&
      value !== '' &&
      !state.presets.some((preset) => preset.id === value)
    ) {
      rows.push({ id: value, label: value, detail: t('entryPresetNotFound', { name: value }), disabled: true })
    }
    return Object.freeze(rows)
  }, [labels, state.available, state.presets, state.status, t, value])
  return (
    <div className={css.field}>
      <SearchableModelPicker
        {...(id === undefined ? {} : { id })}
        label={labels.choose}
        value={value}
        options={options}
        onSelect={onChange}
        disabled={disabled}
        searchPlaceholder={labels.search}
        emptyText={labels.empty}
      />
      {state.status === 'loading' && (
        <p className={css.hint} role="status">
          {t('entryPresetLoading')}
        </p>
      )}
      {state.status === 'failed' && (
        <>
          <p className={css.hint} role="alert">
            {t('entryPresetLoadFailed')}
          </p>
          <div>
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => void controller.refresh()}>
              {t('entryPresetRetry')}
            </Button>
          </div>
        </>
      )}
      {state.status === 'unavailable' && <p className={css.hint}>{labels.unavailable}</p>}
    </div>
  )
}
