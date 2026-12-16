import * as React from 'react'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { element as h } from '../element.ts'
import type { Translate } from '../locale.ts'
import type { ViewConfig } from '../settings.tsx'
import { DirectorySwitcher } from '../directory-switcher.tsx'
import { pathKey } from '../directory-model.ts'
import type { AgentTreeView } from './index.ts'
import {
  readRpxSummary,
  rpxConfigPath,
  safeRpxUrl,
  type RpxDirectoryView,
  type RpxView,
  type RpxViewOptions,
} from './rpx-summary.ts'
import {
  consumeRpxShortcut,
  rememberRpxDirectories,
  rpxPendingShortcut,
  rpxSelectedProject,
  selectRpxProject,
  subscribeRpxProject,
  type RpxShortcutRequest,
} from './rpx-target.ts'
import css from './agent-tree.module.css'

/** RPX 品牌字标：三字母转轮廓，缩放时不依赖系统字体；favicon 复用同一字形。 */
export function RpxGlyph() {
  return h(
    'svg',
    {
      // 行内辅助标记固定为 22×7；不随 cap-height 校正重新放大。
      width: 22,
      height: 7,
      // 收紧到字形边界：盒高即字母高度，避免上下留白造成视觉偏移。
      viewBox: '0 3 44 14',
      fill: 'currentColor',
      fillRule: 'evenodd',
      'data-rpx-glyph': 'wordmark',
      'aria-hidden': true,
      focusable: 'false',
    },
    h('path', {
      d: 'M1 3H7.2C11 3 12.8 5 12.8 7.4C12.8 9.3 11.7 10.7 9.9 11.4L13.8 17H9.7L6.4 12H4.2V17H1Z M4.2 5.8V9.3H7C8.7 9.3 9.5 8.7 9.5 7.55C9.5 6.4 8.7 5.8 7 5.8Z',
    }),
    h('path', {
      d: 'M15 3H21.5C25.6 3 27.5 5.2 27.5 7.75C27.5 10.5 25.5 12.5 21.4 12.5H18.3V17H15Z M18.3 5.8V9.7H21.1C23.1 9.7 24.1 9.1 24.1 7.75C24.1 6.4 23.1 5.8 21.1 5.8Z',
    }),
    h('path', { d: 'M28.6 3H32.5L35.7 7.8L38.9 3H42.8L37.7 9.8L43.2 17H39.1L35.7 11.9L32.3 17H28.3L33.6 9.8Z' }),
  )
}

export const EMPTY_RPX: RpxView = { state: 'unavailable', reason: undefined, panelUrl: null, byPath: new Map() }

export function rpxScopeKey(sessionId: string, options?: RpxViewOptions): string {
  return JSON.stringify([sessionId, options?.stateDirectory ?? ''])
}

/** Single discovery read per activation/options/retry, with an identity fence even on close/reopen. */
/** A cold Host needs a moment before session snapshots answer; retry briefly. */
const RPX_READ_RETRIES = 2
const RPX_READ_RETRY_MS = 1500

