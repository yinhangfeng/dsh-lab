/**
 * The composer-side entry: one icon button that opens the handoff dialog, carrying
 * whatever the reader already typed into it.
 *
 * It publishes a request and nothing else — the draft text is read here because
 * the frame-wide dialog cannot see this composer. The trigger stays enabled on an
 * empty draft: the dialog has its own request field, and a phone composer has no
 * room to insist on typing there first.
 */
import * as React from 'react'
import { Button, IconShareOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Translate } from '../locale.ts'
import css from './handoff.module.css'
import { requestHandoff } from './model.ts'

export interface HandoffButtonProps {
  readonly t: Translate
  readonly sessionId: string
  /** The composer text, already expanded from chips by the Host. */
  readonly draft: string
}

export function HandoffButton({ t, sessionId, draft }: HandoffButtonProps) {
  return (
    <Tooltip label={t('handoffTitle')} delayMs={300}>
      <Button
        size="sm"
        variant="ghost"
        className={css.trigger}
        data-dev-kit="handoff"
        icon={<IconShareOutlineRegular size={16} />}
        aria-label={t('handoffTitle')}
        onClick={() => requestHandoff(sessionId, draft)}
      />
    </Tooltip>
  )
}
