import * as React from 'react'
import { CodeServerFrame, type CodeServerFrameProps } from './CodeServerFrame.tsx'
import { DirectorySwitcher } from './directory-switcher.tsx'
import {
  KIND,
  validNavigation,
  isValidFolderPath,
  failureMessage,
  type LocaleKey,
  type Result,
} from './code-server-model.ts'
import type { AgentTreeView } from './tree/index.ts'
import type { RpxViewOptions } from './tree/rpx-summary.ts'
import type { Translate } from './locale.ts'
import css from './CodeServerPanel.module.css'

export interface CodeServerPanelProps {
  frame: CodeServerFrameProps
  sessionId: string
  root: string | undefined
  TreeView?: typeof AgentTreeView | undefined
  treeContext: unknown
  treeTranslate: Translate
  onSwitch(path: string): Result<object>
  t?: ((key: LocaleKey) => string) | undefined
  /** The same display settings the task tree reads, so the picker decorates rows alike. */
  viewOptions?: { workspaceOnly?: boolean; gitStatus?: boolean; agentMarkers?: boolean } | undefined
  rpxOptions?: RpxViewOptions | undefined
}

/** The editor tab: the shared directory switcher above a cross-origin code-server frame. */
export function CodeServerPanel({
  frame,
  sessionId,
  root,
  TreeView,
  treeContext,
  treeTranslate,
  onSwitch,
  t,
  viewOptions,
  rpxOptions,
}: CodeServerPanelProps) {
  const translate = (key: LocaleKey): string => (t ? t(key) : failureMessage(key, frame.language))
  // An aborted tab has no frame to keep: re-render so the picker unmounts with it
  // instead of leaving a dialog over a stale Session.
  const [, setSignalTick] = React.useState(0)
  React.useEffect(() => {
    const signal = frame.tab.signal
    if (signal.aborted) return
    const onAbort = () => setSignalTick((value) => value + 1)
    signal.addEventListener('abort', onAbort, { once: true })
    return () => signal.removeEventListener('abort', onAbort)
  }, [frame.tab.signal])
  const params = frame.tab.navigation.params
  const eligible =
    frame.current &&
    !frame.disposed &&
    !frame.tab.signal.aborted &&
    frame.tab.kind === KIND &&
    (params === undefined || validNavigation(params))
  if (!eligible) return <CodeServerFrame {...frame} />
  return (
    <div
      className={css.panel}
      data-dev-kit="code-server-panel"
      hidden={!frame.tab.visible}
      style={{ display: frame.tab.visible ? undefined : 'none' }}
    >
      <DirectorySwitcher
        sessionId={sessionId}
        value={isValidFolderPath(root) ? root : null}
        labels={{
          title: translate('switchDirectory'),
          close: translate('closeSwitch'),
          selected: translate('selectedDirectory'),
          choose: translate('chooseDirectory'),
          cancel: translate('cancelSwitch'),
          confirm: translate('switchDirectory'),
          unavailable: translate('directoryTreeUnavailable'),
        }}
        TreeView={TreeView}
        treeContext={treeContext}
        treeTranslate={treeTranslate}
        disabled={!frame.tab.visible}
        accept={(path) => (isValidFolderPath(path) ? null : translate('invalid-folder'))}
        onSwitch={(path) => {
          const result = onSwitch(path)
          return result.ok ? null : translate(result.reason)
        }}
        viewOptions={viewOptions}
        rpxOptions={rpxOptions}
      />
      <div className={css.content}>
        <CodeServerFrame {...frame} />
      </div>
    </div>
  )
}
