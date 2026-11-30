import * as React from 'react'
import {
  Button,
  IconChevronDownOutlineRegular,
  IconFolderOpenOutlineRegular,
  Modal,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { CodeServerFrame, type CodeServerFrameProps } from './CodeServerFrame.tsx'
import {
  KIND,
  validNavigation,
  isValidFolderPath,
  failureMessage,
  type LocaleKey,
  type Result,
  type FailureReason,
} from './code-server-model.ts'
import { pathKey } from './directory-model.ts'
import type { AgentTreeView } from './tree/index.ts'
import type { TreeSnapshotData } from './tree/snapshot.ts'
import type { Translate } from './locale.ts'
import css from './CodeServerPanel.module.css'

export interface CodeServerPanelProps {
  frame: CodeServerFrameProps
  sessionId: string
  root: string | undefined
  TreeView?: typeof AgentTreeView | undefined
  treeContext: unknown
  treeData: TreeSnapshotData
  treeTranslate: Translate
  open: boolean
  onOpenChange(open: boolean): void
  onSwitch(path: string): Result<object>
  onRetry(): void
  t?: ((key: LocaleKey) => string) | undefined
}

/** The existing workspace-rooted Agent tree, in an instance-owned directory-picking Modal. */
export function CodeServerPanel({
  frame,
  sessionId,
  root,
  TreeView,
  treeContext,
  treeData,
  treeTranslate,
  open,
  onOpenChange,
  onSwitch,
  onRetry,
  t,
}: CodeServerPanelProps) {
  const trigger = React.useRef<HTMLButtonElement>(null)
  const [selectedPath, setSelectedPath] = React.useState<string>()
  const [expanded, setExpanded] = React.useState<string[]>([])
  const [error, setError] = React.useState<FailureReason>()
  const [ended, setEnded] = React.useState(frame.tab.signal.aborted)
  const translate = (key: LocaleKey): string => (t ? t(key) : failureMessage(key, frame.language))
  const params = frame.tab.navigation.params
  const eligible =
    frame.current &&
    !frame.disposed &&
    !ended &&
    !frame.tab.signal.aborted &&
    frame.tab.kind === KIND &&
    (params === undefined || validNavigation(params))
  const showing = eligible && frame.tab.visible
  const epoch = React.useMemo(
    () => ({ controller: new AbortController() }),
    [open, showing, sessionId, frame.tab.signal, TreeView, treeData.workspaceRoot],
  )
  const latestData = React.useRef(treeData)
  latestData.current = treeData
  React.useLayoutEffect(() => {
    // Each setup owns a fresh controller, including StrictMode's setup replay.
    epoch.controller.abort()
    const controller = new AbortController()
    epoch.controller = controller
    setEnded(frame.tab.signal.aborted)
    if (!open || !showing) controller.abort()
    else {
      setSelectedPath(root)
      setError(undefined)
    }
    const abort = () => {
      controller.abort()
      setEnded(true)
    }
    frame.tab.signal.addEventListener('abort', abort, { once: true })
    return () => {
      controller.abort()
      frame.tab.signal.removeEventListener('abort', abort)
    }
  }, [epoch, frame.tab.signal])
  const currentDialog = (): boolean =>
    open &&
    showing &&
    !epoch.controller.signal.aborted &&
    !frame.tab.signal.aborted &&
    latestData.current.sessionId === sessionId
  const ready = currentDialog() && treeData.status === 'ready' && TreeView !== undefined
  const close = (): void => {
    epoch.controller.abort()
    onOpenChange(false)
  }
  if (!eligible) return <CodeServerFrame {...frame} />
  return (
    <div
      className={css.panel}
      data-dev-kit="code-server-panel"
      hidden={!frame.tab.visible}
      style={{ display: frame.tab.visible ? undefined : 'none' }}
    >
      <div className={css.toolbar} role="toolbar" aria-label={translate('switchDirectory')}>
        <Tooltip label={root ?? translate('switchDirectory')} portal side="bottom">
          <Button
            ref={trigger}
            variant="ghost"
            size="sm"
            className={css.trigger}
            aria-label={`${translate('switchDirectory')}${root ? `: ${root}` : ''}`}
            aria-haspopup="dialog"
            aria-expanded={open && showing}
            disabled={!showing}
            onClick={() => {
              trigger.current?.focus({ preventScroll: true })
              // Reset before mounting the tree, so its one-time ancestor reveal
              // cannot mistake the previous dialog's expansion for this one.
              setExpanded([])
              setSelectedPath(root)
              setError(undefined)
              onOpenChange(true)
            }}
          >
            <IconFolderOpenOutlineRegular size={14} />
            <span className={css.path}>{root ?? translate('switchDirectory')}</span>
            <IconChevronDownOutlineRegular size={12} />
          </Button>
        </Tooltip>
      </div>
      <div className={css.content}>
        <CodeServerFrame {...frame} />
      </div>
      <Modal
        open={open && showing}
        title={translate('switchDirectory')}
        closeLabel={translate('closeSwitch')}
        className={css.dialog}
        contentClassName={css.dialogContent}
        onClose={close}
        footer={
          <div className={css.footer}>
            <div className={css.selectedPath} title={selectedPath}>
              {translate('selectedDirectory')}: {selectedPath ?? translate('chooseDirectory')}
            </div>
            {error ? (
              <div role="alert" className={css.notice}>
                {translate(error)}
              </div>
            ) : null}
            <div className={css.dialogActions}>
              <Button variant="ghost" size="sm" data-modal-autofocus onClick={close}>
                {translate('cancelSwitch')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={!ready || !isValidFolderPath(selectedPath)}
                onClick={() => {
                  if (
                    !currentDialog() ||
                    latestData.current.status !== 'ready' ||
                    !TreeView ||
                    !isValidFolderPath(selectedPath)
                  )
                    return
                  if (pathKey(selectedPath) === pathKey(root)) {
                    close()
                    return
                  }
                  const result = onSwitch(selectedPath)
                  if (result.ok) close()
                  else setError(result.reason)
                }}
              >
                {translate('switchDirectory')}
              </Button>
            </div>
          </div>
        }
      >
        <div className={css.tree} data-dev-kit="code-server-directory-tree">
          {TreeView ? (
            <TreeView
              key={sessionId}
              ctx={treeContext}
              scope={{ sessionId, ...(treeData.workspaceRoot ? { cwd: treeData.workspaceRoot } : {}) }}
              data={treeData}
              onRetry={onRetry}
              visible={open && showing}
              t={treeTranslate}
              expanded={expanded}
              revealed={[]}
              onToggleDir={(path) => {
                if (currentDialog())
                  setExpanded((paths) =>
                    paths.includes(path) ? paths.filter((item) => item !== path) : [...paths, path],
                  )
              }}
              onOpenFile={() => {}}
              directoryPicker={{
                selectedPath,
                onSelect: (path) => {
                  if (!currentDialog() || latestData.current.status !== 'ready') return
                  if (!isValidFolderPath(path)) {
                    setSelectedPath(undefined)
                    setError('invalid-folder')
                    return
                  }
                  setError(undefined)
                  setSelectedPath(path)
                },
              }}
            />
          ) : (
            <div className={css.notice} role="alert">
              {translate('directoryTreeUnavailable')}
            </div>
          )}
        </div>
      </Modal>
    </div>
  )
}
