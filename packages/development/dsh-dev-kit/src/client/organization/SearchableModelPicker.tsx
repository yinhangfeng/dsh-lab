import * as React from 'react'
import {
  Button,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  Input,
  Menu,
  MenuItemButton,
  observeComposition,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { rankByName } from './rank-by-name.ts'
import css from './searchable-model-picker.module.css'

export interface ModelPickerOption {
  readonly id: string
  readonly label: string
  readonly detail?: string
  readonly searchText?: string
  readonly disabled?: boolean
}

export interface SearchableModelPickerProps {
  readonly id?: string
  readonly label: string
  readonly value: string
  readonly options: readonly ModelPickerOption[]
  readonly onSelect: (id: string) => void
  readonly disabled?: boolean
  readonly invalid?: boolean
  readonly fallbackLabel?: string
  readonly searchPlaceholder: string
  readonly emptyText: string
}

/** A catalog-independent menu: option ids are opaque and selection is an exact lookup. */
export function SearchableModelPicker({
  id,
  label,
  value,
  options,
  onSelect,
  disabled = false,
  invalid,
  fallbackLabel,
  searchPlaceholder,
  emptyText,
}: SearchableModelPickerProps) {
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const triggerRef = React.useRef<HTMLButtonElement>(null)
  const searchRef = React.useRef<HTMLInputElement>(null)
  const contentRef = React.useRef<HTMLDivElement>(null)
  const focusedOption = React.useRef<string | null>(null)
  const composition = React.useRef<ReturnType<typeof observeComposition> | null>(null)
  // Even a retained DOM callback may only select a currently available option.
  const latest = React.useRef({ options, onSelect, disabled })
  latest.current = { options, onSelect, disabled }
  const visible = React.useMemo(
    () =>
      rankByName(
        options.map((option) => ({
          option,
          name: option.searchText ?? `${option.label} ${option.detail ?? ''}`,
          label: option.label,
        })),
        query.trim(),
      ).map(({ option }) => option),
    [options, query],
  )
  const selected = options.find((option) => option.id === value)
  const caption = selected?.label ?? fallbackLabel ?? value
  const showing = open && !disabled
  const close = React.useCallback(() => setOpen(false), [])
  const returnFocus = React.useCallback(() => triggerRef.current, [])

  React.useEffect(() => {
    if (!showing) return
    const observer = observeComposition(document)
    composition.current = observer
    searchRef.current?.focus()
    return () => {
      observer.dispose()
      composition.current = null
      focusedOption.current = null
    }
  }, [showing])
  React.useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])
  React.useLayoutEffect(() => {
    const focusedId = focusedOption.current
    if (!showing || focusedId === null || visible.some((option) => option.id === focusedId && !option.disabled)) return
    // A catalog refresh can remove the focused row. Resume at search rather than
    // leaving focus on the body or retaining an invalid keyboard candidate.
    if (document.activeElement === document.body || contentRef.current?.contains(document.activeElement)) {
      searchRef.current?.focus()
    }
    focusedOption.current = null
  }, [showing, visible])

  const select = (optionId: string): void => {
    const current = latest.current
    if (current.disabled || !current.options.some((option) => option.id === optionId && !option.disabled)) return
    setOpen(false)
    current.onSelect(optionId)
  }
  const searchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (composition.current?.guards(event.nativeEvent)) {
      event.stopPropagation()
      return
    }
    // Menu intentionally walks buttons even when an Input owns focus. Preserve
    // text-editing keys here; arrows up/down and Tab/Shift+Tab use Menu's walk.
    if (['Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
      event.stopPropagation()
      return
    }
    if (event.key !== 'Enter' || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    event.preventDefault()
    event.stopPropagation()
    if (event.repeat) return
    const first = visible.find((option) => !option.disabled)
    if (first === undefined) return
    select(first.id)
    // Search Enter is not a menu-row click, so it does not reach Menu's own
    // post-selection focus restoration. Row activation stays entirely shared.
    triggerRef.current?.focus()
  }

  return (
    <Menu
      open={showing}
      onClose={close}
      returnFocus={returnFocus}
      portal
      dense
      minWidthFromAnchor
      className={css.root}
      listClassName={css.menu}
      anchor={
        <Button
          ref={triggerRef}
          id={id}
          size="sm"
          variant="outline"
          className={css.trigger}
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={showing}
          aria-invalid={invalid}
          disabled={disabled}
          title={caption}
          onClick={() => {
            if (!open) setQuery('')
            setOpen((previous) => !previous)
          }}
          onKeyDown={(event) => {
            if (
              showing ||
              !['ArrowDown', 'ArrowUp'].includes(event.key) ||
              event.ctrlKey ||
              event.altKey ||
              event.metaKey
            )
              return
            event.preventDefault()
            setQuery('')
            setOpen(true)
          }}
        >
          <span className={css.caption}>{caption}</span>
          <IconChevronDownOutlineRegular size={14} className={css.chevron} aria-hidden="true" />
        </Button>
      }
    >
      <div
        ref={contentRef}
        className={css.content}
        role="presentation"
        onBlurCapture={(event) => {
          if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) {
            focusedOption.current = null
          }
        }}
      >
        <div className={css.search} role="presentation">
          <Input
            ref={searchRef}
            className={css.input}
            aria-label={searchPlaceholder}
            placeholder={searchPlaceholder}
            value={query}
            autoComplete="off"
            onFocus={() => {
              focusedOption.current = null
            }}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={searchKeyDown}
          />
        </div>
        <div className={css.results} role="presentation">
          {visible.map((option) => (
            <div
              key={option.id}
              role="presentation"
              onFocusCapture={() => {
                focusedOption.current = option.id
              }}
            >
              <MenuItemButton disabled={option.disabled === true} onSelect={() => select(option.id)}>
                <span className={css.option}>
                  <span className={css.text}>
                    <span className={css.optionLabel} title={option.label}>
                      {option.label}
                    </span>
                    {option.detail !== undefined && (
                      <span className={css.detail} title={option.detail}>
                        {option.detail}
                      </span>
                    )}
                  </span>
                  {option.id === value && (
                    <IconCheckOutlineRegular size={14} className={css.check} aria-hidden="true" />
                  )}
                </span>
              </MenuItemButton>
            </div>
          ))}
          {visible.length === 0 && (
            <div className={css.empty} role="status">
              {emptyText}
            </div>
          )}
        </div>
      </div>
    </Menu>
  )
}
