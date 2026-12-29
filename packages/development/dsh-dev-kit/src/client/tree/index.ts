/** On-demand Agent explorer. The tab and original mobile Modal share one TreePanel body. */
import * as React from 'react'
import { Button, IconLayersOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Context } from '@deepseek-ai/cordis'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { element as h } from '../element.ts'
import type { Translate } from '../locale.ts'
import type { ViewConfig } from '../settings.tsx'
import { AgentTreeBody } from './agent-tree.tsx'
import { RpxGlyph, RpxPanel, useRpxView } from './rpx-controls.tsx'
import { selectRpxProject } from './rpx-target.ts'
import type { RpxViewOptions } from './rpx-summary.ts'
import { useDialogPrefs } from './dialog-prefs.ts'
import { RPX_TAB_ID, TAB_ID, type BetterSidebarTabs } from './register.ts'
import { attachLocale } from './upstream/client/locales/index.ts'
import type { TreeSnapshotData } from './snapshot.ts'
import type { AgentTreeDataProps } from '../agent-tree-data.tsx'
import type { TreeActionNavigation } from '../tree-action-navigation.ts'

export { TAB_ID } from './register.ts'
export type { DirectoryPicker } from './agent-tree.tsx'

/**
 * The tab glyph: the official stacked-layers icon.
 *
 * The built-in Files tab already uses a folder, so any folder shape here read as
 * the same feature. Stacked layers say "several directories of this task" without
 * borrowing the folder silhouette.
 */
function tabIcon(size: number) {
  return h(IconLayersOutlineRegular, { size })
}

/**
 * The brand wordmark, drawn from outlines so it needs no font.
 *
 * The Host renders one guide entry per tab type and reuses that entry's icon in the
 * tab strip, exactly as the outline tab does with its own glyph, so the same artwork
 * appears in both places. `size` is ignored on purpose: the wordmark keeps its 44:14
 * letterform instead of being squashed into a square slot.
 */
function rpxTabIcon() {
  return RpxGlyph()
}

/** Modal prefs come only from the public settings RPC adapter. No DirectoryStore masquerades as SidebarStore. */
export function AgentTreeView(props: {
  ctx: unknown
  service?: unknown
  scope: { sessionId: string; cwd?: string }
  data: TreeSnapshotData
  onRetry: () => void
  visible: boolean
  t: Translate
  expanded: string[]
  revealed: string[]
  onToggleDir: (path: string) => void
  onReferenceFile?: (path: string, isDir: boolean) => void
  onOpenFile: (path: string) => void
  navigation?: TreeActionNavigation
  directoryPicker?: import('./agent-tree.tsx').DirectoryPicker | undefined
  rpxOptions?: RpxViewOptions | undefined
}) {
  const prefs = useDialogPrefs()
  // A fresh Modal starts filtered, independently of the tab's per-Session preference.
  const [recentOnly, setRecentOnly] = React.useState(true)
  const [rpxAttempt, setRpxAttempt] = React.useState(0)
  // Pickers mark RPX directories too, so the reader is not gated on regular mode.
  const rpx = useRpxView(props.scope.sessionId, props.visible && prefs.status === 'ready', props.rpxOptions, rpxAttempt)
  return h(AgentTreeBody, {
    ...props,
    key: props.scope.sessionId,
    sidebarStore: prefs.store,
    directoryData: props.data,
    rpxView: rpx,
    onRetryRpx: () => setRpxAttempt((value) => value + 1),
    onRetryDirectories: props.onRetry,
    openFile: props.onOpenFile,
    filterOverride: recentOnly,
    onFilterChange: setRecentOnly,
    ...(prefs.status !== 'ready'
      ? {
          bodyNotice: h(
            'div',
            { role: prefs.status === 'error' ? 'alert' : 'status' },
            props.t(prefs.status === 'error' ? 'settingsUnavailable' : 'agentTreeLoading'),
            prefs.status === 'error'
              ? h(Button, { variant: 'ghost', size: 'sm', onClick: prefs.retry }, props.t('retry'))
              : null,
          ),
        }
      : {}),
  })
}

