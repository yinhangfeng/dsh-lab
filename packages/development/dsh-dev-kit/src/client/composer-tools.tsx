/**
 * The whole Dev Kit group inside the composer tool row.
 *
 * The Host lays that row out as `flex-wrap: wrap`: every extra sibling it gets costs a
 * gap and, on a phone, can push the model picker and the send button onto a second line.
 * One seat instead of four keeps the group's own gaps internal, and the strip itself
 * scrolls horizontally when it still cannot fit — the row never has to wrap for us.
 *
 * Each entry keeps its own switch; a disabled entry simply does not render.
 */
import * as React from 'react'
import type { Translate } from './locale.ts'
import { NetworkSelector } from './network-selector.tsx'
import { QuickCommandButton, type QuickPanelState } from './quick-commands.ts'
import { RepositoryPickerButton, type RepositoryPanelState } from './repository-picker.tsx'
import { HandoffButton } from './handoff/HandoffButton.tsx'
import css from './composer-trigger.module.css'

export interface ComposerToolsProps {
  readonly t: Translate
  readonly sessionId: string
  /** Composer draft, read by the handoff entry so the dialog can prefill it. */
  readonly draft: string
  readonly quickPanelState: QuickPanelState
  readonly repositoryPanelState: RepositoryPanelState
  readonly showQuickCommands: boolean
  readonly showRepository: boolean
  readonly showHandoff: boolean
}

export function ComposerTools({
  t,
  sessionId,
  draft,
  quickPanelState,
  repositoryPanelState,
  showQuickCommands,
  showRepository,
  showHandoff,
}: ComposerToolsProps) {
  return (
    <div className={css.strip} data-dev-kit="composer-tools">
      {showQuickCommands ? (
        <span className={css.entry} data-entry="quick">
          <QuickCommandButton t={t} panelState={quickPanelState} sessionId={sessionId} />
        </span>
      ) : null}
      {showRepository ? (
        <span className={css.entry} data-entry="repository">
          <RepositoryPickerButton t={t} panelState={repositoryPanelState} sessionId={sessionId} />
        </span>
      ) : null}
      <span className={css.entry} data-entry="network">
        <NetworkSelector sessionId={sessionId} t={t} />
      </span>
      {showHandoff ? (
        <span className={css.entry} data-entry="handoff">
          <HandoffButton t={t} sessionId={sessionId} draft={draft} />
        </span>
      ) : null}
    </div>
  )
}
