import { pathKey } from './directory-model.ts'
import { createDirectoryLaunchActions, openRpxTab, rpxTabCapability, type createLauncherState } from './header-menu.tsx'
import type { Translate } from './locale.ts'
import { readRpxSummary, rpxConfigPath } from './tree/rpx-summary.ts'
import { requestRpxShortcut } from './tree/rpx-target.ts'

export function createDirectoryStripActions(
  launchers: ReturnType<typeof createLauncherState>,
  {
    sidebar,
    prepare,
    notify,
    mainSession,
    closeHostMenu,
    onHostMenuOpen,
  }: {
    sidebar: () => unknown
    prepare: (sessionId: string, signal: AbortSignal) => boolean | Promise<boolean>
    notify: (message: string) => void
    mainSession: () => string | undefined
    closeHostMenu?: () => void
    onHostMenuOpen?: (close: () => void) => (() => void) | undefined
  },
  t: Translate,
) {
  return {
    ...createDirectoryLaunchActions(launchers, t),
    notify,
    mainSession,
    prepare,
    closeHostMenu,
    onHostMenuOpen,
    async openRpx(sessionId: string, path: string, signal: AbortSignal, current: () => boolean): Promise<void> {
      if (!rpxTabCapability(sidebar())) throw new Error(t('sidebarMissing'))
      // Discover on selection, with the same owner-only Session scope as the RPX panel.
      // The path is matched locally; opening the strip never needs a mounted directory tree.
      const summary = await readRpxSummary(sessionId, signal)
      if (!current()) return
      if (summary.state === 'disabled') throw new Error(t('agentTreeRpxDisabled'))
      if (summary.state !== 'ready') throw new Error(t('agentTreeRpxReadFailed'))
      const key = pathKey(path)
      const directory = key === undefined ? undefined : summary.byPath.get(key)
      if (!directory) throw new Error(t(summary.partial ? 'agentTreeRpxReadFailed' : 'stripRpxMissing'))
      const configPath = rpxConfigPath(directory)
      if (configPath === null) throw new Error(t('agentTreeRpxConfigPathUnavailable'))
      if (summary.panelUrl === null) throw new Error(t('agentTreeRpxPanelUnavailable'))
      if (!rpxTabCapability(sidebar())) throw new Error(t('sidebarMissing'))
      const prepared = await prepare(sessionId, signal)
      if (!current()) return
      if (!prepared || !openRpxTab(sidebar(), sessionId, configPath)) throw new Error(t('sidebarMissing'))
      requestRpxShortcut(sessionId, configPath)
    },
  }
}
