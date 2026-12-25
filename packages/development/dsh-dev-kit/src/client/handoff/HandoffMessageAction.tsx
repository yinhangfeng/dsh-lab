/**
 * One "hand off" action in a message's own action row.
 *
 * The row renders under every durable message, so the entry point is exactly
 * where the reader is looking when a turn says something worth moving. The button
 * is an icon, matching the row's other controls; the label lives in the tooltip
 * and the accessible name. All it does is report intent: the frame-wide seat
 * resolves the message text, opens the dialog and performs the delivery.
 */
import * as React from 'react'
import { IconShareOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HandoffTranslate } from './HandoffDialog.tsx'
import css from './handoff.module.css'

export interface HandoffMessageActionProps {
  readonly t: HandoffTranslate
  /** The durable message this row belongs to. */
  readonly messageId: string
  /** Resolves that message's text and opens the dialog. */
  readonly open: (messageId: string) => void
}

export function HandoffMessageAction({ t, messageId, open }: HandoffMessageActionProps) {
  const label = t('handoffMessageAction')
  return (
    <Tooltip label={label} side="bottom">
      <button
        type="button"
        className={css.stripAction}
        data-dev-kit="handoff-message-action"
        aria-label={label}
        onClick={(event) => {
          // The host may wrap a row in its own click target; picking the action
          // must not also open or select the message.
          event.stopPropagation()
          open(messageId)
        }}
      >
        <IconShareOutlineRegular size={16} />
      </button>
    </Tooltip>
  )
}
