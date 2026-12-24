/**
 * The composer-side entry: one button that carries what the reader already typed
 * into the handoff dialog.
 *
 * It publishes a request and nothing else — the draft text is read here because
 * the frame-wide dialog cannot see this composer.
 */
import * as React from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Translate } from '../locale.ts'
import { requestHandoff } from './model.ts'

export interface HandoffButtonProps {
  readonly t: Translate
  readonly sessionId: string
  /** The composer text, already expanded from chips by the Host. */
  readonly draft: string
}

export function HandoffButton({ t, sessionId, draft }: HandoffButtonProps) {
  const ready = draft.trim() !== ''
  return (
    <Button
      size="sm"
      variant="ghost"
      disabled={!ready}
      title={t('handoffTitle')}
      onClick={() => requestHandoff(sessionId, draft)}
    >
      {t('handoffTitle')}
    </Button>
  )
}
