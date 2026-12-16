/**
 * One directory switcher for both embedded pages.
 *
 * code-server and the RPX console each show a single directory and each need the
 * same "show another folder" affordance. Sharing the trigger row, the Modal and
 * the workspace tree keeps the two tabs from drifting apart; a caller only says
 * which candidates it accepts and what switching means.
 */
import * as React from 'react'
import {
  Button,
  IconChevronDownOutlineRegular,
  IconFolderOpenOutlineRegular,
  Modal,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { usePickerDirectories } from './directory-picker.ts'
import { pathKey } from './directory-model.ts'
import { treeSnapshotData } from './tree/snapshot.ts'
import type { AgentTreeView } from './tree/index.ts'
import type { RpxViewOptions } from './tree/rpx-summary.ts'
import type { Translate } from './locale.ts'
import css from './DirectorySwitcher.module.css'

export interface DirectorySwitcherLabels {
  /** Toolbar and dialog title; also the trigger's accessible name. */
  title: string
  close: string
  selected: string
  choose: string
  cancel: string
  confirm: string
  /** Shown instead of the tree when the explorer module is unavailable. */
  unavailable: string
}

export interface DirectorySwitcherProps {
  sessionId: string
  /** The directory the page shows; null while nothing usable is selected. */
  value: string | null
  labels: DirectorySwitcherLabels
  TreeView?: typeof AgentTreeView | undefined
  treeContext: unknown
  treeTranslate: Translate
  /** Right-aligned controls sharing the trigger's toolbar row. */
  actions?: React.ReactNode
  /** A parked tab or a stale Session closes the dialog and disables the trigger. */
  disabled?: boolean
  /** Rejects a candidate with a message instead of making it the selection. */
  accept?: ((path: string) => string | null) | undefined
  /** Applies the selection: null closes the dialog, a message keeps it open. */
  onSwitch: (path: string) => string | null
  viewOptions?: { workspaceOnly?: boolean; gitStatus?: boolean; agentMarkers?: boolean } | undefined
  /** RPX settings for the tree's directory badges; disabled hides them. */
  rpxOptions?: RpxViewOptions | undefined
}

export function DirectorySwitcher(props: DirectorySwitcherProps) {
  const { sessionId, value, labels, TreeView, treeContext, treeTranslate, actions, onSwitch } = props
  const disabled = props.disabled === true
  const trigger = React.useRef<HTMLButtonElement>(null)
  const [open, setOpen] = React.useState(false)
  const [epoch, setEpoch] = React.useState(0)
  const [selectedPath, setSelectedPath] = React.useState<string>()
  const [expanded, setExpanded] = React.useState<string[]>([])
  const [error, setError] = React.useState<string>()
  const showing = open && !disabled
  // Only an open dialog reads the snapshot, and it owns that read alone.
  const directories = usePickerDirectories(sessionId, showing && TreeView !== undefined)
  const data = treeSnapshotData(
    sessionId,
    directories.snapshot,
    directories.status === 'idle' ? 'loading' : directories.status,
    props.viewOptions,
  )
  const ready = showing && data.status === 'ready' && TreeView !== undefined
  /**
   * One epoch per dialog. A tree that outlived its dialog — hidden tab, Session
   * switch, cancel — can still fire a late callback; the captured epoch drops it.
   */
  const latest = React.useRef({ epoch, sessionId, showing, ready })
  latest.current = { epoch, sessionId, showing, ready }
  const currentDialog = (token: number): boolean =>
    latest.current.epoch === token &&
    latest.current.sessionId === sessionId &&
    latest.current.showing &&
    latest.current.ready
  const close = React.useCallback(() => {
    setEpoch((token) => token + 1)
    setOpen(false)
  }, [])
  const session = React.useRef(sessionId)
  React.useLayoutEffect(() => {
    const switched = session.current !== sessionId
    session.current = sessionId
    if (open && (switched || disabled)) close()
  }, [sessionId, disabled, open, close])

  const openPicker = (): void => {
    if (disabled) return
    trigger.current?.focus({ preventScroll: true })
    // Reset before mounting the tree, so its one-time ancestor reveal cannot
    // mistake the previous dialog's expansion for this one.
    setExpanded([])
    setSelectedPath(value ?? undefined)
    setError(undefined)
    setEpoch((token) => token + 1)
    setOpen(true)
  }
  const select = (token: number, path: string): void => {
    if (!currentDialog(token)) return
    const message = props.accept?.(path) ?? null
    if (message !== null) {
      setSelectedPath(undefined)
      setError(message)
      return
    }
    setError(undefined)
    setSelectedPath(path)
  }
  const confirm = (token: number): void => {
    if (!currentDialog(token) || selectedPath === undefined) return
    // Confirming the directory already shown is a no-op, not a reload.
    if (value !== null && pathKey(selectedPath) === pathKey(value)) {
      close()
      return
    }
    const message = onSwitch(selectedPath)
    if (message === null) close()
    else setError(message)
  }
  const label = value ?? labels.title
  return (
    <div className={css.bar} data-dev-kit="directory-switcher">
      <div className={css.toolbar} role="toolbar" aria-label={labels.title}>
        <Tooltip label={label} portal side="bottom">
          <Button
            ref={trigger}
            variant="ghost"
            size="sm"
            className={css.trigger}
            data-dev-kit="directory-switcher-trigger"
            aria-label={`${labels.title}${value ? `: ${value}` : ''}`}
            aria-haspopup="dialog"
            aria-expanded={showing}
            disabled={disabled}
            onClick={openPicker}
          >
            <IconFolderOpenOutlineRegular size={14} />
            <span className={css.path}>{label}</span>
            <IconChevronDownOutlineRegular size={12} />
          </Button>
        </Tooltip>
        {actions ? <span className={css.actions}>{actions}</span> : null}
      </div>
      <Modal
        open={showing}
        title={labels.title}
        closeLabel={labels.close}
        className={css.dialog}
        contentClassName={css.dialogContent}
        onClose={close}
        footer={
          <div className={css.footer}>
            <div className={css.selectedPath} title={selectedPath}>
              {labels.selected}: {selectedPath ?? labels.choose}
            </div>
            {error ? (
              <div role="alert" className={css.notice}>
                {error}
              </div>
            ) : null}
            <div className={css.dialogActions}>
              <Button variant="ghost" size="sm" data-modal-autofocus onClick={close}>
                {labels.cancel}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={!ready || selectedPath === undefined}
                onClick={() => confirm(epoch)}
              >
                {labels.confirm}
              </Button>
            </div>
          </div>
        }
      >
        <div className={css.tree} data-dev-kit="directory-switcher-tree">
          {TreeView ? (
            <TreeView
              key={sessionId}
              ctx={treeContext}
              scope={{ sessionId, ...(data.workspaceRoot ? { cwd: data.workspaceRoot } : {}) }}
              data={data}
              onRetry={directories.retry}
              visible={showing}
              t={treeTranslate}
              rpxOptions={props.rpxOptions}
              expanded={expanded}
              revealed={[]}
              onToggleDir={(path) => {
                if (!currentDialog(epoch)) return
                setExpanded((paths) =>
                  paths.includes(path) ? paths.filter((item) => item !== path) : [...paths, path],
                )
              }}
              onOpenFile={() => {}}
              directoryPicker={{
                selectedPath,
                onSelect: (path) => select(epoch, path),
              }}
            />
          ) : (
            <div className={css.notice} role="alert">
              {labels.unavailable}
            </div>
          )}
        </div>
      </Modal>
    </div>
  )
}
