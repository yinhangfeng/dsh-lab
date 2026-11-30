/**
 * The one way-out control both phone panels draw.
 *
 * An open drawer and an expanded side card have the same problem from opposite
 * edges: their own collapse control sits at the top of the column, and the phone
 * thumb lives at the bottom. Both therefore carry this glyph at a near corner,
 * pointing the way the panel leaves. It is deliberately quiet — it floats over
 * content — but it is not small: 36px of paint inside a 44px tap target, at
 * four-fifths opacity that comes up on hover, focus, and press. Press matters: a
 * phone never produces hover, so `:active` is what tells a finger it landed.
 */
import type { ReactNode } from 'react'
import { Button, IconChevronRightOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './mobile-corner-close.module.css'

/** What one corner control needs: the tooltip text and the accessible name. */
export interface CornerCloseProps {
  /** Tooltip text, shown on a pointer device. */
  label: string
  /** Accessible name; the only label a touch user gets. */
  ariaLabel: string
  /** Collapses the panel this control belongs to. */
  onClose: () => void
}

/**
 * A small right-pointing way out, quiet until it is reached for.
 * @param props - Localized copy and the collapse action.
 * @returns the control; the caller owns where it sits.
 */
export function CornerClose({ label, ariaLabel, onClose }: CornerCloseProps): ReactNode {
  return (
    <Tooltip label={label} side="top" portal delayMs={300}>
      <Button
        variant="ghost"
        size="sm"
        className={css.button}
        icon={<IconChevronRightOutlineRegular size={16} />}
        aria-label={ariaLabel}
        onClick={onClose}
      />
    </Tooltip>
  )
}
