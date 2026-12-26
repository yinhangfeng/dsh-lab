/**
 * Destination roster: a filter field and a scrollable list of Sessions.
 *
 * This is deliberately not a popover or a synthetic select: the filter and the
 * list are both visible in the dialog, and the list scrolls inside a fixed-height
 * box. A native radio per row keeps keyboard selection and screen-reader state
 * native. "New Session" is the first row and is never filtered out.
 */
import * as React from 'react'
import { Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { filterTargets, groupTargets, type HandoffTarget } from './model.ts'
import type { HandoffTranslate } from './HandoffDialog.tsx'
import css from './handoff.module.css'

export interface TargetRosterProps {
  readonly t: HandoffTranslate
  /** Prefix for the radio group and its rows. */
  readonly id: string
  readonly targets: readonly HandoffTarget[]
  /** The chosen Session; `null` is the new-Session destination. */
  readonly targetId: string | null
  readonly disabled: boolean
  readonly onTarget: (id: string | null) => void
}

/** The one-line name a roster row shows. */
export function targetLabel(row: HandoffTarget, t: HandoffTranslate): string {
  const name = row.category === undefined || row.category === '' ? row.title : `${row.title} · ${row.category}`
  return row.running === true ? `${name} · ${t('handoffTargetRunning')}` : name
}

export function TargetRoster({ t, id, targets, targetId, disabled, onTarget }: TargetRosterProps) {
  const [query, setQuery] = React.useState('')
  const matches = React.useMemo(() => filterTargets(targets, query), [targets, query])
  const groups = React.useMemo(() => groupTargets(matches), [matches])
  return (
    <div className={css.roster} data-dev-kit="handoff-target-roster">
      <Input
        type="search"
        className={css.rosterSearch}
        value={query}
        placeholder={t('handoffTargetSearch')}
        aria-label={t('handoffTargetSearch')}
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => setQuery(event.currentTarget.value)}
      />
      <div
        className={css.rosterList}
        role="radiogroup"
        aria-label={t('handoffTarget')}
        data-dev-kit="handoff-target-list"
      >
        <label className={css.rosterOption} data-selected={targetId === null ? true : undefined}>
          <input
            type="radio"
            className={css.rosterRadio}
            name={`${id}-target`}
            value="new"
            checked={targetId === null}
            disabled={disabled}
            onChange={() => onTarget(null)}
          />
          <span className={css.rosterName}>{t('handoffTargetNew')}</span>
        </label>
        {groups.map(([workspace, rows]) => (
          <div
            key={workspace === '' ? '\u0000' : workspace}
            className={css.rosterGroup}
            role="group"
            aria-label={workspace === '' ? t('handoffTargetNoWorkspace') : workspace}
          >
            <p className={css.rosterGroupLabel} aria-hidden="true">
              {workspace === '' ? t('handoffTargetNoWorkspace') : workspace}
            </p>
            {rows.map((row) => (
              <label key={row.id} className={css.rosterOption} data-selected={row.id === targetId ? true : undefined}>
                <input
                  type="radio"
                  className={css.rosterRadio}
                  name={`${id}-target`}
                  value={row.id}
                  checked={row.id === targetId}
                  disabled={disabled}
                  onChange={() => onTarget(row.id)}
                />
                <span className={css.rosterName}>{targetLabel(row, t)}</span>
              </label>
            ))}
          </div>
        ))}
        {targets.length === 0 && (
          <p className={css.rosterHint} role="status">
            {t('handoffTargetEmpty')}
          </p>
        )}
        {targets.length > 0 && matches.length === 0 && (
          <p className={css.rosterHint} role="status">
            {t('handoffTargetNoMatch')}
          </p>
        )}
      </div>
    </div>
  )
}
