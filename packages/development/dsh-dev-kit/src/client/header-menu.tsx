/**
 * The Session-header recent-directory menu and the launcher surfaces it opens.
 *
 * Owns presentation and the mount/unmount gates; every read goes through the
 * directory store, and every launch goes through a public Host capability.
 */
import * as React from 'react'
import { element as h } from './element.ts'
import { rememberRegistrar, forgetRegistrar, loadedRegistrar, subscribeRegistrars } from './registrar-modules.ts'
import type { AgentTreeView } from './tree/index.ts'
import type { TreeActionNavigation, TreeActionRow } from './tree-action-navigation.ts'
import { treeSnapshotData } from './tree/snapshot.ts'
import css from './Menu.module.css'
import {
  Button,
  IconBranchOutlineRegular,
  IconCloseOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconPinFillRegular,
  IconPinOutlineRegular,
  IconRefreshOutlineRegular,
  Menu,
  Modal,
  Tag,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createAgentPress, formatWrittenTime, type AgentInfoTarget } from './agent-info.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { fallbackText, type LocaleKey, type Translate } from './locale.ts'
import { S } from './styles.ts'
import { HIDDEN_SNAPSHOT, hostUrl, useDirectorySnapshot, useDirectorySummary } from './directory-store.ts'
import {
  agentMarkerLabel,
  aggregateRecentDirectories,
  canBrowse,
  checkoutKey,
  currentCwdTargets,
  orderAgentMarkers,
  pathKey,
  relativeWorkspacePath,
} from './directory-model.ts'
import {
  CodeGlyph,
  FolderGlyph,
  TerminalGlyph,
  WrittenGlyph,
  checkoutName,
  currentDirectorySummary,
  fitAgentMarkers,
  gitIndicators,
  gitStatusTitle,
} from './markers.ts'
import { RpxGlyph } from './tree/rpx-controls.tsx'
import { rpxConfigPath } from './tree/rpx-summary.ts'
import { rpxDirectoryOf, rpxHasDirectory, selectRpxProject } from './tree/rpx-target.ts'
import { RPX_TAB_ID } from './tree/register.ts'
import type { ViewConfig } from './settings.tsx'
import type { createLauncher as createTerminalLauncher } from './terminal-launcher.ts'
import type { createLauncher as createCodeLauncher } from './code-server.tsx'
import { record, validPath } from './directory-validation.ts'
import { useDirectoryLock, type DirectoryLockStore, type LockState } from './directory-lock.ts'
import type { ClientAgent, ClientDirectory, DirectoryStore, DirectorySummaryStore, Marker } from './directory-types.ts'

// Supplied by the compiled DSH closure factory, not Node's module loader.
declare const require: { async?: (id: string) => Promise<unknown> }

/**
 * Stand-in for a caller that supplies no pin store (tests, or a Host without the
 * route). It reports "nothing pinned" so every row offers the lock action.
 */
const NO_LOCK: LockState = Object.freeze({ status: 'unavailable', lock: null })
const EMPTY_LOCK_STORE: DirectoryLockStore = {
  // useSyncExternalStore requires a cached snapshot: a fresh object per read loops forever.
  getSnapshot: () => NO_LOCK,
  subscribe: () => () => undefined,
  retain: () => ({ value: NO_LOCK, dispose: () => undefined }),
  set: async () => false,
  dispose: () => undefined,
}

interface NavigationRequest {
  initial: SessionId | undefined
  timer?: ReturnType<typeof setTimeout>
  finish(error?: string): void
}
type TerminalLauncher = ReturnType<typeof createTerminalLauncher>
type CodeLauncher = ReturnType<typeof createCodeLauncher>
interface LauncherValues {
  terminal: TerminalLauncher | undefined
  codeServer: CodeLauncher | undefined
  terminalError: string | undefined
  codeServerError: string | undefined
}
interface LauncherState {
  getSnapshot(): LauncherValues
  subscribe(listener: () => void): () => void
  set(patch: Partial<LauncherValues>): void
  dispose(): void
}
interface BetterSidebar {
  features: string[]
  openTab(tab: { type: string; path: string; id: string; meta: { dir: boolean } }, target: { sessionId: string }): void
  getTab(kind: string): unknown
  isTabEnabled?(kind: string): boolean
}
interface LaunchRow extends Omit<ClientDirectory, 'branch' | 'kind'> {
  key: string
  markerAgents: Marker[]
  branch: string | null | undefined
  kind?: ClientDirectory['kind']
  startOnly?: boolean
}
interface HeaderProps {
  ctx: Context
  store: DirectoryStore
  summaryStore?: DirectorySummaryStore | undefined
  lockStore?: DirectoryLockStore | undefined
  launcherState: LauncherState
  form?: ConfigForm<ViewConfig> | undefined
  t?: Translate | undefined
  sessionId: string
  visible?: boolean
  buttonSize?: 20 | 28 | 36
  displayTitle?: string
  surface?: 'menu' | 'dialog'
  onReferenceFile?: (path: string, isDir: boolean) => void
  surfaceOpen?: boolean
  isSurfaceCurrent?: (() => boolean) | undefined
  surfaceError?: boolean
  onOpenSurface?: (sessionId: string) => void
  onOpenSidebar?: ((sessionId: string) => boolean | Promise<boolean>) | undefined
  onPrepareSidebar?: ((sessionId: string, signal: AbortSignal) => boolean | Promise<boolean>) | undefined
  onSurfaceClose?: (() => void) | undefined
}
interface SurfaceValue {
  open: boolean
  sessionId: string | undefined
  displayTitle: string
  key?: number
  navigationFailed?: boolean
}
export interface SurfaceState {
  subscribe(fn: () => void): () => void
  getSnapshot(): SurfaceValue
  open(sessionId: string, displayTitle?: string): void
  close(): void
  dispose(): void
}
interface SessionItemProps {
  surfaceState: SurfaceState
  summaryStore: DirectorySummaryStore
  sessionId: string
  displayTitle: string
  useMenuOpenState(): readonly [boolean, (open: boolean) => void]
  t: Translate
}

export function folderCapability(better: unknown): better is BetterSidebar {
  if (!record(better)) return false
  const features = better.features
  return (
    Array.isArray(features) &&
    ['targetedOpen', 'tabMeta'].every((feature) => features.includes(feature)) &&
    typeof better.openTab === 'function' &&
    typeof better.getTab === 'function' &&
    !!better.getTab('editor') &&
    (typeof better.isTabEnabled !== 'function' || better.isTabEnabled('editor') !== false)
  )
}

function dirOf(row: { path: string; isDir: boolean }): string {
  return row.isDir ? row.path : row.path.replace(/[\\/][^\\/]*$/, '')
}

/** Both directory menus launch through the same capabilities and failure handling. */
export function createDirectoryLaunchActions(launchers: LauncherState, t: Translate) {
  const fail = (_row: TreeActionRow, reason: string | undefined): never => {
    throw new Error(actionMessage(reason, t))
  }
  const terminal = async (row: TreeActionRow) => {
    if (row.sessionId === undefined) return fail(row, 'cancelled')
    const navigation = row.navigation
    if (navigation && (!navigation.current() || !(await navigation.prepare()) || !navigation.current()))
      return fail(row, 'cancelled')
    const launcher = launchers.getSnapshot().terminal
    if (!launcher) return fail(row, 'terminal-unavailable')
    try {
      const id = await launcher.open(
        row.sessionId as SessionId,
        dirOf(row),
        (reason) => row.fail?.(actionMessage(reason, t)),
        navigation?.signal,
      )
      if (typeof id !== 'string' || id.length === 0) throw new Error('creation')
      if (navigation?.current()) navigation.accepted('terminal')
      return id
    } catch (error) {
      return fail(row, error instanceof Error ? error.message : 'creation')
    }
  }
  /**
   * Open code-server inside DSH or in a browser tab.
   *
   * The launcher already owns both modes: `newTab` goes through `window.open`,
   * anything else opens the embedded frame as a DSH tab. There is no native
   * `browser` tab kind in this build, so the embedded frame is the only way to
   * keep the work inside DSH.
   */
  const openCodeServer = (row: TreeActionRow) => {
    // Opening a submenu parent is not an accepted navigation.
    if (row.navigation && row.child !== 'sidebar' && row.child !== 'newTab') return
    const mode = row.child === 'newTab' ? 'newTab' : 'sidebar'
    const launch = () => {
      if (row.sessionId === undefined || (row.navigation && !row.navigation.current())) return fail(row, 'cancelled')
      const codeServer = launchers.getSnapshot().codeServer
      if (!codeServer) return fail(row, 'code-server-unavailable')
      const result = codeServer.open(
        row.sessionId,
        dirOf(row),
        mode,
        row.navigation?.signal,
        mode === 'newTab' && !!row.navigation,
      )
      if (!result?.ok) return fail(row, result?.reason)
      if (mode === 'sidebar' && row.navigation?.current()) row.navigation.accepted('codeServerSidebar')
      return result
    }
    // Preserve the original synchronous window.open user gesture for newTab.
    if (mode === 'newTab' || !row.navigation) return launch()
    const ready = row.navigation.prepare()
    if (typeof ready === 'boolean') return ready ? launch() : fail(row, 'cancelled')
    return ready.then((ok) => (ok ? launch() : fail(row, 'cancelled')))
  }
  return { terminal, openCodeServer }
}

/** Open (or refocus) the existing per-Session RPX tab. */
export function rpxTabCapability(better: unknown): better is Pick<BetterSidebar, 'openTab'> {
  return (
    record(better) &&
    typeof better.getTab === 'function' &&
    typeof better.openTab === 'function' &&
    !!better.getTab(RPX_TAB_ID) &&
    (typeof better.isTabEnabled !== 'function' || better.isTabEnabled(RPX_TAB_ID) !== false)
  )
}

export function openRpxTab(better: unknown, sessionId: string, configPath: string | null): boolean {
  try {
    if (!rpxTabCapability(better)) return false
    better.openTab({ type: RPX_TAB_ID, path: configPath ?? '', id: RPX_TAB_ID, meta: { dir: true } }, { sessionId })
    return true
  } catch {
    return false
  }
}

