import * as React from 'react'
import {
  KIND,
  SANDBOX,
  codeServerUrl,
  embedReason,
  failureMessage,
  isValidFolderPath,
  validNavigation,
  type FailureReason,
} from './code-server-model.ts'

export interface CodeServerFrameProps {
  tab: { signal: AbortSignal; kind: string; visible: boolean; navigation: { params: unknown } }
  current: boolean
  disposed: boolean
  config: unknown
  /** Public Session workspace root, used only when the guide supplied no navigation. */
  defaultRoot?: string | undefined
  /** A checked, user-selected directory for this view; never written into Host navigation. */
  selectedRoot?: string | undefined
  pageOrigin: string
  language?: string | undefined
  t?: ((reason: FailureReason) => string) | undefined
}

/** Rebuild the iframe URL from checked folder + connection settings on every render, never nav.url. */
export function CodeServerFrame({
  tab,
  current,
  disposed,
  config,
  defaultRoot,
  selectedRoot,
  pageOrigin,
  language,
  t,
}: CodeServerFrameProps): React.JSX.Element | null {
  const [ended, setEnded] = React.useState(tab.signal.aborted)
  const [workspaceRoot, setWorkspaceRoot] = React.useState<string | undefined>(() =>
    current && isValidFolderPath(defaultRoot) ? defaultRoot : undefined,
  )
  React.useEffect(() => {
    if (!disposed && current && !tab.signal.aborted && workspaceRoot === undefined && isValidFolderPath(defaultRoot))
      setWorkspaceRoot(defaultRoot)
  }, [disposed, current, tab.signal, workspaceRoot, defaultRoot])
  React.useEffect(() => {
    setEnded(tab.signal.aborted)
    const abort = (): void => setEnded(true)
    tab.signal.addEventListener('abort', abort, { once: true })
    return () => tab.signal.removeEventListener('abort', abort)
  }, [tab.signal])
  const translate = (reason: FailureReason): string => (t ? t(reason) : failureMessage(reason, language))
  const failed = (reason: FailureReason): React.JSX.Element => (
    <div role="alert" style={{ padding: 12, overflowWrap: 'anywhere' }}>
      {translate(reason)}
    </div>
  )
  if (disposed || ended || tab.signal.aborted) return failed('cancelled')
  if (!current) return failed('stale-session')
  if (tab.kind !== KIND) return failed('invalid-navigation')
  const params = tab.navigation.params
  // The public guide opens a tab without params. Only that absence uses the
  // Session workspace; malformed saved/explicit navigation never falls back.
  if (params !== undefined && !validNavigation(params)) return failed('invalid-navigation')
  const root = selectedRoot ?? (params === undefined ? workspaceRoot : params.root)
  if (params === undefined && !isValidFolderPath(root)) return failed('directory-unavailable')
  const target = codeServerUrl(pageOrigin, config, root)
  if (!target.ok) return failed(target.reason)
  const blocked = embedReason(pageOrigin, target.origin)
  if (blocked) return failed(blocked)
  // Keep the same browsing context while another tab is selected. The Host's
  // keepMounted registration owns retention; close, disposal and stale Sessions
  // still release the iframe above.
  return (
    <iframe
      key={target.url}
      src={target.url}
      title="code-server"
      sandbox={SANDBOX}
      referrerPolicy="no-referrer"
      // code-server sits on the same host as the page but on its own port, so it is a
      // cross-origin frame: `clipboard-read`/`clipboard-write` default to `self` and would
      // otherwise be denied inside the frame, which is what makes the embedded VS Code
      // report "Unable to read from the browser's clipboard" when pasting into a terminal.
      allow="fullscreen; clipboard-read; clipboard-write"
      allowFullScreen
      hidden={!tab.visible}
      style={{
        display: tab.visible ? 'block' : 'none',
        width: '100%',
        height: '100%',
        minWidth: 0,
        minHeight: 0,
        flex: 1,
        border: 0,
      }}
    />
  )
}