export function createLauncher(
  scope: Context,
  host?: {
    renderData?: (props: AgentTreeDataProps) => React.ReactNode
    /** DevKit config form: lets the RPX tab honor the same switches as the task tree. */
    config?: ConfigForm<ViewConfig> | undefined
  },
) {
  const context = scope as unknown as {
    get?: (name: string) => unknown
    locale?: { bind(namespace: string): Translate }
  }
  const service = context.get?.('betterSidebar') as BetterSidebarTabs | undefined
  if (context.locale !== undefined) {
    try {
      attachLocale(context.locale as never)
    } catch {
      /* keep the built-in locale fallback */
    }
  }
  const t = context.locale?.bind('plugin.dev-kit') ?? ((key: string) => key)
  if (!service || typeof service.registerTab !== 'function') throw new Error('agent-tree-sidebar-unavailable')
  const dispose = service.registerTab({
    id: TAB_ID,
    title: () => t('agentTreeTitle'),
    description: () => t('agentTreeDescription'),
    icon: tabIcon,
    order: 30,
    single: true,
    component: (props: unknown) => {
      const tabProps = props as {
        ctx?: unknown
        store?: unknown
        scope: { sessionId: string; cwd?: string }
        tab?: { visible?: boolean }
        visible?: boolean
        expanded?: string[]
        revealed?: string[]
        onToggleDir?: (path: string) => void
        onReferenceFile?: (path: string, isDir: boolean) => void
      }
      const sessionId = tabProps.scope.sessionId
      const body = (data?: TreeSnapshotData, retry?: () => void, rpxOptions?: RpxViewOptions) =>
        h(AgentTreeBody, {
          ...tabProps,
          ctx: tabProps.ctx,
          key: sessionId,
          // Same reason as the data seat: the tab body is mounted only while its tab
          // exists, and the host's flag would park its own reads and the tree panel.
          visible: true,
          tab: undefined,
          sidebarStore: tabProps.store as never,
          service,
          t,
          ...(data ? { directoryData: data, onRetryDirectories: retry } : {}),
          rpxOptions,
          onOpenRpxTab: (targetSession: string, directories) => {
            const configPath = directories.flatMap((directory) => {
              const path = directory.configPath
              return path === null ? [] : [path]
            })[0]
            if (configPath !== undefined) selectRpxProject(targetSession, configPath)
            service.openTab?.(
              { type: RPX_TAB_ID, id: RPX_TAB_ID, path: configPath ?? '', meta: { dir: false } },
              { sessionId: targetSession },
            )
          },
          openFile: (path: string) =>
            service.openTab?.({ type: 'editor', path, id: `editor:${path}`, meta: { dir: false } }, { sessionId }),
        })
      return host?.renderData
        ? host.renderData({
            sessionId,
            visible: tabProps.visible !== false && tabProps.tab?.visible !== false,
            render: body,
          })
        : body()
    },
  })
  // The RPX tab owns one configuration page at a time and switches projects inside it.
  const disposeRpx = service.registerTab({
    id: RPX_TAB_ID,
    title: () => t('agentTreeRpxTabTitle'),
    description: () => t('agentTreeRpxTabDescription'),
    icon: rpxTabIcon,
    order: 31,
    single: true,
    component: (props: unknown) => {
      const tabProps = props as {
        ctx?: unknown
        scope: { sessionId: string; cwd?: string }
        tab?: { visible?: boolean }
        visible?: boolean
      }
      return h(RpxPanel, {
        sessionId: tabProps.scope.sessionId,
        ctx: tabProps.ctx,
        t,
        visible: tabProps.visible !== false && tabProps.tab?.visible !== false,
        config: host?.config,
        // The same explorer the task tree mounts, so both tabs pick directories one way.
        TreeView: AgentTreeView,
        treeContext: tabProps.ctx,
      })
    },
  })
  return {
    dispose: () => {
      dispose()
      disposeRpx()
    },
  }
}
