/**
 * The ambient directory strip below the composer.
 *
 * One row, one click target: it names the checkout this Session leads with and opens
 * the same recent-directory menu the header and the Session menu open. It renders
 * nothing while the pin is still loading, so the leading row never changes on screen
 * after the first paint.
 */
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { element as h } from './element.ts'
import css from './DirectoryStrip.module.css'
import { IconPinFillRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { gitIndicators } from './markers.ts'
import { pathKey } from './directory-model.ts'
import type { ClientSnapshot } from './directory-types.ts'
import { primaryDirectory } from './primary-directory.ts'
import { useDirectorySnapshot } from './directory-store.ts'
import { useDirectoryLock, type DirectoryLockStore } from './directory-lock.ts'
import type { DirectoryStore } from './directory-types.ts'
import type { SurfaceState } from './header-menu.tsx'
import { fallbackText, type Translate } from './locale.ts'
import { useMenuConfig } from './header-menu.tsx'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ViewConfig } from './settings.tsx'

export interface DirectoryStripProps {
  store: DirectoryStore
  lockStore: DirectoryLockStore
  surfaceState: SurfaceState
  t?: Translate | undefined
  sessionId: string
  visible?: boolean
  /** The same config the menu reads, so both seats list the same directories. */
  form?: ConfigForm<ViewConfig> | undefined
  /**
   * `inline` rides the ambient row below the composer; `row` owns a full-width row
   * above it on the narrow layout, where it aligns with the composer card's edge.
   */
  layout?: 'inline' | 'row'
}

/**
 * The Session's workspace as a stand-in row.
 *
 * Before the first turn no checkout row exists, and hiding the entry made it appear
 * mid-conversation. The workspace root is a real directory the reader can open, so it
 * leads until activity names a checkout. It is named `repo @ branch` only when that
 * root really is a checkout; otherwise the plain folder name, never a made-up identity.
 */
function workspaceRow(
  snapshot: ClientSnapshot | undefined,
): { path: string; repo: string; branch: string | null } | undefined {
  const root = snapshot?.workspaceRoot
  if (!root) return undefined
  const directory = snapshot?.agents
    .flatMap((agent) => agent.directories)
    .find((row) => row.presence === 'present' && pathKey(row.path) === pathKey(root))
  const name = root.replace(/\/+$/, '').split('/').pop() || root
  return { path: root, repo: directory?.repo || name, branch: directory?.branch ?? null }
}

export function DirectoryStrip({
  store,
  lockStore,
  surfaceState,
  t = fallbackText,
  sessionId,
  visible = true,
  form,
  layout = 'inline',
}: DirectoryStripProps) {
  const config = useMenuConfig(form)
  const data = useDirectorySnapshot(store, sessionId, visible)
  const pin = useDirectoryLock(lockStore, sessionId, visible)
  // The pin decides the leading row, so wait for it rather than reordering after paint.
  // A pin that failed to load is not a reason to hide the strip: the rule still applies.
  if (pin.status === 'loading' || pin.status === 'capacity') return null
  if (data.status !== 'ready') return null
  const primary = primaryDirectory(data.snapshot, pin.lock?.path, {
    workspaceOnly: config.value?.workspaceOnly !== false,
  })
  // No used checkout yet: lead with the workspace instead of rendering nothing.
  const row = primary?.row ?? workspaceRow(data.snapshot)
  if (!row) return null
  const status = data.snapshot?.gitStatus?.[row.path]
  const label = row.branch ? `${row.repo} @ ${row.branch}` : row.repo
  return h(
    'div',
    {
      className: layout === 'row' ? `${css.strip} ${css.stripRow}` : css.strip,
      'data-dev-kit': 'directory-strip',
      'data-layout': layout,
    },
    h(
      Tooltip,
      { key: 'tip', label: row.path, portal: true, side: 'top', delayMs: 200 },
      h(
        Button,
        {
          variant: 'ghost',
          size: 'sm',
          className: css.stripButton,
          'data-dev-kit': 'directory-strip-button',
          'aria-label': `${t('stripAria')}: ${label}`,
          onClick: () => surfaceState.open(sessionId),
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
    ),
  )
}