/** Register tree row actions in the bundle that owns the shared launchers. */
export function registerTreeFileActions(
  ctx: Context,
  launchers: LauncherState,
  t: Translate,
  /** The branch of the checkout containing a directory, for the copy action. */
  branchOf?: (sessionId: string, path: string) => string | null | undefined,
): (() => void) | undefined {
  const better = ctx.get?.('betterSidebar') as
    | {
        registerFileAction?(descriptor: {
          id: string
          label: string | (() => string)
          icon?: unknown
          order?: number
          dirs?: boolean
          run: (row: TreeActionRow) => unknown
        }): () => void
      }
    | undefined
  if (!better || typeof better.registerFileAction !== 'function') return undefined
  const { terminal, openCodeServer } = createDirectoryLaunchActions(launchers, t)
  const fail = (_row: TreeActionRow, reason: string | undefined): never => {
    throw new Error(actionMessage(reason, t))
  }
  const copyBranch = async (row: TreeActionRow): Promise<void> => {
    if (row.sessionId === undefined) return fail(row, 'cancelled')
    const branch = branchOf?.(row.sessionId, dirOf(row))
    if (!branch) return fail(row, 'no-branch')
    try {
      const clipboard = globalThis.navigator?.clipboard
      if (!clipboard?.writeText) throw new Error('clipboard-unavailable')
      await clipboard.writeText(branch)
    } catch {
      return fail(row, 'clipboard')
    }
  }
  /**
   * The directory row menu offers the same destination as the RPX badge.
   *
   * `when` runs while the menu renders, so it reads the cached summary instead of
   * fetching; a directory without an RPX entry never shows the row.
   */
  const openRpx = (row: TreeActionRow) => {
    const sessionId = row.sessionId
    if (sessionId === undefined) return fail(row, 'cancelled')
    const entry = rpxDirectoryOf(sessionId, dirOf(row))
    if (entry === undefined) return fail(row, 'rpx-missing')
    const configPath = rpxConfigPath(entry)
    if (!openRpxTab(better, sessionId, configPath)) return fail(row, 'sidebar-unavailable')
    if (configPath !== null) selectRpxProject(sessionId, configPath)
  }
  const releases = [
    better.registerFileAction({
      id: 'dev-kit:tree-rpx',
      label: () => t('agentTreeRpxTitle'),
      icon: RpxGlyph(),
      order: 12,
      dirs: true,
      when: (row: { path: string; isDir: boolean }) => row.isDir && rpxHasDirectory(dirOf(row)),
      run: openRpx,
    } as never),
    better.registerFileAction({
      id: 'dev-kit:tree-copy-branch',
      label: () => t('copyBranch'),
      icon: h(IconBranchOutlineRegular, { size: 14 }),
      order: 9,
      dirs: true,
      run: copyBranch,
    }),
    better.registerFileAction({
      id: 'dev-kit:tree-terminal',
      label: () => t('terminal'),
      icon: TerminalGlyph(),
      order: 10,
      dirs: true,
      run: terminal,
    }),
    better.registerFileAction({
      id: 'dev-kit:tree-code-server',
      label: () => t('codeServer'),
      icon: CodeGlyph(),
      order: 11,
      dirs: true,
      // Sidebar first: it keeps the work inside DSH, the browser tab is the escape hatch.
      submenu: [
        { id: 'sidebar', label: () => t('sidebarMode') },
        { id: 'newTab', label: () => t('newTabMode') },
      ],
      run: openCodeServer,
    } as never),
  ]
  return () => {
    for (const release of releases.reverse()) release()
  }
}

export function openFolder(better: unknown, sessionId: string, root: string): { ok: boolean; reason?: string } {
  if (!validPath(root)) return { ok: false, reason: 'invalid-folder' }
  if (!folderCapability(better)) return { ok: false, reason: 'folder-unavailable' }
  try {
    better.openTab({ type: 'editor', path: root, id: `editor:${root}`, meta: { dir: true } }, { sessionId })
    return { ok: true }
  } catch {
    return { ok: false, reason: 'open-failed' }
  }
}
export function actionMessage(reason: string | undefined, t: Translate): string {
  const keys: Partial<Record<string, LocaleKey>> = {
    'folder-unavailable': 'folderMissing',
    'popup-unconfirmed': 'popupUnconfirmed',
    'popup-blocked': 'popupBlocked',
    'cross-site': 'crossSite',
    'https-required': 'httpsRequired',
    'sidebar-unavailable': 'sidebarMissing',
    'terminal-unavailable': 'terminalLoading',
    'code-server-unavailable': 'codeLoading',
    cancelled: 'cancelled',
    'no-branch': 'noBranch',
    clipboard: 'clipboardUnavailable',
    unsupported: 'terminalUnsupported',
    creation: 'terminalCreation',
    limit: 'terminalLimit',
    capacity: 'terminalLimit',
    service: 'terminalLoading',
    timeout: 'terminalTimeout',
    directory: 'terminalDirectory',
    input: 'terminalInput',
  }
  return t(reason === undefined ? 'actionFailed' : (keys[reason] ?? 'actionFailed'))
}
export function createLauncherState(): LauncherState {
  let value: LauncherValues = Object.freeze({
    terminal: undefined,
    codeServer: undefined,
    terminalError: undefined,
    codeServerError: undefined,
  })
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(patch) {
      value = Object.freeze({ ...value, ...patch })
      for (const listener of listeners) listener()
    },
    dispose() {
      listeners.clear()
    },
  }
}
/** Registration-only modules: each owns a tab in someone else's registry. */
export type RegistrarKind = 'sessionDocs' | 'outline' | 'agentTree'

export const MODULES = {
  terminal: {
    id: '@vuact/dsh-dev-kit/terminal-launcher',
    asset: 'dev-kit/assets/terminal.js',
    deps: ['sidebarRight', 'webTerminals', 'remote.terminal'],
  },
  codeServer: {
    id: '@vuact/dsh-dev-kit/code-server',
    asset: 'dev-kit/assets/code-server.js',
    deps: ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs'],
  },
  outline: {
    id: '@vuact/dsh-dev-kit/outline',
    asset: 'dev-kit/assets/outline.js',
    // `uiConversation` is resolved lazily inside the module: the plugin's own
    // INJECT list does not declare it, and waiting on it here would keep the
    // tab from ever registering.
    deps: ['slots', 'locale', 'sidebarRightTabs'],
  },
  sessionDocs: {
    id: '@vuact/dsh-dev-kit/session-docs',
    asset: 'dev-kit/assets/session-docs.js',
    deps: ['slots', 'locale', 'sidebarRightTabs'],
  },
  agentTree: {
    id: '@vuact/dsh-dev-kit/agent-tree',
    asset: 'dev-kit/assets/agent-tree.js',
    // `betterSidebar` is the tab registry this module contributes to; without it
    // the module never loads and the feature is simply absent.
    // better-sidebar owns the tab scope, so `theme` is looked up defensively at render
    // time (falling back to the owned container's color-scheme) rather than injected here.
    deps: ['locale', 'betterSidebar'],
  },
}
/** Preload launchers before user gestures; no click-time await can lose a popup gesture. */
export function preloadLauncher(scope: Context, kind: 'terminal' | 'codeServer', state: LauncherState) {
  const spec = MODULES[kind]
  let active = true,
    script: HTMLScriptElement | undefined,
    timeout: ReturnType<typeof setTimeout> | undefined,
    launcher: TerminalLauncher | CodeLauncher | undefined
  const controller = new AbortController()
  const importModule = async () => {
    if (!spec || typeof require.async !== 'function') throw new Error('launcher-unavailable')
    try {
      return await require.async(spec.id)
    } catch {
      if (!active || !window.document) throw new Error('launcher-unavailable')
    }
    await new Promise<void>((resolve, reject) => {
      const url = new URL(hostUrl(spec.asset))
      url.searchParams.set('v', ASSET_VERSION)
      script = window.document.createElement('script')
      script.async = true
      script.src = url.href
      const cleanup = () => {
        clearTimeout(timeout)
        script?.remove()
      }
      script.addEventListener(
        'load',
        () => {
          cleanup()
          resolve()
        },
        { once: true },
      )
      script.addEventListener(
        'error',
        () => {
          cleanup()
          reject(new Error('launcher-load'))
        },
        { once: true },
      )
      controller.signal.addEventListener(
        'abort',
        () => {
          cleanup()
          reject(new Error('launcher-disposed'))
        },
        { once: true },
      )
      timeout = setTimeout(() => {
        cleanup()
        reject(new Error('launcher-timeout'))
      }, 15000)
      window.document.head.append(script)
    })
    if (!active) throw new Error('launcher-disposed')
    return await require.async(spec.id)
  }
  importModule()
    .then((module) => {
      if (!active) return
      if (!loadedModule(module)) throw new Error('launcher-contract')
      if (kind === 'terminal' && typeof module.available === 'function' && !module.available(scope))
        throw new Error('launcher-unavailable')
      // Share the already-gated Agent tree module, not a duplicate tree bundle
      // or better-sidebar's private store. Late enable/unload reaches the picker
      // through this main bundle's own registrar subscription.
      const treeLocale = kind === 'codeServer' ? (scope.get?.('locale') ?? scope.locale) : undefined
      const candidate: unknown =
        kind === 'codeServer'
          ? module.createLauncher(scope, {
              tree: {
                getSnapshot: () => loadedRegistrar('agentTree')?.AgentTreeView as typeof AgentTreeView | undefined,
                subscribe: subscribeRegistrars,
                t: typeof treeLocale?.bind === 'function' ? treeLocale.bind('plugin.dev-kit') : fallbackText,
              },
            })
          : module.createLauncher(scope)
      if (!launcherContract(candidate)) throw new Error('launcher-contract')
      launcher = candidate
      // The fixed module ID selects an owned, independently type-checked implementation.
      if (kind === 'terminal') state.set({ terminal: candidate as TerminalLauncher, terminalError: undefined })
      else state.set({ codeServer: candidate as CodeLauncher, codeServerError: undefined })
    })
    .catch(() => {
      if (active) state.set({ [`${kind}Error`]: `${kind === 'terminal' ? 'terminal' : 'code-server'}-unavailable` })
    })
  return () => {
    active = false
    controller.abort()
    clearTimeout(timeout)
    script?.remove()
    state.set({ [kind]: undefined })
    launcher?.dispose()
  }
}