export function useRpxView(
  sessionId: string,
  visible: boolean,
  options?: RpxViewOptions,
  attempt = 0,
  shortcut?: RpxShortcutRequest,
): RpxView {
  const enabled = options?.enabled !== false
  const scopeKey = rpxScopeKey(sessionId, options)
  const scope = React.useMemo(() => ({ scopeKey }), [scopeKey, visible, enabled, attempt, shortcut])
  const [result, setResult] = React.useState<{ scope: typeof scope; view: RpxView }>()
  React.useEffect(() => {
    if (!visible || !enabled) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    /*
     * 刚启动或刚重启的 Host 可能还没准备好 Session 快照，第一次读取会失败。
     * 这类失败是暂时的：有界自动重试，让标记自己出现，而不是要求用户手动刷新。
     */
    const read = (retry: number) => {
      void readRpxSummary(sessionId, controller.signal).then((view) => {
        if (controller.signal.aborted) return
        // The row menu reads this synchronously when it decides whether to offer RPX.
        rememberRpxDirectories(sessionId, view.byPath.values())
        if (view.state === 'unavailable' && retry < RPX_READ_RETRIES) {
          timer = setTimeout(() => read(retry + 1), RPX_READ_RETRY_MS * (retry + 1))
          return
        }
        setResult({ scope, view: { ...view, scopeKey } })
      })
    }
    read(0)
    return () => {
      controller.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [sessionId, visible, enabled, scope, scopeKey])
  if (!enabled) return { ...EMPTY_RPX, state: 'disabled', scopeKey }
  return visible && result?.scope === scope ? result.view : { ...EMPTY_RPX, reason: 'loading', scopeKey }
}

const noop = (): void => {}

/** Narrow public service contracts: ui-theme getTheme/theme-change and LocaleFace snapshot/subscribe. */
interface RpxThemeSource {
  getTheme(): { preference: string; active: { colorScheme: 'light' | 'dark' } }
}
interface RpxAppearanceContext {
  /** Cordis lookup: returns undefined instead of throwing for a service this scope lacks. */
  get?: (name: string) => unknown
  locale?: { getSnapshot(): { active: string }; subscribe(listener: () => void): () => void }
  on?: (name: 'theme/change', listener: () => void) => () => void
}

/** The existing tree Context supplies both declared services; no private DOM attributes or translated-text guessing. */
function safeService<T>(context: RpxAppearanceContext | undefined, name: string): T | undefined {
  try {
    return (context?.get?.(name) ?? undefined) as T | undefined
  } catch {
    return undefined
  }
}

/** Subscribe through a guarded lookup: a scope proxy may reject both the event method and the service. */
function safeListen(context: RpxAppearanceContext | undefined): (listener: () => void) => () => void {
  try {
    return (listener: () => void) => context?.on?.('theme/change', listener) ?? noop
  } catch {
    return () => noop
  }
}

export function useRpxAppearance(
  ctx: unknown,
  localContainer?: React.RefObject<HTMLElement | null>,
): { theme: RpxTheme; locale: RpxLocale } {
  const context = ctx as RpxAppearanceContext | undefined
  // better-sidebar owns the tab scope, so an un-injected service throws on property
  // access there. Ask through `get()` and degrade to the owned container's
  // color-scheme when this composition does not expose ui-theme.
  const themeSource = safeService<RpxThemeSource>(context, 'theme')
  const localeSource = context?.locale
  const listen = React.useMemo(() => safeListen(context), [context])
  const theme = React.useSyncExternalStore(
    listen,
    React.useCallback((): RpxTheme => {
      try {
        const snapshot = themeSource?.getTheme()
        return snapshot?.preference === 'system' ? 'system' : (snapshot?.active.colorScheme ?? 'system')
      } catch {
        return 'system'
      }
    }, [themeSource]),
    () => 'system' as const,
  )
  const subscribeLocale = React.useCallback(
    (listener: () => void) => {
      try {
        return localeSource?.subscribe(listener) ?? noop
      } catch {
        return noop
      }
    },
    [localeSource],
  )
  const locale = React.useSyncExternalStore(
    subscribeLocale,
    React.useCallback((): RpxLocale => {
      try {
        return /^zh(?:-|$)/i.test(localeSource?.getSnapshot().active ?? '') ? 'zh' : 'en'
      } catch {
        return 'en'
      }
    }, [localeSource]),
    () => 'en' as const,
  )
  // Standalone/optional compositions may lack ui-theme. Read only this owned container's
  // standard computed color-scheme, never a DSH-private attribute or token-to-palette guess.
  const [containerTheme, setContainerTheme] = React.useState<RpxTheme>('system')
  React.useLayoutEffect(() => {
    if (themeSource) return
    const container = localContainer?.current
    if (!container) return
    const view = container.ownerDocument.defaultView
    const refresh = () => {
      const scheme = view?.getComputedStyle(container).colorScheme.trim()
      setContainerTheme(scheme === 'light' || scheme === 'dark' ? scheme : 'system')
    }
    const observer = new MutationObserver(refresh)
    for (let ancestor: HTMLElement | null = container; ancestor; ancestor = ancestor.parentElement)
      observer.observe(ancestor, { attributes: true })
    const media = view?.matchMedia?.('(prefers-color-scheme: dark)')
    media?.addEventListener('change', refresh)
    refresh()
    return () => {
      observer.disconnect()
      media?.removeEventListener('change', refresh)
    }
  }, [themeSource, localContainer])
  return { theme: themeSource ? theme : containerTheme, locale }
}

/** Registration-only row marker: no live-state reads, counts or process controls. */
export function RpxBadge(props: {
  directory: RpxDirectoryView
  directories?: RpxDirectoryView[]
  t: Translate
  onOpen: () => void
}) {
  const { directory, t, onOpen } = props
  const directories = props.directories ?? [directory]
  const detail = directories
    .map((item) => `${item.path}\n${item.services.length} ${t('agentTreeRpxServicesUnit')}`)
    .join('\n')
  return h(
    Tooltip,
    { label: detail, portal: true, side: 'top', delayMs: 200 },
    h(
      'button',
      {
        type: 'button',
        className: css.rpxBadge,
        'data-dev-kit': 'agent-tree-rpx',
        'data-rpx-directory': directory.path,
        ...(directories.length > 1
          ? { 'data-rpx-directories': JSON.stringify(directories.map((item) => item.path)) }
          : {}),
        'aria-label': t('agentTreeRpxBadge'),
        onClick: (event: React.MouseEvent) => {
          event.stopPropagation()
          event.preventDefault()
          onOpen()
        },
        onKeyDown: (event: React.KeyboardEvent) => event.stopPropagation(),
      },
      h(RpxGlyph, null),
    ),
  )
}

export type RpxTheme = 'light' | 'dark' | 'system'
export type RpxLocale = 'zh' | 'en'

function configUrl(
  panelUrl: string | null,
  configPath: string | null,
  theme: RpxTheme,
  locale: RpxLocale,
): string | null {
  if (panelUrl === null || configPath === null) return null
  const url = new URL('/config', panelUrl)
  url.searchParams.set('path', configPath)
  url.searchParams.set('embed', '1')
  url.searchParams.set('theme', theme)
  url.searchParams.set('lang', locale)
  return url.href
}

/** This keyed child owns only load presentation, never inspects cross-origin contents or guesses TLS/HTTP errors. */
function RpxFrame(props: { src: string; t: Translate }) {
  const [loaded, setLoaded] = React.useState(false)
  return h(
    React.Fragment,
    null,
    h(
      'div',
      { className: css.rpxFrameContainer },
      !loaded
        ? h('span', { className: css.rpxFrameLoading, role: 'status' }, props.t('agentTreeRpxFrameLoading'))
        : null,
      h('iframe', {
        src: props.src,
        className: css.rpxFrame,
        title: props.t('agentTreeRpxFrameTitle'),
        sandbox: 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox',
        referrerPolicy: 'no-referrer',
        onLoad: () => setLoaded(true),
      }),
    ),
  )
}

/** The DevKit settings this tab reads: RPX discovery options and the picker's row decorations. */
function usePanelConfig(form: ConfigForm<ViewConfig> | undefined): ViewConfig | undefined {
  const snapshot = React.useSyncExternalStore(
    React.useCallback((listener) => form?.subscribe(listener) ?? (() => undefined), [form]),
    React.useCallback(() => form?.getSnapshot(), [form]),
  )
  return snapshot?.value
}

/** Right-sidebar panel: the shared directory switcher plus one RPX-owned configuration frame. */
export function RpxPanel(props: {
  sessionId: string
  ctx?: unknown
  t: Translate
  options?: RpxViewOptions
  visible?: boolean
  onRetry?: () => void
  /** The DevKit config form, so this tab honors the same switches as the task tree. */
  config?: ConfigForm<ViewConfig> | undefined
  /** The explorer the shared picker mounts; absent when that module is switched off. */
  TreeView?: typeof AgentTreeView | undefined
  treeContext?: unknown
}) {
  const { t, sessionId } = props
  const visible = props.visible !== false
  const panelConfig = usePanelConfig(props.config)
  const options = props.options ?? panelConfig?.rpx
  const viewOptions = {
    workspaceOnly: panelConfig?.workspaceOnly !== false,
    gitStatus: panelConfig?.gitStatus !== false,
    agentMarkers: panelConfig?.agentMarkers !== false,
  }
  // One refresh control owns both halves: the directory summary re-reads and the
  // embedded page remounts, so the panel never shows two competing refresh buttons.
  const [attempt, setAttempt] = React.useState(0)
  const refresh = props.onRetry ?? (() => setAttempt((value) => value + 1))
  const appearance = useRpxAppearance(props.ctx)
  const stored = React.useSyncExternalStore(
    subscribeRpxProject,
    () => rpxSelectedProject(sessionId),
    () => undefined,
  )
  const pendingShortcut = React.useSyncExternalStore(
    subscribeRpxProject,
    () => rpxPendingShortcut(sessionId),
    () => undefined,
  )
  const [held, setHeld] = React.useState<{ sessionId: string; request: RpxShortcutRequest }>()
  const shortcut = visible
    ? (pendingShortcut ??
      (held?.sessionId === sessionId && held.request.configPath === stored ? held.request : undefined))
    : undefined
  React.useLayoutEffect(() => {
    if (!visible) setHeld(undefined)
    else if (pendingShortcut) {
      setHeld({ sessionId, request: pendingShortcut })
      consumeRpxShortcut(sessionId, pendingShortcut)
    } else if (held && (held.sessionId !== sessionId || held.request.configPath !== stored)) setHeld(undefined)
  }, [visible, sessionId, pendingShortcut, held, stored])
  const view = useRpxView(sessionId, visible, options, attempt, shortcut)
  const configs = React.useMemo(
    () =>
      [...view.byPath.values()].flatMap((directory) => {
        // A registry-only directory is openable only while it still has services to show.
        if (!directory.hasConfig && directory.services.length === 0) return []
        const path = rpxConfigPath(directory)
        return path === null ? [] : [[path, directory] as const]
      }),
    [view.byPath],
  )
  const selected = shortcut?.configPath ?? configs.find(([path]) => path === stored)?.[0] ?? configs[0]?.[0] ?? null
  const current = configs.find(([path]) => path === selected)?.[1]
  const panelUrl = safeRpxUrl(view.panelUrl)
  // A requested project that disappeared between discovery and panel load is not a
  // reason to load a different project's controls. Leave its switcher available.
  const src =
    view.state !== 'ready' || !visible || !current
      ? null
      : configUrl(panelUrl, selected, appearance.theme, appearance.locale)
  const empty =
    view.state === 'disabled'
      ? 'agentTreeRpxDisabled'
      : view.reason === 'loading'
        ? 'agentTreeRpxLoading'
        : view.state === 'unavailable'
          ? 'agentTreeRpxReadFailed'
          : panelUrl === null
            ? 'agentTreeRpxPanelUnavailable'
            : 'agentTreeRpxConfigPathUnavailable'
  // Nothing to switch to until discovery reports at least one configured directory.
  const switchable = visible && view.state === 'ready' && panelUrl !== null && configs.length > 0
  const configPathFor = (path: string): string | undefined =>
    configs.find(([, directory]) => pathKey(directory.path) === pathKey(path))?.[0]
  return h(
    'div',
    { className: css.rpxPanel, 'data-dev-kit': 'rpx-panel' },
    h(DirectorySwitcher, {
      sessionId,
      value: current?.path ?? null,
      labels: {
        title: t('agentTreeRpxSwitch'),
        close: t('close'),
        selected: t('agentTreeRpxSelected'),
        choose: t('agentTreeRpxChoose'),
        cancel: t('agentTreeRpxCancel'),
        confirm: t('agentTreeRpxSwitch'),
        unavailable: t('agentTreeRpxTreeUnavailable'),
      },
      TreeView: props.TreeView,
      treeContext: props.treeContext ?? props.ctx,
      treeTranslate: t,
      rpxOptions: options,
      viewOptions,
      disabled: !switchable,
      // The Host reports a verified config candidate for both real config files and
      // registry-only directories, so those are the directories this page can host.
      accept: (path: string) => (configPathFor(path) === undefined ? t('agentTreeRpxNotConfigured') : null),
      onSwitch: (path: string) => {
        const configPath = configPathFor(path)
        if (configPath === undefined) return t('agentTreeRpxNotConfigured')
        setHeld(undefined)
        selectRpxProject(sessionId, configPath)
        return null
      },
      actions: h(
        React.Fragment,
        null,
        view.state === 'disabled'
          ? null
          : h(
              'button',
              { type: 'button', className: css.rpxLinkSmall, onClick: refresh, 'data-rpx-refresh': 'panel' },
              t('agentTreeRpxRefresh'),
            ),
        src === null
          ? null
          : h(
              'a',
              {
                className: css.rpxLinkSmall,
                href: src,
                target: '_blank',
                rel: 'noopener noreferrer',
                referrerPolicy: 'no-referrer',
              },
              t('agentTreeRpxOpenWindow'),
            ),
        panelUrl === null
          ? null
          : h(
              'a',
              {
                className: css.rpxLinkSmall,
                href: panelUrl,
                target: '_blank',
                rel: 'noopener noreferrer',
                referrerPolicy: 'no-referrer',
              },
              t('agentTreeRpxPanel'),
            ),
      ),
    }),
    src === null
      ? h('p', { className: css.rpxMuted, role: 'status' }, t(empty))
      : h(RpxFrame, { key: `${src}#${attempt}`, src, t }),
  )
}
