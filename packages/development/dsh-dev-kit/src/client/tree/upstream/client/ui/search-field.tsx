// @ts-nocheck — vendored from dsh-better-sidebar 0.37.0 (src/client/ui/search-field.tsx)
// at commit ede7f7dc2fe9ea822af932f53b7f925e0de3c03d (tag v0.37.0).
// Regenerate with `node scripts/sync-better-sidebar-tree.mjs`; CI runs the same
// script with --check, so a manual edit fails instead of drifting. Upstream does
// not satisfy this repo's exactOptionalPropertyTypes, hence the file-level opt-out.
import type { InputHTMLAttributes, ReactNode } from 'react'
import { IconCloseOutlineRegular, IconSearchOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import clsx from 'clsx'
/**
 * The shared search field: a 32px host-styled input with a leading glyph and
 * optional trailing actions (clear, submit). Enter/Escape/IME semantics stay
 * with the caller — this component only owns the chrome.
 */
import { forwardRef } from 'react'
import { IconButton } from './kit.tsx'
import css from './search-field.module.css'

/** Props of {@link SearchField}. */
export interface SearchFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'className' | 'size'> {
  /** Leading glyph; the magnifier by default. */
  readonly icon?: ReactNode
  /** Trailing controls (clear, submit) rendered INSIDE the field frame. */
  readonly trailing?: ReactNode
  /** Optional built-in clear button shown when `value` is non-empty. */
  readonly onClear?: () => void
  /** Accessible label for the built-in clear button. */
  readonly clearLabel?: string
  readonly className?: string
  readonly inputClassName?: string
}

/** The one 32px search field used by the tab, the packs and the task windows. */
export const SearchField = forwardRef<HTMLInputElement, SearchFieldProps>((
  { icon, trailing, onClear, clearLabel, className, inputClassName, type = 'text', ...input },
  ref,
) => {
  const hasValue = typeof input.value === 'string'
    ? input.value.length > 0
    : typeof input.value === 'number'
      ? true
      : Array.isArray(input.value) && input.value.length > 0
  const showClear = onClear !== undefined && hasValue && input.disabled !== true
  return (
    <div className={clsx(css.root, className)} role="search">
      <span className={css.icon} aria-hidden="true">{icon ?? <IconSearchOutlineRegular size={14} />}</span>
      <input {...input} ref={ref} type={type} className={clsx(css.input, inputClassName)} />
      {(showClear || trailing !== undefined) && (
        <span className={css.trailing}>
          {showClear && (
            <IconButton
              size="xs"
              icon={<IconCloseOutlineRegular size={12} />}
              label={clearLabel ?? ''}
              onClick={() => { onClear() }}
            />
          )}
          {trailing}
        </span>
      )}
    </div>
  )
})