/**
 * Load a registration-only browser module (no launcher/open contract) and let
 * it register its own tab type and body. Shares the script fallback so the
 * package keeps one loading path.
 */
export function preloadRegistrar(scope: Context, kind: RegistrarKind, host?: unknown) {
  const spec = MODULES[kind]
  let active = true,
    script: HTMLScriptElement | undefined,
    timeout: ReturnType<typeof setTimeout> | undefined,
    launcher: { dispose: () => void } | undefined
  let remembered: Record<string, unknown> | undefined
  const controller = new AbortController()
  const importModule = async () => {
    if (!spec || typeof require.async !== 'function') throw new Error('registrar-unavailable')
    try {
      return await require.async(spec.id)
    } catch {
      if (!active || !window.document) throw new Error('registrar-unavailable')
    }
    await new Promise<void>((resolve, reject) => {
      const url = new URL(hostUrl(spec.asset))
      url.searchParams.set('v', ASSET_VERSION)
      script = window.document.createElement('script')
      script.async = true
      script.src = url.href
      const cleanup = () => {
        clearTimeout(timeout)
        script?.remove()
      }
      script.addEventListener(
        'load',
        () => {
          cleanup()
          resolve()
        },
        { once: true },
      )
      script.addEventListener(
        'error',
        () => {
          cleanup()
          reject(new Error('registrar-load'))
        },
        { once: true },
      )
      controller.signal.addEventListener(
        'abort',
        () => {
          cleanup()
          reject(new Error('registrar-disposed'))
        },
        { once: true },
      )
      timeout = setTimeout(() => {
        cleanup()
        reject(new Error('registrar-timeout'))
      }, 15000)
      window.document.head.append(script)
    })
    if (!active) throw new Error('registrar-disposed')
    return await require.async(spec.id)
  }
  importModule()
    .then((module) => {
      if (!active || !loadedModule(module)) return
      const created: unknown = host === undefined ? module.createLauncher(scope) : module.createLauncher(scope, host)
      // Publish only after successful registration; a failing launcher is not ready.
      if (record(created) && typeof created.dispose === 'function') {
        launcher = created as { dispose: () => void }
        remembered = module as unknown as Record<string, unknown>
        rememberRegistrar(kind, remembered)
      }
    })
    .catch(() => {
      if (!active) return
      remembered = { registrarError: true }
      rememberRegistrar(kind, remembered)
    })
  return () => {
    active = false
    controller.abort()
    clearTimeout(timeout)
    script?.remove()
    launcher?.dispose()
    if (remembered) forgetRegistrar(kind, remembered)
  }
}

/**
 * Load a launcher bundle only while its module switch is on.
 *
 * A disabled action module therefore costs neither the script fetch nor the
 * launcher it would create; re-enabling loads it on the spot.
 */
export function gateLauncher(
  scope: Context,
  kind: 'terminal' | 'codeServer',
  enabled: (config: ViewConfig | undefined) => boolean,
  form: ConfigForm<ViewConfig> | undefined,
  state: LauncherState,
): () => void {
  let release: (() => void) | undefined
  const sync = (): void => {
    // Wait for the first real snapshot: preloading before it would fetch a bundle
    // for a module the saved settings may have switched off.
    const snapshot = form?.getSnapshot()
    const on = (!form || snapshot?.status === 'ready') && enabled(snapshot?.value)
    if (on && !release) release = preloadLauncher(scope, kind, state)
    else if (!on && release) {
      release()
      release = undefined
    }
  }
  sync()
  const unsubscribe = form?.subscribe?.(sync)
  return () => {
    unsubscribe?.()
    release?.()
    release = undefined
  }
}

/**
 * Load a registration-only module only while its own switch is on.
 *
 * The settings form is the live source of truth: turning the module off
 * disposes the registrar it created, and turning it back on registers it again
 * without a Host reload or a second script.
 */
export function gateRegistrar(
  scope: Context,
  kind: RegistrarKind,
  enabled: (config: ViewConfig | undefined) => boolean,
  form: ConfigForm<ViewConfig> | undefined,
  host?: unknown,
): () => void {
  let release: (() => void) | undefined
  const sync = (): void => {
    const snapshot = form?.getSnapshot()
    const on = (!form || snapshot?.status === 'ready') && enabled(snapshot?.value)
    if (on && !release) release = preloadRegistrar(scope, kind, host)
    else if (!on && release) {
      release()
      release = undefined
    }
  }
  sync()
  const unsubscribe = form?.subscribe?.(sync)
  return () => {
    unsubscribe?.()
    release?.()
    release = undefined
  }
}

export function safeCodeLink(value: unknown): value is string {
  if (typeof value !== 'string' || /[\s\\<>]/.test(value)) return false
  try {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash
  } catch {
    return false
  }
}
// Qualified Menu versions navigate buttons, not native links. Extend only the
// directional walk; Menu still owns Escape, outside-click, Tab activation and focus.
export function navigateMenuLinks(event: React.KeyboardEvent<HTMLElement>): void {
  if (event.altKey || event.ctrlKey || event.metaKey || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key))
    return
  const scope = event.currentTarget.closest?.(`.${css.recentMenu}`) ?? event.currentTarget
  const items = [
    ...scope.querySelectorAll<HTMLElement>('button:not(:disabled),a[href]:not([aria-disabled="true"])'),
  ].filter((item) => !item.closest?.('[hidden],[aria-hidden="true"]'))
  if (!items.length) return
  const index = items.findIndex((item) => item === scope.ownerDocument.activeElement)
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? items.length - 1
        : event.key === 'ArrowDown'
          ? (index + 1) % items.length
          : (index - 1 + items.length) % items.length
  event.preventDefault()
  event.stopPropagation()
  items[next]!.focus()
}
/** One directory row, whose main action and secondary actions are interactive siblings. */
export function menuLocations(config: ViewConfig | undefined) {
  // The module switch is the master gate: off hides every seat regardless of position.
  const module = config?.directoryMenu !== false
  return {
    // The strip is the default seat; the header button is opt-in.
    header: module && config?.menuInHeader === true,
    sessionMenu: module && config?.menuInSessionMenu === true,
    composer: module && config?.menuInComposer !== false,
  }
}
export const EMPTY_FORM = Object.freeze({
  status: 'unavailable' as const,
  value: undefined,
  writable: false,
  base: undefined,
  user: undefined,
  revision: undefined,
})
export function useMenuConfig<T>(form: ConfigForm<T> | undefined): ConfigFormSnapshot<T> {
  return React.useSyncExternalStore(
    React.useCallback((listener) => form?.subscribe(listener) ?? (() => undefined), [form]),
    React.useCallback(() => form?.getSnapshot() ?? EMPTY_FORM, [form]),
  )
}
export function createMenuSurfaceState(
  /**
   * A seat may hand its click somewhere other than the menu. Returning true means
   * it handled the open and the menu stays shut — that is how the same three seats
   * reach the sidebar tab on a wide layout and the tree dialog on a narrow one.
   */
  openInstead?: (sessionId: string) => boolean | Promise<boolean>,
  cancelInstead?: () => void,
): SurfaceState {
  let value: SurfaceValue = Object.freeze({ open: false, sessionId: undefined, displayTitle: '' }),
    generation = 0
  let disposed = false
  const listeners = new Set<() => void>()
  const publish = (next: SurfaceValue) => {
    value = Object.freeze(next)
    for (const listener of listeners) listener()
  }
  return {
    subscribe: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    getSnapshot: () => value,
    open(sessionId, displayTitle = '') {
      if (disposed) return
      const request = ++generation
      const fallback = (navigationFailed = false) => {
        if (!disposed && request === generation)
          publish({ open: true, sessionId, displayTitle, key: request, navigationFailed })
      }
      const result = openInstead?.(sessionId)
      if (result instanceof Promise)
        void result
          .then((handled) => {
            if (!handled) fallback(true)
          })
          .catch(() => fallback(true))
      else if (result !== true) fallback()
    },
    close() {
      ++generation
      cancelInstead?.()
      publish({ ...value, open: false })
    },
    dispose() {
      disposed = true
      ++generation
      cancelInstead?.()
      listeners.clear()
    },
  }
}
export function SessionDirectoryMenuItem({
  surfaceState,
  summaryStore,
  sessionId,
  displayTitle,
  useMenuOpenState,
  t,
}: SessionItemProps) {
  const [, setOpen] = useMenuOpenState()
  // This component exists only while its owning More menu is open; never
  // retain every sidebar row or the full Session controller to show metadata.
  const data = useDirectorySummary(summaryStore, sessionId, true)
  const summary = data.status === 'ready' && validPath(data.summary?.currentCwd) ? data.summary : undefined
  const relative = summary ? relativeWorkspacePath(summary.currentCwd!, summary.workspaceRoot) : undefined
  const label = relative !== '.' ? relative : undefined
  return h(
    Button,
    {
      variant: 'ghost',
      size: 'sm',
      role: 'menuitem',
      className: css.sessionMenuItem,
      title: summary?.currentCwd ?? t('title'),
      'aria-busy': data.status === 'loading',
      icon: h(IconFolderOpenOutlineRegular, { size: 14 }),
      onClick: () => {
        surfaceState.open(sessionId, displayTitle)
        setOpen(false)
      },
    },
    h(
      'span',
      { className: css.sessionMenuLabel },
      h('span', { className: css.sessionMenuTitle }, t('title')),
      label ? h('span', { className: css.sessionMenuPath, 'data-dev-kit': 'session-menu-path' }, label) : null,
    ),
  )
}
export function shortcutActions(config: ViewConfig | undefined) {
  return { terminal: config?.showTerminalAction !== false, codeServer: config?.showCodeServerAction !== false }
}
export function MenuLocation({
  form,
  location,
  children,
}: {
  form: ConfigForm<ViewConfig> | undefined
  location: 'header' | 'sessionMenu' | 'composer'
  children: React.ReactNode
}) {
  const config = useMenuConfig(form)
  return menuLocations(config.value)[location] ? children : null
}
export function SessionMenuLocation({
  form,
  surfaceState,
  summaryStore,
  t,
  ...props
}: SessionItemProps & { form: ConfigForm<ViewConfig> | undefined }) {
  const config = useMenuConfig(form)
  return menuLocations(config.value).sessionMenu
    ? h(SessionDirectoryMenuItem, { ...props, surfaceState, summaryStore, t })
    : null
}
export function SessionMenuOverlay({
  form,
  surfaceState,
  ctx,
  store,
  lockStore,
  launcherState,
  t,
  onOpenSidebar,
  onPrepareSidebar,
}: Pick<
  HeaderProps,
  'ctx' | 'store' | 'lockStore' | 'launcherState' | 'form' | 't' | 'onOpenSidebar' | 'onPrepareSidebar'
> & {
  surfaceState: SurfaceState
}) {
  const config = useMenuConfig(form),
    value = React.useSyncExternalStore(surfaceState.subscribe, surfaceState.getSnapshot),
    // The overlay serves every non-header trigger, so it stays mounted while any of
    // them can open it; a seat switching off closes only what that seat opened.
    shared =
      menuLocations(config.value).header ||
      menuLocations(config.value).sessionMenu ||
      menuLocations(config.value).composer
  React.useEffect(() => {
    if (!shared && value.open) surfaceState.close()
  }, [shared, value.open])
  // Slot parents rerender during openSession. Identity must track the Modal key,
  // not the callback allocation, or legitimate target preparation cancels itself.
  const isSurfaceCurrent = React.useCallback(() => {
    const current = surfaceState.getSnapshot()
    return current.open && current.sessionId === value.sessionId && current.key === value.key
  }, [surfaceState, value.sessionId, value.key])
  const closeSurface = React.useCallback(() => {
    if (isSurfaceCurrent()) surfaceState.close()
  }, [surfaceState, isSurfaceCurrent])
  return value.sessionId && shared
    ? h(HeaderDirectoryMenu, {
        key: value.key,
        ctx,
        store,
        lockStore,
        launcherState,
        form,
        t,
        sessionId: value.sessionId,
        displayTitle: value.displayTitle,
        visible: true,
        surface: 'dialog',
        surfaceOpen: value.open,
        isSurfaceCurrent,
        surfaceError: value.navigationFailed === true,
        onOpenSidebar,
        onPrepareSidebar,
        onSurfaceClose: closeSurface,
      })
    : null
}

