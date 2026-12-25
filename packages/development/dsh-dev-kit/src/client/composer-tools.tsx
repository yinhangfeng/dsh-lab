/**
 * The whole Dev Kit group inside the composer tool row.
 *
 * The Host lays that row out as `flex-wrap: wrap`: every extra sibling it gets costs a
 * gap and, on a phone, can push the model picker and the send button onto a second line.
 * One seat instead of four keeps the group's own gaps internal. The strip takes its
 * content width, so a row with room shows all of it; only when the row still cannot
 * hold the group does the strip scroll sideways — and only then does it fade its edge.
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
  const strip = React.useRef<HTMLDivElement>(null)
  /** True only while the row is too narrow for the group; drives the edge fade. */
  const [scrollable, setScrollable] = React.useState(false)
  const [atEnd, setAtEnd] = React.useState(false)
  React.useLayoutEffect(() => {
    const node = strip.current
    if (node === null) return
    const measure = () => {
      const overflow = node.scrollWidth - node.clientWidth
      setScrollable(overflow > 1)
      setAtEnd(overflow <= 1 || node.scrollLeft >= overflow - 1)
    }
    measure()
    // The row resizes with the window and the entries resize with their labels (a long
    // node name grows the picker), so both have to re-run the measurement.
    const resize = new ResizeObserver(measure)
    resize.observe(node)
    const watchChildren = () => {
      for (const child of Array.from(node.children)) resize.observe(child)
    }
    watchChildren()
    const mutate = new MutationObserver(() => {
      watchChildren()
      measure()
    })
    mutate.observe(node, { childList: true, subtree: true, characterData: true })
    // A plain mouse wheel turns vertically, which an `overflow-x` strip ignores; map it
    // to the sideways scroll so a mouse can reach the rest of the group too.
    const wheel = (event: WheelEvent) => {
      if (node.scrollWidth - node.clientWidth <= 1) return
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
      node.scrollLeft += event.deltaY
      event.preventDefault()
    }
    node.addEventListener('scroll', measure, { passive: true })
    node.addEventListener('wheel', wheel, { passive: false })
    return () => {
      resize.disconnect()
      mutate.disconnect()
      node.removeEventListener('scroll', measure)
      node.removeEventListener('wheel', wheel)
    }
  }, [showQuickCommands, showRepository, showHandoff])
  return (
    <div
      ref={strip}
      className={css.strip}
      data-dev-kit="composer-tools"
      data-scrollable={scrollable ? '' : undefined}
      data-scroll-end={atEnd ? '' : undefined}
    >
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
