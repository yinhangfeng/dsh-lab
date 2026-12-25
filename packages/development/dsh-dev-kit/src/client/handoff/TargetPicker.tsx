/**
 * Destination picker: one trigger row and a searchable roster of Sessions.
 *
 * The Host's UI kit ships an input and menu material but no combobox, so this
 * composes them: a button that names the current destination, and a popover whose
 * first row filters the roster. The filter matches title, category and Workspace —
 * the three things a reader remembers about the Session they want. A native
 * `<select>` could only type-ahead on the first letters and never filtered, which
 * made a long roster unusable.
 *
 * "New Session" is the first option rather than a second tab: the dialog asks one
 * question — where does this go — and a new Session is one answer to it. The
 * roster keeps the Workspace grouping and the running marker; the category lives
 * in the option text, so the trigger is the only place that repeats it.
 */
import * as React from 'react'
import { IconChevronDownOutlineRegular, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { filterTargets, groupTargets, type HandoffTarget } from './model.ts'
import type { HandoffTranslate } from './HandoffDialog.tsx'
import css from './handoff.module.css'

export interface TargetPickerProps {
  readonly t: HandoffTranslate
  /** Prefix for the popover's own element ids. */
  readonly id: string
  readonly targets: readonly HandoffTarget[]
  /** The chosen Session; `null` is the new-Session destination. */
  readonly targetId: string | null
  readonly disabled: boolean
  readonly onTarget: (id: string | null) => void
}

/** The one-line name a roster row and the trigger share. */
export function targetLabel(row: HandoffTarget, t: HandoffTranslate): string {
  const name = row.category === undefined || row.category === '' ? row.title : `${row.title} · ${row.category}`
  return row.running === true ? `${name} · ${t('handoffTargetRunning')}` : name
}

/** One keyboard stop in the popover: the new-Session row or a real target. */
type PickerEntry = { readonly kind: 'new' } | { readonly kind: 'target'; readonly row: HandoffTarget }

export function TargetPicker({ t, id, targets, targetId, disabled, onTarget }: TargetPickerProps) {
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const [active, setActive] = React.useState(0)
  const root = React.useRef<HTMLDivElement>(null)
  const search = React.useRef<HTMLInputElement>(null)
  const chosen = targets.find((row) => row.id === targetId)
  // Focus moves into the popover when it opens, so the filter is the first thing
  // a keyboard reaches and Escape belongs to the popover rather than the dialog.
  React.useEffect(() => {
    if (open) search.current?.focus()
  }, [open])
  React.useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])
  React.useEffect(() => {
    if (!open) return
    const close = (event: PointerEvent) => {
      if (root.current?.contains(event.target as Node) === true) return
      setOpen(false)
    }
    document.addEventListener('pointerdown', close, true)
    return () => document.removeEventListener('pointerdown', close, true)
  }, [open])
  const matches = React.useMemo(() => filterTargets(targets, query), [targets, query])
  const groups = React.useMemo(() => groupTargets(matches), [matches])
  // Keyboard order is the visible order: the new-Session row, then groups in
  // roster order, rows inside them. The new row is never filtered out.
  const entries = React.useMemo<readonly PickerEntry[]>(
    () => [{ kind: 'new' }, ...groups.flatMap(([, rows]) => rows.map((row): PickerEntry => ({ kind: 'target', row })))],
    [groups],
  )
  React.useEffect(() => {
    setActive(0)
  }, [query, open])
  const chooseNew = () => {
    onTarget(null)
    setOpen(false)
    setQuery('')
  }
  const chooseTarget = (row: HandoffTarget) => {
    onTarget(row.id)
    setOpen(false)
    setQuery('')
  }
  const choose = (entry: PickerEntry) => {
    if (entry.kind === 'new') chooseNew()
    else chooseTarget(entry.row)
  }
  const move = (step: number) => {
    if (entries.length === 0) return
    setActive((index) => Math.min(entries.length - 1, Math.max(0, index + step)))
  }
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      // The dialog closes on Escape too; a closed popover must absorb the first one.
      event.stopPropagation()
      event.preventDefault()
      setOpen(false)
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      move(1)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      move(-1)
      return
    }
    if (event.key === 'Enter') {
      const entry = entries[active]
      if (entry === undefined) return
      event.preventDefault()
      choose(entry)
    }
  }
  // Keep the active row inside the scroll box while arrows walk a long roster.
  React.useEffect(() => {
    if (!open) return
    const entry = entries[active]
    if (entry === undefined) return
    const optionId = entry.kind === 'new' ? `${id}-option-new` : `${id}-option-${entry.row.id}`
    // jsdom has no layout, so the scroll is best-effort rather than required.
    document.getElementById(optionId)?.scrollIntoView?.({ block: 'nearest' })
  }, [active, entries, id, open])
  const triggerLabel =
    targetId === null
      ? t('handoffTargetNew')
      : chosen === undefined
        ? t('handoffTargetPlaceholder')
        : targetLabel(chosen, t)
  const triggerClass = targetId === null || chosen !== undefined ? css.pickerValue : css.pickerPlaceholder
  return (
    <div className={css.pickerRoot} ref={root} data-dev-kit="handoff-target-picker">
      <button
        id={`${id}-target`}
        type="button"
        className={css.picker}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={`${id}-target-list`}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={triggerClass}>{triggerLabel}</span>
        <IconChevronDownOutlineRegular size={12} />
      </button>
      {open && (
        <div className={css.popover} onKeyDown={onKeyDown}>
          <Input
            ref={search}
            className={css.search}
            value={query}
            placeholder={t('handoffTargetSearch')}
            aria-label={t('handoffTargetSearch')}
            aria-controls={`${id}-target-list`}
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          <ul className={css.list} id={`${id}-target-list`} role="listbox" aria-label={t('handoffTarget')}>
            <li
              id={`${id}-option-new`}
              role="option"
              aria-selected={targetId === null}
              className={[css.option, active === 0 ? css.optionActive : '', targetId === null ? css.optionSelected : '']
                .filter((name) => name !== '')
                .join(' ')}
              onPointerMove={() => setActive(0)}
              onClick={chooseNew}
            >
              <span className={css.optionTitle}>{t('handoffTargetNew')}</span>
            </li>
            {groups.map(([workspace, rows]) => (
              <li key={workspace === '' ? '\u0000' : workspace} className={css.group} role="presentation">
                <p className={css.groupLabel}>{workspace === '' ? t('handoffTargetNoWorkspace') : workspace}</p>
                <ul
                  className={css.groupList}
                  role="group"
                  aria-label={workspace === '' ? t('handoffTargetNoWorkspace') : workspace}
                >
                  {rows.map((row) => {
                    const index = entries.findIndex((entry) => entry.kind === 'target' && entry.row.id === row.id)
                    return (
                      <li
                        key={row.id}
                        id={`${id}-option-${row.id}`}
                        role="option"
                        aria-selected={row.id === targetId}
                        className={[
                          css.option,
                          index === active ? css.optionActive : '',
                          row.id === targetId ? css.optionSelected : '',
                        ]
                          .filter((name) => name !== '')
                          .join(' ')}
                        onPointerMove={() => setActive(index)}
                        onClick={() => chooseTarget(row)}
                      >
                        <span className={css.optionTitle}>{targetLabel(row, t)}</span>
                      </li>
                    )
                  })}
                </ul>
              </li>
            ))}
          </ul>
          {matches.length === 0 && (
            <p className={css.hint} role="status">
              {targets.length === 0 ? t('handoffTargetEmpty') : t('handoffTargetNoMatch')}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
