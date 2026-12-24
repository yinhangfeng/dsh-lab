/**
 * The Session-menu entry: hand off this whole Session, with no composer text.
 *
 * It publishes the same request the composer button does and closes its owning
 * menu; the dialog opens with an empty requirement and the whole conversation as
 * the material.
 */
import * as React from 'react'
import { Button, IconShareOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Translate } from '../locale.ts'
import { requestHandoff } from './model.ts'

export interface HandoffMenuEntryProps {
  readonly t: Translate
  readonly sessionId: string
  /** Close the owning More menu; the Host owns when it opens and closes. */
  readonly useMenuOpenState?: () => readonly [boolean, (open: boolean) => void]
}

export function HandoffMenuEntry({ t, sessionId, useMenuOpenState }: HandoffMenuEntryProps) {
  const setOpen = useMenuOpenState?.()[1]
  return (
    <Button
      variant="ghost"
      size="sm"
      role="menuitem"
      icon={<IconShareOutlineRegular size={14} />}
      onClick={() => {
        requestHandoff(sessionId, '')
        setOpen?.(false)
      }}
    >
      {t('handoffTitle')}
    </Button>
  )
}