// ---- Quick commands: owned prompt snippets and deterministic local commands ----

export function HeaderDirectoryMenu({
  ctx,
  store,
  summaryStore,
  launcherState,
  form,
  t = fallbackText,
  sessionId,
  visible = true,
  buttonSize = 28,
  surface = 'menu',
  onReferenceFile,
  surfaceOpen = true,
  isSurfaceCurrent,
  surfaceError = false,
  onSurfaceClose,
  onOpenSurface,
  onOpenSidebar,
  onPrepareSidebar,
  lockStore,
}: HeaderProps) {
  const configSnapshot = useMenuConfig(form),
    actions = shortcutActions(configSnapshot.value),
    // Row-level module switches; both are display-only and never stop the observer.
    showGitStatus = configSnapshot.value?.gitStatus !== false,
    showAgentMarkers = configSnapshot.value?.agentMarkers !== false
  const treeModule = React.useSyncExternalStore(subscribeRegistrars, () => loadedRegistrar('agentTree'))
  const TreeView = treeModule?.AgentTreeView as typeof AgentTreeView | undefined
  const [expanded, setExpanded] = React.useState<string[]>([])
  const [menu, setMenu] = React.useState({ open: false, seat: sessionId })
  const open = visible && (surface === 'dialog' ? surfaceOpen : menu.open && menu.seat === sessionId)
  // The pin is user state and only matters while this menu is on screen.
  const pin = useDirectoryLock(lockStore ?? EMPTY_LOCK_STORE, sessionId, open)
  const pinnedKey = pathKey(pin.lock?.path)
  const data = useDirectorySnapshot(store, sessionId, open)
  const light = useDirectorySummary(summaryStore, sessionId, visible && surface === 'menu' && !open)
  const launchers = React.useSyncExternalStore(launcherState.subscribe, launcherState.getSnapshot)
  const [notice, setNotice] = React.useState({ seat: sessionId, text: '' })
  const [pending, setPending] = React.useState(false)
  const dockGeneration = React.useRef(0)
  const handoffAbort = React.useRef<AbortController>()
  // Copying is one click: the row reports the outcome in place instead of opening a
  // dialog whose only job was to ask which spelling of the same path to copy.
  const [copyNotice, setCopyNotice] = React.useState<{ path: string; text: string }>()
  const [agentInfo, setAgentInfo] = React.useState<AgentInfoTarget>()
  const infoOrigin = React.useRef<AgentInfoTarget>()
  const viewOpen = React.useRef(false)
  const latestSnapshot = React.useRef(data.snapshot)
  latestSnapshot.current = data.snapshot
  const agentPress = React.useRef<ReturnType<typeof createAgentPress>>()
  agentPress.current ??= createAgentPress((target) => {
    if (
      !viewOpen.current ||
      !live.current.active ||
      !live.current.visible ||
      live.current.seat !== target.seat ||
      !latestSnapshot.current?.agents.some((agent) => agent.sessionId === target.agentId)
    )
      return
    navigation.current?.finish('cancelled')
    infoOrigin.current = target
    setAgentInfo(target)
  })
  React.useEffect(() => {
    if (agentInfo || !infoOrigin.current) return
    const origin = infoOrigin.current
    // The restored portal's chips start visibility:hidden until width fitting.
    // Restore focus only after mounting/measurement, never onto a hidden old node.
    const frame = window.requestAnimationFrame(() => {
      if (
        infoOrigin.current !== origin ||
        origin.seat !== live.current.seat ||
        !live.current.active ||
        !viewOpen.current
      )
        return
      const root = markerRoot.current
      if (root) fitAgentMarkers(root)
      const marker = [...(root?.querySelectorAll<HTMLElement>('[data-agent-id]') ?? [])].find(
        (item) =>
          item.dataset.agentId === origin.agentId &&
          item.closest('[data-directory-key]')?.getAttribute('data-directory-key') === origin.rowKey &&
          !item.closest('[hidden]'),
      )
      const button = marker?.querySelector<HTMLButtonElement>('[data-dev-kit="agent-action"]')
      if (button && !button.disabled) button.focus()
      else trigger.current?.focus()
      infoOrigin.current = undefined
    })
    return () => window.cancelAnimationFrame(frame)
  }, [agentInfo, sessionId])
  React.useEffect(() => {
    const press = agentPress.current!
    const scroll = () => press.cancel()
    const up = (event: PointerEvent) => press.up(event)
    const release = (event: TouchEvent) => {
      if (press.consumeTouchEnd()) event.preventDefault()
    }
    // A portal can detach the initial touch target, so its touchend never reaches
    // Window. Chrome then retargets compatibility mouse events to the new backdrop.
    const nextGesture = () => press.clearRelease()
    const compatibility = (event: MouseEvent) => {
      const touch = (event as MouseEvent & { sourceCapabilities?: { firesTouchEvents: boolean } }).sourceCapabilities
      if (!press.releasePending() || touch?.firesTouchEvents === false || (!touch && event.detail === 0)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.type === 'click') press.consumeTouchEnd()
    }
    window.addEventListener?.('pointerdown', nextGesture, true)
    window.addEventListener?.('mousedown', compatibility, true)
    window.addEventListener?.('mouseup', compatibility, true)
    window.addEventListener?.('click', compatibility, true)
    window.addEventListener?.('touchend', release, { passive: false, capture: true })
    window.addEventListener?.('scroll', scroll, true)
    window.addEventListener?.('pointerup', up)
    window.addEventListener?.('pointercancel', scroll)
    return () => {
      window.removeEventListener?.('pointerdown', nextGesture, true)
      window.removeEventListener?.('mousedown', compatibility, true)
      window.removeEventListener?.('mouseup', compatibility, true)
      window.removeEventListener?.('click', compatibility, true)
      window.removeEventListener?.('touchend', release, true)
      window.removeEventListener?.('scroll', scroll, true)
      window.removeEventListener?.('pointerup', up)
      window.removeEventListener?.('pointercancel', scroll)
      press.dispose()
    }
  }, [])
  const copyGeneration = React.useRef(0)
  const live = React.useRef({ seat: sessionId, visible, active: true })
  const operation = React.useRef<AbortController>()
  const trigger = React.useRef<HTMLButtonElement>(null)
  const navigation = React.useRef<NavigationRequest>()
  const [navigationVersion, setNavigationVersion] = React.useState(0)
  const markerRoot = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    const root = markerRoot.current
    if (!root) return
    let active = true,
      frame: number | undefined
    const measure = () => {
      if (active) fitAgentMarkers(root)
    }
    const schedule = () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(measure)
    }
    measure()
    const observer = window.ResizeObserver ? new window.ResizeObserver(schedule) : undefined
    // Observe available row space, not our fitted group width (avoids feedback loops).
    for (const group of root.querySelectorAll('[data-agent-markers]'))
      if (group.parentElement) observer?.observe(group.parentElement)
    window.addEventListener?.('resize', schedule)
    window.document.fonts?.ready.then(() => {
      if (active) schedule()
    })
    return () => {
      active = false
      observer?.disconnect()
      window.removeEventListener?.('resize', schedule)
      if (frame !== undefined) window.cancelAnimationFrame(frame)
    }
  }, [data.snapshot, surfaceOpen, menu.open, agentInfo, sessionId, t])
  const mountedSource = ctx.get?.('sidebarRight')?.mounted ?? ctx.sidebarRight?.mounted
  const mounted = React.useSyncExternalStore(
    React.useCallback((fn) => mountedSource?.subscribe(fn) ?? (() => undefined), [mountedSource]),
    React.useCallback(() => mountedSource?.getSnapshot(), [mountedSource]),
  )
  React.useEffect(() => {
    const request = navigation.current
    if (!request) return
    if (mounted === sessionId) request.finish()
    else if (mounted !== undefined && mounted !== request.initial) request.finish('cancelled')
  }, [mounted, navigationVersion, sessionId])
  React.useEffect(() => () => navigation.current?.finish('cancelled'), [])
  live.current.seat = sessionId
  live.current.visible = visible
  React.useEffect(() => {
    live.current.active = true
    return () => {
      live.current.active = false
      operation.current?.abort()
    }
  }, [])
  React.useEffect(() => {
    dockGeneration.current++
    copyGeneration.current++
    setCopyNotice(undefined)
    agentPress.current?.cancel()
    infoOrigin.current = undefined
    setAgentInfo(undefined)
    operation.current?.abort()
    setPending(false)
    setNotice({ seat: sessionId, text: '' })
    setMenu({ open: false, seat: sessionId })
  }, [sessionId, visible])
  viewOpen.current = open && !agentInfo
  React.useEffect(() => {
    if (agentInfo) agentPress.current?.cancel()
  }, [agentInfo])
  React.useEffect(() => {
    if (
      !open ||
      (agentInfo?.seat !== undefined && agentInfo.seat !== sessionId) ||
      (agentInfo && !data.snapshot?.agents.some((agent) => agent.sessionId === agentInfo.agentId))
    ) {
      agentPress.current?.cancel()
      setAgentInfo(undefined)
    }
  }, [open, agentInfo, sessionId, data.snapshot])
  const hideAgentInfo = () => {
    agentPress.current?.cancel()
    setAgentInfo(undefined)
  }
  const close = () => {
    viewOpen.current = false
    handoffAbort.current?.abort()
    dockGeneration.current++
    agentPress.current?.cancel()
    infoOrigin.current = undefined
    setAgentInfo(undefined)
    navigation.current?.finish('cancelled')
    setMenu({ open: false, seat: sessionId })
    if (surface === 'dialog') onSurfaceClose?.()
  }
  const handoffCallbacks = React.useRef({ close, prepare: onPrepareSidebar })
  handoffCallbacks.current = { close, prepare: onPrepareSidebar }
  const treeNavigation = React.useMemo(() => {
    if (surface !== 'dialog' || !open) return undefined
    const controller = new AbortController()
    const initial = mountedSource?.getSnapshot()
    let prepared = false
    const current = () =>
      !controller.signal.aborted &&
      live.current.active &&
      live.current.visible &&
      live.current.seat === sessionId &&
      isSurfaceCurrent?.() !== false &&
      viewOpen.current &&
      (!prepared || !mountedSource || mountedSource.getSnapshot() === sessionId)
    const navigation: TreeActionNavigation = {
      signal: controller.signal,
      current,
      prepare: () => {
        if (!current()) return false
        const accept = (ok: boolean) => {
          prepared = ok
          return ok && current()
        }
        const ready = handoffCallbacks.current.prepare?.(sessionId, controller.signal)
        if (ready === undefined) return accept(mountedSource?.getSnapshot() === sessionId)
        return typeof ready === 'boolean' ? accept(ready) : ready.then(accept)
      },
      accepted: (kind) => {
        if (['terminal', 'codeServerSidebar', 'file'].includes(kind) && current()) handoffCallbacks.current.close()
      },
    }
    return { navigation, controller, initial }
  }, [sessionId, surface, open, mountedSource, isSurfaceCurrent])
  handoffAbort.current = treeNavigation?.controller
  React.useEffect(() => {
    if (!treeNavigation) return
    const { controller, initial } = treeNavigation
    const changed = () => {
      const current = mountedSource?.getSnapshot()
      if (current !== undefined && current !== initial && current !== sessionId) controller.abort()
    }
    const unsubscribe = mountedSource?.subscribe(changed)
    return () => {
      controller.abort()
      unsubscribe?.()
    }
  }, [treeNavigation, mountedSource, sessionId])
  const report = (reason: string | undefined, seat = sessionId, message?: string) => {
    if (live.current.active && live.current.seat === seat) {
      setNotice({ seat, text: message ?? actionMessage(reason, t) })
      setMenu({ open: true, seat })
    }
  }
  const better = ctx.get('betterSidebar')
  const launcherErrors = [launchers.terminalError, launchers.codeServerError].filter(Boolean)
  const [launcherErrorNotice, setLauncherErrorNotice] = React.useState('')
  React.useEffect(() => {
    setLauncherErrorNotice(launcherErrors.map((reason) => actionMessage(reason, t)).join(' '))
  }, [launchers.terminalError, launchers.codeServerError, t])
  const folderReady = folderCapability(better)
  const rows = aggregateRecentDirectories(data.snapshot, {
    workspaceOnly: configSnapshot.value?.workspaceOnly !== false,
  })
  const cached = !summaryStore && !open ? store.getSnapshot(sessionId) : undefined
  const current = open
    ? data.status === 'ready'
      ? currentDirectorySummary(data.snapshot)
      : undefined
    : light.status === 'ready' && validPath(light.summary?.currentCwd)
      ? { path: light.summary.currentCwd, root: light.summary.checkoutRoot }
      : cached?.status === 'ready'
        ? currentDirectorySummary(cached.snapshot)
        : undefined
  const cwdTargets = data.status === 'ready' ? currentCwdTargets(data.snapshot) : new Map()
  // Header and Session More both describe the seat's committed cwd, never child MRU.
  const summaryRoot = open
    ? data.snapshot?.workspaceRoot
    : (light.summary?.workspaceRoot ?? cached?.snapshot?.workspaceRoot)
  const summary =
    current && pathKey(current.path) !== pathKey(summaryRoot) ? checkoutName(current.root ?? current.path) : ''
  const summaryTitle = current ? `${t('mainAgent')} · ${t('currentCwd')}: ${current.path}` : ''
  const workspace: LaunchRow | undefined =
    data.snapshot && validPath(data.snapshot.workspaceRoot)
      ? {
          id: 'workspace',
          key: 'workspace',
          path: data.snapshot.workspaceRoot,
          repo: t('workspace'),
          branch: undefined,
          presence: 'present',
          markerAgents: data.snapshot.agents.filter(
            (agent) =>
              cwdTargets.get(agent.sessionId) === 'workspace' ||
              (agent.writtenWorkspace && pathKey(agent.writtenWorkspace) === pathKey(data.snapshot?.workspaceRoot)),
          ),
        }
      : undefined
  const launchRows: LaunchRow[] = workspace ? [workspace, ...rows] : rows
  const showAgentIdentity = (data.snapshot?.agents.length ?? 0) > 1
  const act = (
    row: LaunchRow,
    kind: 'folder' | 'terminal' | 'codeServer',
    mode = 'sidebar',
    navigated = false,
  ): void => {
    if (!visible || !live.current.active || live.current.seat !== sessionId || !canBrowse(row)) return
    if (surface === 'dialog' && mountedSource?.getSnapshot() !== sessionId) {
      if (navigated || navigation.current || pending) {
        report('cancelled')
        return
      }
      const workspaceUi = ctx.get?.('uiWorkspace') ?? ctx.uiWorkspace
      if (!workspaceUi?.openSession || !mountedSource) {
        report('navigation-failed', sessionId, t('navigationFailed'))
        return
      }
      setPending(true)
      new Promise<void>((resolve, reject) => {
        const initial = mountedSource.getSnapshot()
        const request: NavigationRequest = {
          initial,
          finish(reason?: string) {
            if (navigation.current !== request) return
            navigation.current = undefined
            clearTimeout(request.timer)
            if (reason) reject(new Error(reason))
            else resolve()
          },
        }
        navigation.current = request
        request.timer = setTimeout(() => request.finish('navigation-failed'), 10_000)
        try {
          workspaceUi.openSession(sessionId as SessionId)
          setNavigationVersion((version) => version + 1)
        } catch {
          request.finish('navigation-failed')
        }
      })
        .then(() => {
          if (live.current.active && live.current.seat === sessionId && mountedSource.getSnapshot() === sessionId)
            act(row, kind, mode, true)
        })
        .catch((error) => {
          if (live.current.active)
            report(
              error.message,
              sessionId,
              error.message === 'navigation-failed' ? t('navigationFailed') : t('cancelled'),
            )
        })
        .finally(() => {
          if (live.current.active) setPending(false)
        })
      return
    }
    if (kind === 'folder') {
      const result = openFolder(better, sessionId, row.path)
      if (result.ok) close()
      else report(result.reason)
    } else if (kind === 'codeServer') {
      const launcher = launchers.codeServer
      if (!launcher) {
        report('code-server-unavailable')
        return
      }
      // This call is deliberately synchronous and directly inside the click handler.
      try {
        const result = launcher.open(sessionId, row.path, mode)
        if (result?.ok) close()
        else
          report(
            result?.reason ?? 'open-failed',
            sessionId,
            typeof launcher.failureMessage === 'function'
              ? launcher.failureMessage(
                  result?.reason ?? 'open-failed',
                  ctx.locale?.getLocale?.().active ?? ctx.locale?.getSnapshot?.().active,
                )
              : undefined,
          )
      } catch {
        report('open-failed')
      }
    } else if (kind === 'terminal') {
      if (!launchers.terminal || (pending && !navigated)) {
        report('terminal-unavailable')
        return
      }
      operation.current?.abort()
      const abort = new AbortController(),
        seat = sessionId,
        terminal = launchers.terminal
      operation.current = abort
      setPending(true)
      Promise.resolve()
        .then(() => terminal.open(seat as SessionId, row.path, (reason) => report(reason, seat), abort.signal))
        .then(() => {
          if (live.current.active && live.current.seat === seat && !abort.signal.aborted) close()
        })
        .catch((error) => {
          if (!abort.signal.aborted) report(error?.message, seat)
        })
        .finally(() => {
          if (live.current.active && live.current.seat === seat && operation.current === abort) setPending(false)
        })
    }
  }
  /**
   * Copy one checkout path without a dialog.
   *
   * The plain click is the absolute path — the spelling that works everywhere — and
   * the context menu offers the workspace-relative one, which is the rarer request
   * and needs no extra control in the row. The row itself reports the outcome.
   */
  const copyPath = (row: Pick<LaunchRow, 'path'>, mode: 'relative' | 'absolute'): void => {
    if (!visible || !live.current.active || live.current.seat !== sessionId || !validPath(row.path)) return
    navigation.current?.finish('cancelled')
    const generation = ++copyGeneration.current,
      path = mode === 'relative' ? relativeWorkspacePath(row.path, data.snapshot?.workspaceRoot) : row.path
    const report = (text: string): void => {
      if (!live.current.active || live.current.seat !== sessionId || copyGeneration.current !== generation) return
      setCopyNotice({ path: row.path, text })
    }
    // A path outside the workspace has no relative spelling; say so rather than
    // handing back the absolute path under a relative label.
    if (mode === 'relative' && path === row.path) {
      report(t('copyRelativeUnavailable'))
      return
    }
    try {
      if (!window.navigator.clipboard?.writeText) throw new Error('clipboard-unavailable')
      void Promise.resolve(window.navigator.clipboard.writeText(path)).then(
        () => report(t('copied')),
        () => report(t('copyFailed')),
      )
    } catch {
      report(t('copyFailed'))
    }
  }
  // The confirmation is a glance, not a state: clear it once it has been read.
  React.useEffect(() => {
    if (!copyNotice) return
    const timer = setTimeout(() => setCopyNotice(undefined), 2000)
    return () => clearTimeout(timer)
  }, [copyNotice])
  const openAgent = (agent: ClientAgent | undefined) => {
    if (
      !visible ||
      !live.current.active ||
      live.current.seat !== sessionId ||
      !agent ||
      ['start-only', 'unavailable'].includes(agent.coverage.status)
    )
      return
    const workspaceUi = ctx.get?.('uiWorkspace') ?? ctx.uiWorkspace
    if (typeof workspaceUi?.openSession !== 'function') {
      report('navigation-failed', sessionId, t('navigationFailed'))
      return
    }
    try {
      workspaceUi.openSession(agent.sessionId as SessionId)
      close()
    } catch {
      report('navigation-failed', sessionId, t('navigationFailed'))
    }
  }
  const markersFor = (row: LaunchRow): Marker[] => {
    const markers = [...row.markerAgents]
    for (const agent of data.snapshot?.agents ?? []) {
      if (
        cwdTargets.get(agent.sessionId) === row.key &&
        !markers.some((marker) => marker.sessionId === agent.sessionId)
      )
        markers.push(agent)
    }
    return orderAgentMarkers(markers, data.snapshot)
  }
  const agentWroteRow = (id: string, row: Pick<LaunchRow, 'key'>): boolean => {
    const agent = data.snapshot?.agents.find((item) => item.sessionId === id)
    return row.key === 'workspace'
      ? !!agent?.writtenWorkspace && pathKey(agent.writtenWorkspace) === pathKey(data.snapshot?.workspaceRoot)
      : agent?.directories.some((directory) => checkoutKey(directory) === row.key && directory.written) === true
  }
  const agentWriteTime = (id: string, row: Pick<LaunchRow, 'key'>): number | undefined => {
    const agent = data.snapshot?.agents.find((item) => item.sessionId === id)
    if (row.key === 'workspace') return agentWroteRow(id, row) ? agent?.writtenWorkspaceAt : undefined
    return agent?.directories.find((directory) => checkoutKey(directory) === row.key && directory.written)
      ?.lastWrittenAt
  }
  const writeDescription = (id: string, row: Pick<LaunchRow, 'key'>): string => {
    const at = formatWrittenTime(agentWriteTime(id, row))
    return `${t('agentWritten')}${at ? `\n${t('lastWritten')}: ${at}` : ''}`
  }
  const agentTags = (row: LaunchRow) =>
    markersFor(row)
      .filter(
        (marker) =>
          showAgentIdentity || cwdTargets.get(marker.sessionId) === row.key || agentWroteRow(marker.sessionId, row),
      )
      .map((marker) => {
        const isCwd = cwdTargets.get(marker.sessionId) === row.key
        const agent = data.snapshot?.agents.find((item) => item.sessionId === marker.sessionId)
        const navigable = agent && !['start-only', 'unavailable'].includes(agent.coverage.status)
        const label = agentMarkerLabel(marker, t)
        const written = agentWroteRow(marker.sessionId, row)
        const tagText = showAgentIdentity ? `${label}${isCwd ? ' · cwd' : ''}` : isCwd ? 'cwd' : null
        const writeTitle = written ? `\n${writeDescription(marker.sessionId, row)}` : ''
        const infoTarget: AgentInfoTarget = {
          seat: sessionId,
          agentId: marker.sessionId,
          rowKey: row.key,
          path: row.path,
        }
        return h(
          'span',
          {
            key: marker.sessionId,
            'data-agent-id': marker.sessionId,
            className: css.agentMarker,
            onPointerDown: (event) => {
              if (viewOpen.current) agentPress.current?.down(infoTarget, event)
            },
            onPointerMove: (event) => agentPress.current?.move(event),
            onContextMenu: (event) => {
              if (agentPress.current?.isHolding(infoTarget) || agentPress.current?.suppressClick(infoTarget))
                event.preventDefault()
            },
            onKeyDown: (event) => {
              if (event.key === 'Enter' || event.key === ' ') agentPress.current?.clearSuppression()
              if (viewOpen.current && (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) {
                event.preventDefault()
                event.stopPropagation()
                infoOrigin.current = infoTarget
                setAgentInfo(infoTarget)
              }
            },
            'data-current-cwd': isCwd || undefined,
            title: `${label} · ${marker.sessionId}${isCwd ? `\n${t('currentCwd')}: ${agent?.currentCwd}` : ''}${writeTitle}`,
          },
          h(
            Button,
            {
              variant: 'ghost',
              size: 'sm',
              className: css.agentAction,
              'data-dev-kit': 'agent-action',
              disabled: !navigable,
              role: 'menuitem',
              title: `${navigable ? `${t('openAgent')}: ${label}` : t('agentUnavailable')}${writeTitle}`,
              'aria-label': `${navigable ? t('openAgent') : t('agentUnavailable')}: ${label}${writeTitle}`,
              onClick: () => {
                if (viewOpen.current && !agentPress.current?.suppressClick(infoTarget)) openAgent(agent)
              },
              'aria-keyshortcuts': 'Shift+F10',
              'aria-description': t('agentInfoHint'),
            },
            h(
              Tooltip,
              {
                key: 'tag',
                label: isCwd ? t('cwdHint') : '',
                portal: true,
                side: 'top',
                delayMs: 200,
                disabled: !isCwd,
              },
              h(
                'span',
                { className: css.agentTagWrap },
                // The pill and the pen are two different facts — where this Agent sits
                // and what it changed here — so they are siblings. Nesting the pen made
                // one filled token read as "cwd✎", and a pen with no pill left an empty
                // padded pill around a lone glyph.
                tagText ? h(Tag, { tone: isCwd ? 'info' : 'quiet', className: css.agentTag }, tagText) : null,
                written
                  ? h(
                      Tooltip,
                      {
                        key: 'written',
                        label: writeDescription(marker.sessionId, row),
                        portal: true,
                        side: 'top',
                        delayMs: 200,
                      },
                      h(
                        'span',
                        {
                          className: css.agentWritten,
                          'data-agent-written': true,
                          role: 'img',
                          'aria-label': writeDescription(marker.sessionId, row),
                        },
                        h(WrittenGlyph),
                      ),
                    )
                  : null,
              ),
            ),
          ),
        )
      })
  const describe = (row: LaunchRow) => {
    const shown = relativeWorkspacePath(row.path, data.snapshot?.workspaceRoot)
    const path = row.key === 'workspace' ? '' : shown || row.path
    const tags = showAgentMarkers ? agentTags(row) : []
    const status = data.status === 'ready' ? data.snapshot?.gitStatus?.[row.path] : undefined
    const indicators = showGitStatus ? gitIndicators(status, t) : [],
      statusTitle = showGitStatus ? `${row.path}\n${gitStatusTitle(status, t)}` : row.path
    if (row.key === 'workspace')
      return h(
        'span',
        { className: `${css.workspaceLine} ${css.directoryHeading}`, title: row.path },
        h('span', { className: css.directoryTitle }, t('workspaceShort')),
        tags.length ? h('span', { className: css.agentMarkers, 'data-agent-markers': true }, tags) : null,
        ...indicators,
      )
    return h('span', { style: S.label, title: row.path }, [
      h(
        'span',
        {
          key: 'repo',
          className: css.directoryHeading,
          'data-dev-kit': 'directory-heading',
          style: {
            ...S.line,
            ...(surface === 'dialog'
              ? { paddingRight: 32 * (2 + Number(actions.terminal) + Number(actions.codeServer)) }
              : {}),
          },
        },
        [
          h(
            'strong',
            { key: 'n', className: css.directoryTitle, style: S.repo, title: row.repo },
            row.key === 'workspace' ? t('workspaceShort') : row.repo,
          ),
          row.branch !== undefined
            ? h(
                'span',
                {
                  key: 'branch',
                  style: { ...S.branch, flex: '0 1 auto', maxWidth: '48%' },
                  title: row.branch ?? t('detached'),
                },
                row.branch ?? t('detached'),
              )
            : null,
        ],
      ),
      h('span', { key: 'details', style: S.details }, [
        h(
          Button,
          {
            key: 'path',
            variant: 'ghost',
            size: 'sm',
            className: css.pathAction,
            role: 'menuitem',
            style: S.path,
            title: `${statusTitle}\n${t('copyAbsoluteHint')}`,
            'aria-label': `${t('copyPath')}: ${path}`,
            'data-directory-path': true,
            'data-copy-path': row.path,
            onClick: () => copyPath(row, 'absolute'),
            onContextMenu: (event) => {
              event.preventDefault()
              copyPath(row, 'relative')
            },
          },
          path,
        ),
        // The copy outcome lands where the click happened, then clears itself.
        copyNotice?.path === row.path
          ? h(
              'span',
              {
                key: 'copied',
                className: css.copyNotice,
                role: 'status',
                'aria-live': 'polite',
                'data-copy-notice': true,
              },
              copyNotice.text,
            )
          : null,
        tags.length
          ? h('span', { key: 'markers', className: css.agentMarkers, 'data-agent-markers': true }, tags)
          : null,
        indicators.length
          ? h(
              'span',
              {
                key: 'git',
                className: css.gitMarkers,
                // Not `data-agent-markers`: that attribute belongs to the fitting pass,
                // which would start hiding Git badges as if they were Agent tags.
                'data-git-markers': true,
                onClick: () => act(row, 'folder'),
              },
              indicators,
            )
          : null,
        // Status words ride the details line rather than adding a third one. As column
        // children they appeared only sometimes, which changed the row height and made
        // the whole list jump while it was being read.
        row.startOnly ? h('span', { key: 'start', style: { ...S.secondary, flex: 'none' } }, t('start')) : null,
        row.presence !== 'present'
          ? h(
              'span',
              { key: 'presence', style: { ...S.secondary, flex: 'none' } },
              t(
                ({ removed: 'removed', inaccessible: 'inaccessible', unresolved: 'unresolvedPresence' } as const)[
                  row.presence
                ],
              ),
            )
          : null,
      ]),
    ])
  }
  const rowElements = launchRows.map((row) => {
    let codeLink: ReturnType<CodeLauncher['link']> | undefined
    try {
      if (actions.codeServer) codeLink = launchers.codeServer?.link?.(sessionId, row.path)
    } catch {}
    const codeReason = codeLink && !codeLink.ok ? codeLink.reason : undefined
    const href = canBrowse(row) && codeLink?.ok && safeCodeLink(codeLink.url) ? codeLink.url : undefined
    return h('div', { key: row.key, role: 'presentation', className: css.launchEntry }, [
      h(
        'div',
        {
          key: 'row',
          role: 'presentation',
          className: row.key === 'workspace' ? `${css.launchRow} ${css.workspaceRow}` : css.launchRow,
          'data-dev-kit': 'launch-row',
          'data-directory-key': row.key,
        },
        [
          h(Button, {
            key: 'folder',
            variant: 'ghost',
            size: 'sm',
            role: 'menuitem',
            className: row.key === 'workspace' ? `${css.launchMain} ${css.workspaceMain}` : css.launchMain,
            'data-dev-kit': 'launch-main',
            disabled: !canBrowse(row),
            'aria-label': `${t(surface === 'dialog' && row.key !== 'workspace' ? 'agentTreeTitle' : 'folder')}: ${row.repo} (${relativeWorkspacePath(row.path, data.snapshot?.workspaceRoot)})`,
            'data-copy-path': row.path,
            title: folderReady ? row.path : t('folderMissing'),
            onClick: (event) => {
              const root = event?.currentTarget?.closest('details')
              if (surface === 'dialog' && root) {
                event.preventDefault()
                root.open = !root.open
              } else act(row, 'folder')
            },
            onContextMenu: (event) => {
              event.preventDefault()
              copyPath(row, 'relative')
            },
          }),
          h('div', { key: 'content', className: css.rowContent }, describe(row)),
          h('div', { key: 'controls', role: 'group', className: css.launchControls, 'aria-label': row.repo }, [
            surface === 'dialog' && row.key !== 'workspace'
              ? h(Button, {
                  key: 'open-folder',
                  variant: 'ghost',
                  size: 'sm',
                  className: css.launchAction,
                  'aria-label': `${t('folder')}: ${row.repo}`,
                  title: t('folder'),
                  icon: h(FolderGlyph),
                  onClick: (event) => {
                    event.preventDefault()
                    act(row, 'folder')
                  },
                })
              : null,
            h(
              Tooltip,
              {
                key: 'lock',
                label: `${pinnedKey !== undefined && pinnedKey === pathKey(row.path) ? t('unlockDirectory') : t('lockDirectory')}: ${row.repo}`,
                portal: true,
                side: 'top',
                delayMs: 200,
              },
              h(Button, {
                variant: 'ghost',
                size: 'sm',
                role: 'menuitem',
                className: css.launchAction,
                'data-dev-kit': 'launch-lock',
                'aria-pressed': pinnedKey !== undefined && pinnedKey === pathKey(row.path),
                'aria-label': `${pinnedKey !== undefined && pinnedKey === pathKey(row.path) ? t('unlockDirectory') : t('lockDirectory')}: ${row.repo}`,
                icon: h(
                  pinnedKey !== undefined && pinnedKey === pathKey(row.path)
                    ? IconPinFillRegular
                    : IconPinOutlineRegular,
                  { size: 14 },
                ),
                onClick: () => {
                  const locked = pinnedKey !== undefined && pinnedKey === pathKey(row.path)
                  void pin.set(locked ? null : row.path).then((ok) => {
                    if (!ok) setNotice({ seat: sessionId, text: t('lockFailed') })
                  })
                },
              }),
            ),
            actions.terminal
              ? h(
                  Tooltip,
                  {
                    key: 'terminal',
                    label: launchers.terminal ? `${t('terminal')}: ${row.path}` : t('terminalLoading'),
                    portal: true,
                    side: 'top',
                    delayMs: 200,
                  },
                  h(Button, {
                    variant: 'ghost',
                    size: 'sm',
                    role: 'menuitem',
                    className: css.launchAction,
                    'data-dev-kit': 'launch-action',
                    disabled: !canBrowse(row) || !launchers.terminal || pending,
                    'aria-label': `${t('terminal')}: ${row.repo}`,
                    icon: h(TerminalGlyph),
                    onClick: () => act(row, 'terminal'),
                  }),
                )
              : null,
            actions.codeServer
              ? h(
                  Tooltip,
                  { key: 'code', label: `${t('codeServer')}: ${row.path}`, portal: true, side: 'top', delayMs: 500 },
                  h(
                    'a',
                    {
                      role: 'menuitem',
                      className: css.codeLink,
                      'data-dev-kit': 'code-link',
                      href,
                      target: '_blank',
                      rel: 'noopener noreferrer',
                      'aria-disabled': !href || undefined,
                      tabIndex: href ? 0 : -1,
                      'data-tip-reason': href ? undefined : actionMessage(codeReason ?? 'code-server-unavailable', t),
                      'aria-label': `${t('codeServer')}: ${row.repo}`,
                      onClick: (event) => {
                        if (!href) {
                          event.preventDefault()
                          report(codeReason ?? 'code-server-unavailable')
                          return
                        }
                        if (
                          event.defaultPrevented ||
                          event.button > 0 ||
                          event.metaKey ||
                          event.ctrlKey ||
                          event.shiftKey ||
                          event.altKey
                        )
                          return
                        event.preventDefault()
                        const anchor = event.currentTarget
                        act(row, 'codeServer', 'sidebar')
                        // Link activation is not covered by Menu's button selector. Restore
                        // only if focus stayed on the now-removed link/body, never steal it.
                        queueMicrotask(() => {
                          const doc = window.document,
                            focused = doc?.activeElement
                          if (
                            live.current.active &&
                            live.current.seat === sessionId &&
                            trigger.current?.isConnected &&
                            (!focused || focused === doc.body || (focused === anchor && !anchor?.isConnected))
                          )
                            trigger.current.focus()
                        })
                      },
                    },
                    h(CodeGlyph),
                  ),
                )
              : null,
          ]),
        ],
      ),
    ])
  })
  const error = (notice.seat === sessionId ? notice.text : '') || (surfaceError ? t('sidebarMissing') : '')
  const content = open
    ? [
        h(
          'div',
          { key: 'items', ref: markerRoot, className: css.menuItems, onKeyDownCapture: navigateMenuLinks },
          rowElements,
        ),
        !rows.length
          ? h(
              'div',
              { key: 'empty', className: css.launchError, role: 'status' },
              t(data.status === 'loading' ? 'loading' : 'empty'),
            )
          : null,
        // A pin the snapshot no longer reports keeps the strip on the rule order; the
        // operator clears it here rather than being stranded on a vanished checkout.
        pin.lock && !rows.some((row) => pathKey(row.path) === pinnedKey)
          ? h('div', { key: 'pin-gone', className: css.launchError, role: 'status' }, [
              t('lockedGone'),
              h(
                Button,
                {
                  key: 'unpin',
                  variant: 'ghost',
                  size: 'sm',
                  role: 'menuitem',
                  className: css.launchText,
                  'data-dev-kit': 'unpin-stale',
                  onClick: () => void pin.set(null),
                },
                t('unlockDirectory'),
              ),
            ])
          : null,
        data.status !== 'ready' && data.status !== 'loading'
          ? h('div', { key: 'data-error', className: css.launchError, role: 'status' }, t(data.status))
          : null,
        launcherErrorNotice
          ? h('div', { key: 'launcher-error', className: css.launchError, role: 'status' }, launcherErrorNotice)
          : null,
        error
          ? h('div', { key: 'error', className: css.launchError, role: 'alert' }, [
              error,
              h(
                Button,
                {
                  key: 'dismiss',
                  variant: 'ghost',
                  size: 'sm',
                  role: 'menuitem',
                  className: css.launchText,
                  onClick: () => setNotice({ seat: sessionId, text: '' }),
                },
                t('dismiss'),
              ),
            ])
          : null,
        data.status !== 'ready' && data.status !== 'loading'
          ? h(
              Button,
              {
                key: 'retry',
                variant: 'ghost',
                size: 'sm',
                role: 'menuitem',
                className: `${css.launchText} ${css.retry}`,
                'data-dev-kit': 'retry',
                icon: h(IconRefreshOutlineRegular, { size: 16 }),
                onClick: () => {
                  data.retry()
                  setNotice({ seat: sessionId, text: '' })
                },
              },
              t('retry'),
            )
          : null,
      ]
    : null
  const infoAgent =
    agentInfo?.seat === sessionId
      ? data.snapshot?.agents.find((agent) => agent.sessionId === agentInfo.agentId)
      : undefined
  const infoDialog =
    open && agentInfo && infoAgent
      ? h(
          Modal,
          {
            open: true,
            onClose: hideAgentInfo,
            title: t('agentInfo'),
            closeLabel: t('close'),
            className: css.agentInfoDialog,
          },
          h(
            'dl',
            { className: css.agentInfoFields },
            h('dt', null, t('agentName')),
            h('dd', null, infoAgent.label),
            h('dt', null, t('agentId')),
            h('dd', null, infoAgent.sessionId),
            h('dt', null, t('currentCwd')),
            h('dd', null, infoAgent.currentCwd ?? t('unknownCwd')),
            h('dt', null, t('infoDirectory')),
            h('dd', null, agentInfo.path),
            h('dt', null, t('writeRecord')),
            h(
              'dd',
              null,
              agentWroteRow(infoAgent.sessionId, { key: agentInfo.rowKey })
                ? writeDescription(infoAgent.sessionId, { key: agentInfo.rowKey })
                : t('writeEvidenceUnknown'),
            ),
          ),
          h(
            Button,
            {
              variant: 'ghost',
              size: 'sm',
              disabled: ['start-only', 'unavailable'].includes(infoAgent.coverage.status),
              onClick: () => openAgent(infoAgent),
            },
            t('openAgent'),
          ),
          error ? h('div', { role: 'alert' }, error) : null,
        )
      : null
  const view =
    surface === 'dialog'
      ? h(
          Modal,
          {
            open: open && !agentInfo,
            onClose: close,
            title: t('title'),
            headless: true,
            className: css.directoryDialog,
          },
          [
            h(
              'div',
              { key: 'heading', className: css.dialogHeading },
              h('h2', null, t('title')),
              h(Button, {
                variant: 'ghost',
                size: 'sm',
                'data-dev-kit': 'directory-dialog-sidebar',
                'aria-label': t('agentTreeOpenInSidebar'),
                title: t('agentTreeOpenInSidebar'),
                disabled: !TreeView || pending,
                icon: h(FolderGlyph),
                onClick: () => {
                  if (onOpenSidebar) {
                    const request = ++dockGeneration.current
                    const seat = sessionId
                    setPending(true)
                    const finish = (handled: boolean) => {
                      if (
                        !live.current.active ||
                        live.current.seat !== seat ||
                        request !== dockGeneration.current ||
                        !viewOpen.current
                      )
                        return
                      setPending(false)
                      if (!handled) setNotice({ seat, text: t('sidebarMissing') })
                      // A handled cancellation suppresses fallback but is not a
                      // successful dock. Never close a later or unrelated view.
                      else if (!mountedSource || mountedSource.getSnapshot() === seat) close()
                    }
                    try {
                      // Start now, so closing the Modal can cancel the shared
                      // navigation before either render-frame fence completes.
                      const result = onOpenSidebar(seat)
                      void Promise.resolve(result).then(finish, () => finish(false))
                    } catch {
                      finish(false)
                    }
                    return
                  }
                  const service = (ctx.get?.('betterSidebar') ??
                    (ctx as unknown as { betterSidebar?: unknown }).betterSidebar) as BetterSidebar | undefined
                  if (
                    !service?.getTab('dev-kit:agent-tree') ||
                    service.isTabEnabled?.('dev-kit:agent-tree') === false
                  ) {
                    setNotice({ seat: sessionId, text: t('sidebarMissing') })
                    return
                  }
                  try {
                    service.openTab(
                      { type: 'dev-kit:agent-tree', path: '', id: 'dev-kit:agent-tree', meta: { dir: true } },
                      { sessionId },
                    )
                    close()
                  } catch {
                    setNotice({ seat: sessionId, text: t('sidebarMissing') })
                  }
                },
              }),
              h(Button, {
                variant: 'ghost',
                size: 'sm',
                className: css.launchAction,
                'aria-label': t('close'),
                title: t('close'),
                icon: h(IconCloseOutlineRegular, { size: 14 }),
                onClick: close,
              }),
            ),
            h('div', { key: 'tree-and-aux', ref: markerRoot }, [
              h(
                'div',
                {
                  key: 'tree',
                  style: { height: '65vh', minHeight: 200, minWidth: 0, overflow: 'hidden' },
                  'data-dev-kit': 'directory-dialog-tree',
                },
                TreeView
                  ? h(TreeView, {
                      key: sessionId,
                      ctx,
                      service: ctx.get?.('betterSidebar'),
                      scope: {
                        sessionId,
                        ...(validPath(data.snapshot?.workspaceRoot) ? { cwd: data.snapshot.workspaceRoot } : {}),
                      },
                      data: treeSnapshotData(sessionId, data.snapshot, data.status, {
                        workspaceOnly: configSnapshot.value?.workspaceOnly !== false,
                        gitStatus: showGitStatus,
                      }),
                      onRetry: () => store.refresh(sessionId),
                      rpxOptions: configSnapshot.value?.rpx,
                      visible: open,
                      t,
                      expanded,
                      revealed: [],
                      ...(onReferenceFile ? { onReferenceFile } : {}),
                      onToggleDir: (path: string) =>
                        setExpanded((paths) =>
                          paths.includes(path) ? paths.filter((item) => item !== path) : [...paths, path],
                        ),
                      ...(treeNavigation ? { navigation: treeNavigation.navigation } : {}),
                      onOpenFile: async (path: string) => {
                        const navigation = treeNavigation?.navigation
                        try {
                          if (
                            !navigation ||
                            !navigation.current() ||
                            !(await navigation.prepare()) ||
                            !navigation.current()
                          )
                            throw new Error('cancelled')
                          const service = ctx.get?.('betterSidebar') as BetterSidebar | undefined
                          if (!folderCapability(service)) throw new Error('folder-unavailable')
                          service.openTab(
                            { type: 'editor', path, id: `editor:${path}`, meta: { dir: false } },
                            { sessionId },
                          )
                          navigation.accepted('file')
                        } catch (error) {
                          if (navigation?.current()) report(error instanceof Error ? error.message : 'open-failed')
                        }
                      },
                    })
                  : h(
                      'div',
                      { 'data-dev-kit': 'directory-tree-loading' },
                      t(
                        treeModule?.registrarError ||
                          configSnapshot.value?.agentFileTree === false ||
                          !ctx.get?.('betterSidebar')
                          ? 'sidebarMissing'
                          : 'agentTreeLoading',
                      ),
                    ),
              ),
              error ? h('div', { key: 'tree-error', role: 'alert', className: css.launchError }, error) : null,
            ]),
          ],
        )
      : h(
          Menu,
          {
            open: open && !agentInfo,
            portal: true,
            autoFocus: true,
            dense: true,
            align: 'end',
            listClassName: css.recentMenu,
            onClose: close,
            anchor: h(
              Tooltip,
              { portal: true, label: summaryTitle || t('title'), side: 'bottom', delayMs: 500 },
              h(
                Button,
                {
                  ref: trigger,
                  variant: 'ghost',
                  size: buttonSize === 36 ? 'md' : 'sm',
                  className: summary ? css.headerTrigger : undefined,
                  style: buttonSize === 36 ? { ...S.button, width: 36 } : S.button,
                  icon: h(FolderGlyph),
                  title: summaryTitle || t('title'),
                  'aria-label': summaryTitle ? `${t('title')}\n${summaryTitle}` : t('title'),
                  'aria-haspopup': 'menu',
                  'aria-expanded': open,
                  onClick: () => setMenu({ open: !open, seat: sessionId }),
                  onKeyDown: (event) => {
                    if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
                      event.preventDefault()
                      setMenu({ open: true, seat: sessionId })
                    }
                  },
                },
                summary
                  ? h(
                      'span',
                      { className: css.headerSummary, 'data-dev-kit': 'header-summary', title: summaryTitle },
                      summary,
                    )
                  : null,
              ),
            ),
          },
          content,
        )
  if (surface === 'menu' && onOpenSurface)
    return h(
      Tooltip,
      { portal: true, label: summaryTitle || t('title') },
      h(
        Button,
        {
          ref: trigger,
          variant: 'ghost',
          size: buttonSize === 36 ? 'md' : 'sm',
          className: summary ? css.headerTrigger : undefined,
          icon: h(FolderGlyph),
          'data-dev-kit': 'directory-header-button',
          'aria-label': t('title'),
          'aria-haspopup': 'dialog',
          onClick: () => onOpenSurface(sessionId),
          onKeyDown: (event) => {
            if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
              event.preventDefault()
              onOpenSurface(sessionId)
            }
          },
        },
        summary ? h('span', { className: css.headerSummary, 'data-dev-kit': 'header-summary' }, summary) : null,
      ),
    )
  return h(React.Fragment, null, view, infoDialog)
}

interface LoadedModule {
  createLauncher(scope: Context, host?: unknown): unknown
  available?(scope: Context): boolean
}

/**
 * Cache-buster for the separately loaded browser modules.
 *
 * The Client build injects the manifest version, so a release cannot leave this behind
 * the published version; the loader test still asserts the two agree.
 */
const ASSET_VERSION = __DSH_PACKAGE_VERSION__

function loadedModule(value: unknown): value is LoadedModule {
  return record(value) && typeof value.createLauncher === 'function'
}
function launcherContract(value: unknown): value is TerminalLauncher | CodeLauncher {
  return record(value) && typeof value.open === 'function' && typeof value.dispose === 'function'
}
