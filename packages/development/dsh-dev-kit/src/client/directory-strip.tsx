import * as React from 'react'
import { createPortal } from 'react-dom'
import {
  Button,
  IconBranchOutlineRegular,
  IconCopyOutlineRegular,
  IconPinFillRegular,
  Menu,
  Tooltip,
  focusWithoutRing,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { element as h } from './element.ts'
import css from './DirectoryStrip.module.css'
import { CodeGlyph, TerminalGlyph, gitIndicators } from './markers.ts'
import { pathKey, relativeWorkspacePath } from './directory-model.ts'
import type { ClientSnapshot, DirectoryStore } from './directory-types.ts'
import { primaryDirectory } from './primary-directory.ts'
import { useDirectorySnapshot } from './directory-store.ts'
import { useDirectoryLock, type DirectoryLockStore } from './directory-lock.ts'
import { shortcutActions, useMenuConfig, type SurfaceState } from './header-menu.tsx'
import { fallbackText, type Translate } from './locale.ts'
import type { ViewConfig } from './settings.tsx'
import type { createDirectoryStripActions } from './directory-strip-actions.ts'
import { RpxGlyph } from './tree/rpx-controls.tsx'

type StripActions = ReturnType<typeof createDirectoryStripActions>
type StripRow = { path: string; repo: string; branch: string | null | undefined }

export interface DirectoryStripProps {
  store: DirectoryStore
  lockStore: DirectoryLockStore
  surfaceState: SurfaceState
  actions?: StripActions | undefined
  t?: Translate | undefined
  sessionId: string
  visible?: boolean
  /** The same config the menu reads, so both seats list the same directories. */
  form?: ConfigForm<ViewConfig> | undefined
  /** `row` owns a full-width line above the input on narrow layouts. */
  layout?: 'inline' | 'row'
}

/** Until a checkout is used, show the real workspace without inventing a Git identity. */
function workspaceRow(snapshot: ClientSnapshot | undefined): StripRow | undefined {
  const root = snapshot?.workspaceRoot
  if (!root) return undefined
  const directory = snapshot?.agents
    .flatMap((agent) => agent.directories)
    .find((row) => row.presence === 'present' && pathKey(row.path) === pathKey(root))
  const name = root.replace(/\/+$/, '').split('/').pop() || root
  return { path: root, repo: directory?.repo || name, branch: directory?.branch ?? null }
}

function StripButton({
  sessionId,
  row,
  actions,
  config,
  workspaceRoot,
  t,
  openTree,
  children,
}: React.PropsWithChildren<{
  sessionId: string
  row: StripRow
  actions: StripActions | undefined
  config: ViewConfig | undefined
  workspaceRoot: string | null | undefined
  t: Translate
  openTree: () => void
}>) {
  const targetKey = JSON.stringify([
    sessionId,
    row.path,
    row.branch,
    workspaceRoot,
    config?.showTerminalAction,
    config?.showCodeServerAction,
    config?.codeServerSidebarTab,
    config?.agentFileTree,
    config?.rpx?.enabled,
    config?.rpx?.stateDirectory,
  ])
  const [point, setPoint] = React.useState<{ x: number; y: number; targetKey: string }>()
  const trigger = React.useRef<HTMLButtonElement>(null)
  const menuFocus = React.useRef<EventTarget>()
  const returnFocus = React.useCallback(() => trigger.current, [])
  const isExternalTrigger = React.useCallback((node: Node) => trigger.current?.contains(node) === true, [])
  const pending = React.useRef<AbortController>()
  const close = React.useCallback(() => setPoint(undefined), [])
  React.useLayoutEffect(() => () => pending.current?.abort(), [targetKey, actions])
  React.useLayoutEffect(() => {
    if (!point || point.targetKey === targetKey) return
    const button = trigger.current
    if (button && button.ownerDocument.activeElement === menuFocus.current) {
      focusWithoutRing(button, { preventScroll: true })
    }
    close()
  }, [point, targetKey, close])
  const open = point !== undefined
  React.useLayoutEffect(() => {
    if (!open) return
    const onContextMenu = (event: MouseEvent): void => {
      if (!(event.target instanceof Node) || !isExternalTrigger(event.target)) close()
    }
    document.addEventListener('contextmenu', onContextMenu, true)
    const unsubscribe = actions?.onHostMenuOpen?.(close)
    return () => {
      document.removeEventListener('contextmenu', onContextMenu, true)
      unsubscribe?.()
    }
  }, [open, actions, close, isExternalTrigger])
  const openAt = (x: number, y: number): void => {
    pending.current?.abort()
    actions?.closeHostMenu?.()
    setPoint({ x, y, targetKey })
  }
  const label = row.branch ? `${row.repo} @ ${row.branch}` : row.repo
  const button = h(
    Tooltip,
    { label: row.path, portal: true, side: 'top', delayMs: 200, disabled: point !== undefined },
    h(
      Button,
      {
        ref: trigger,
        variant: 'ghost',
        size: 'sm',
        className: css.stripButton,
        'data-dev-kit': 'directory-strip-button',
        'aria-label': `${t('stripAria')}: ${label}`,
        ...(actions
          ? {
              'aria-haspopup': 'menu' as const,
              'aria-expanded': point !== undefined,
              'aria-keyshortcuts': 'Shift+F10',
              onContextMenu: (event: React.MouseEvent<HTMLButtonElement>) => {
                event.preventDefault()
                event.stopPropagation()
                openAt(event.clientX, event.clientY)
              },
              onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => {
                if (event.key !== 'ContextMenu' && (event.key !== 'F10' || !event.shiftKey)) return
                event.preventDefault()
                event.stopPropagation()
                const { left, bottom } = event.currentTarget.getBoundingClientRect()
                openAt(left, bottom)
              },
            }
          : {}),
        onClick: () => {
          pending.current?.abort()
          close()
          openTree()
        },
      },
      children,
    ),
  )
  if (!actions) return button

  const items: MenuEntry[] = []
  const { terminal, codeServer } = shortcutActions(config)
  if (terminal) items.push({ id: 'terminal', label: t('terminal'), icon: TerminalGlyph() })
  if (codeServer)
    items.push({
      id: 'code-server',
      label: t('codeServer'),
      icon: CodeGlyph(),
      submenu: [
        ...(config?.codeServerSidebarTab !== false ? [{ id: 'sidebar', label: t('sidebarMode') }] : []),
        { id: 'newTab', label: t('newTabMode') },
      ],
    })
  if (config?.agentFileTree !== false && config?.rpx?.enabled !== false)
    items.push({ id: 'rpx', label: t('agentTreeRpxTitle'), icon: RpxGlyph() })
  if (items.length) items.push({ id: 'copy', type: 'separator' })
  const relative = relativeWorkspacePath(row.path, workspaceRoot)
  items.push({ id: 'absolute', label: t('copyAbsolutePath'), icon: h(IconCopyOutlineRegular, { size: 14 }) })
  if (relative !== row.path) {
    items.push({ id: 'relative', label: t('copyRelativePath'), icon: h(IconCopyOutlineRegular, { size: 14 }) })
  }
  if (row.branch) items.push({ id: 'branch', label: t('copyBranch'), icon: h(IconBranchOutlineRegular, { size: 14 }) })

  const select = async (id: string): Promise<void> => {
    close()
    pending.current?.abort()
    const { signal } = (pending.current = new AbortController())
    // A focused composer can belong to a thread rather than the main Session.
    // Compare the main binding with its captured identity, not the target id.
    const mainSession = actions.mainSession()
    const current = () => !signal.aborted && actions.mainSession() === mainSession
    let lastMessage: string | undefined
    const notify = (message: string): void => {
      if (!current() || lastMessage === message) return
      lastMessage = message
      actions.notify(message)
    }
    const target = {
      path: row.path,
      isDir: true,
      sessionId,
      fail: notify,
      navigation: { signal, current, prepare: () => actions.prepare(sessionId, signal), accepted: () => {} },
    }
    const copy = id === 'absolute' ? row.path : id === 'relative' ? relative : id === 'branch' ? row.branch : null
    if (copy) {
      try {
        await navigator.clipboard.writeText(copy)
        notify(t(id === 'branch' ? 'copiedBranch' : 'copied'))
      } catch {
        notify(t('clipboardUnavailable'))
      }
      return
    }
    try {
      if (id === 'rpx') await actions.openRpx(sessionId, row.path, signal, current)
      else if (id === 'terminal') await actions.terminal(target)
      else if (id === 'sidebar' || id === 'newTab') await actions.openCodeServer({ ...target, child: id })
    } catch (error) {
      notify(error instanceof Error ? error.message : t('actionFailed'))
    }
  }
  return h(
    React.Fragment,
    null,
    button,
    // Menu makes its cursor anchor a fixed zero-size box. Keep that box out of
    // the composer (and any of its containing blocks), not around the label.
    createPortal(
      h(
        'span',
        {
          className: css.menuAnchor,
          onFocusCapture: (event: React.FocusEvent) => {
            menuFocus.current = event.target
          },
        },
        h(Menu, {
          open,
          anchorPoint: point,
          anchor: null,
          returnFocus,
          isExternalTrigger,
          contextual: true,
          autoFocus: true,
          portal: true,
          compact: true,
          items,
          onClose: close,
          onSelect: (id: string) => void select(id),
        }),
      ),
      document.body,
    ),
  )
}

export function DirectoryStrip({
  store,
  lockStore,
  surfaceState,
  actions,
  t = fallbackText,
  sessionId,
  visible = true,
  form,
  layout = 'inline',
}: DirectoryStripProps) {
  const { value: config } = useMenuConfig(form)
  const data = useDirectorySnapshot(store, sessionId, visible)
  const pin = useDirectoryLock(lockStore, sessionId, visible)
  // Wait for the pin before the first paint; a failed read still allows the normal ranking.
  if (pin.status === 'loading' || pin.status === 'capacity' || data.status !== 'ready') return null
  const primary = primaryDirectory(data.snapshot, pin.lock?.path, { workspaceOnly: config?.workspaceOnly !== false })
  const row = primary?.row ?? workspaceRow(data.snapshot)
  if (!row) return null
  const workspaceRoot = data.snapshot?.workspaceRoot
  const status = data.snapshot?.gitStatus?.[row.path]
  return h(
    'div',
    {
      className: layout === 'row' ? `${css.strip} ${css.stripRow}` : css.strip,
      'data-dev-kit': 'directory-strip',
      'data-layout': layout,
    },
    h(
      StripButton,
      {
        sessionId,
        row,
        config,
        workspaceRoot,
        actions: visible ? actions : undefined,
        t,
        openTree: () => surfaceState.open(sessionId),
      },
      primary?.reason === 'locked'
        ? h(
            'span',
            { key: 'pin', className: css.lock, 'aria-hidden': true, title: t('pinnedLeading') },
            h(IconPinFillRegular, { size: 12 }),
          )
        : null,
      h('span', { key: 'repo', className: css.repo }, row.repo),
      row.branch ? h('span', { key: 'at', className: css.separator, 'aria-hidden': true }, '@') : null,
      row.branch ? h('span', { key: 'branch', className: css.branch }, row.branch) : null,
      h('span', { key: 'git', className: css.git }, ...gitIndicators(status, t)),
    ),
  )
}
