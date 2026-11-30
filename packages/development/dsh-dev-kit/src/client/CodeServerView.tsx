import * as React from 'react'
import {
  SANDBOX,
  codeServerUrl,
  embedReason,
  failureMessage,
  isValidFolderPath,
  type FailureReason,
} from './code-server-model.ts'

/**
 * code-server shares the page's host on its own port, so the frame is cross-origin and both
 * clipboard policies have to be delegated explicitly — the same rule the right-panel tab follows.
 */
const FRAME_ALLOW = 'fullscreen; clipboard-read; clipboard-write'
const FRAME_STYLE = 'display:block;width:100%;height:100%;min-width:0;min-height:0;border:0'

/**
 * Frames live outside React. The conversation renders only the selected View, so a frame owned by
 * the View component would be destroyed whenever the reader switches back to 对话 and boot
 * code-server again on return. Moving an iframe to another parent keeps its browsing context, so
 * an inactive frame parks in a hidden vault instead of unmounting; only plugin disposal releases it.
 */
const frames = new Map<string, HTMLIFrameElement>()
let vault: HTMLDivElement | undefined

function parked(): HTMLDivElement {
  if (vault === undefined) {
    vault = document.createElement('div')
    vault.setAttribute('data-dev-kit-code-server-vault', '')
    vault.style.display = 'none'
    document.body.append(vault)
  }
  return vault
}

function acquireFrame(key: string, url: string): HTMLIFrameElement {
  const existing = frames.get(key)
  if (existing !== undefined) return existing
  const frame = document.createElement('iframe')
  frame.title = 'code-server'
  frame.src = url
  frame.setAttribute('sandbox', SANDBOX)
  frame.setAttribute('referrerpolicy', 'no-referrer')
  frame.setAttribute('allow', FRAME_ALLOW)
  frame.setAttribute('allowfullscreen', '')
  frame.style.cssText = FRAME_STYLE
  frames.set(key, frame)
  return frame
}

/** Release every parked or shown frame; the plugin owns them for its whole lifetime. */
export function releaseCodeServerFrames(): void {
  for (const frame of frames.values()) frame.remove()
  frames.clear()
  vault?.remove()
  vault = undefined
}

export interface CodeServerViewProps {
  sessionId: string
  /** The Session's workspace root, or undefined while the catalog has not resolved it. */
  root: string | undefined
  pageOrigin: string
  config: unknown
  translate?: ((reason: FailureReason) => string) | undefined
  language?: string | undefined
}

/**
 * The conversation View of code-server: one frame for the Session workspace, no directory picker.
 * Anything that needs to choose another folder belongs to the right-panel tab, which owns that
 * navigation; this View only ever shows the workspace the Session already works in.
 */
export function CodeServerView({
  sessionId,
  root,
  pageOrigin,
  config,
  translate,
  language,
}: CodeServerViewProps): React.JSX.Element {
  const host = React.useRef<HTMLDivElement | null>(null)
  const target = isValidFolderPath(root) ? codeServerUrl(pageOrigin, config, root) : undefined
  const blocked = target?.ok ? embedReason(pageOrigin, target.origin) : null
  const url = target?.ok && blocked === null ? target.url : undefined
  React.useEffect(() => {
    const container = host.current
    if (container === null || url === undefined) return
    const frame = acquireFrame(`${sessionId}\u0000${url}`, url)
    container.append(frame)
    return () => {
      // Park rather than unmount: a detached iframe would boot code-server again on return.
      parked().append(frame)
    }
  }, [sessionId, url])
  const reason = (key: FailureReason): string => (translate ? translate(key) : failureMessage(key, language))
  if (!isValidFolderPath(root))
    return (
      <div role="alert" style={{ padding: 12, overflowWrap: 'anywhere' }}>
        {reason('directory-unavailable')}
      </div>
    )
  if (target === undefined || !target.ok)
    return (
      <div role="alert" style={{ padding: 12, overflowWrap: 'anywhere' }}>
        {reason(target?.reason ?? 'invalid-config')}
      </div>
    )
  if (blocked !== null)
    return (
      <div role="alert" style={{ padding: 12, overflowWrap: 'anywhere' }}>
        {reason(blocked)}
      </div>
    )
  return <div ref={host} style={{ display: 'flex', flex: 1, minWidth: 0, minHeight: 0, height: '100%' }} />
}
