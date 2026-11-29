import * as React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { CodeServerFrameProps } from './CodeServerFrame.tsx'
import { CodeServerPanel } from './CodeServerPanel.tsx'
import { useCodeServerDirectories } from './code-server-directories.ts'
import { treeSnapshotData } from './tree/snapshot.ts'
import type { AgentTreeView } from './tree/index.ts'
import type { Translate } from './locale.ts'
import type { ViewConfig } from './settings.tsx'
import { codeServerTabIcon } from './tab-icons.tsx'
import {
  BODY,
  KIND,
  ID,
  COPY,
  __constants,
  __pure,
  codeServerUrl,
  embedReason,
  fail,
  failureMessage,
  isValidFolderPath,
  validNavigation,
  type FailureReason,
  type LocaleKey,
  type Navigation,
  type Result,
} from './code-server-model.ts'
export { KIND, failureMessage, __constants, __pure }

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'plugin.dev-kit-code-server': LocaleKey
  }
}
declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    'dev-kit-code-server': Navigation
  }
}

export interface CodeServerTreeHost {
  subscribe(listener: () => void): () => void
  getSnapshot(): typeof AgentTreeView | undefined
  t: Translate
}
const noTree = (): undefined => undefined
const noTreeSubscription = (): (() => void) => () => undefined

/** Own the menu launcher and sidebar guide entry; iframe UI receives checked data. */
export function createLauncher(ctx: Context, host?: { tree?: CodeServerTreeHost }) {
  const sidebar = ctx.get('sidebarRight') ?? ctx.sidebarRight
  const types = ctx.get('sidebarRightTabs') ?? ctx.sidebarRightTabs
  const slots = ctx.get('slots') ?? ctx.slots
  const forms = ctx.get('configForms')
  const cleanups: Array<() => void> = [],
    listeners = new Set<() => void>()
  let disposed = false,
    version = 0,
    registered = false
  const publish = (): void => {
    version++
    for (const listener of listeners) listener()
  }
  const subscribe = (callback: () => void): (() => void) => {
    listeners.add(callback)
    return () => {
      listeners.delete(callback)
    }
  }
  const getSnapshot = (): number => version
  function own(acquire: () => (() => void) | void, label: string): void {
    const install = (): (() => void) => {
      const release = acquire()
      let released = false
      const cleanup = (): void => {
        if (released) return
        released = true
        if (typeof release === 'function') release()
      }
      cleanups.push(cleanup)
      return cleanup
    }
    if (typeof ctx.effect === 'function') ctx.effect(install, label)
    else install()
  }
  const config = (): unknown => {
    const current = forms?.get<{ codeServer?: unknown }>('dev-kit').getSnapshot().value?.codeServer
    return current === undefined ? forms?.get<unknown>('code-server').getSnapshot().value : current
  }
  const pageOrigin = (): string => window.location.origin
  const current = (sessionId: string): boolean =>
    !disposed && typeof sessionId === 'string' && sessionId.length > 0 && sidebar?.mounted?.getSnapshot() === sessionId
  const link = (root: unknown) => codeServerUrl(pageOrigin(), config(), root)
  function reason(
    sessionId: string,
    root: unknown,
    mode: string,
    signal?: AbortSignal,
    externalTarget = false,
  ): FailureReason | null {
    if (disposed || signal?.aborted) return 'cancelled'
    if (!['sidebar', 'newTab'].includes(mode)) return 'invalid-mode'
    if (typeof sessionId !== 'string' || !sessionId) return 'stale-session'
    if (!(externalTarget && mode === 'newTab') && !current(sessionId))
      return sidebar?.mounted ? 'stale-session' : 'sidebar-unavailable'
    const target = link(root)
    if (!target.ok) return target.reason
    if (mode === 'newTab') return typeof window.open === 'function' ? null : 'popup-blocked'
    if (!registered || types?.get(KIND)?.id !== ID || typeof sidebar.openTab !== 'function')
      return 'sidebar-unavailable'
    return embedReason(pageOrigin(), target.origin)
  }
  function nativeLink(sessionId: string, root: unknown): Result<{ url: string }> {
    try {
      if (disposed) return fail('cancelled')
      if (typeof sessionId !== 'string' || !sessionId) return fail('stale-session')
      const target = link(root)
      return target.ok ? { ok: true, url: target.url } : target
    } catch {
      return fail('invalid-config')
    }
  }
  function modes(sessionId: string, root: unknown) {
    return (['sidebar', 'newTab'] as const).map((mode) => {
      let blocked: FailureReason | null
      try {
        blocked = reason(sessionId, root, mode)
      } catch {
        blocked = 'invalid-config'
      }
      return { mode, enabled: blocked === null, reason: blocked }
    })
  }
  /** Synchronous after preload: retain the originating user gesture and native link semantics. */
  function open(
    sessionId: string,
    root: unknown,
    mode: string,
    signal?: AbortSignal,
    externalTarget = false,
  ): Result<object> {
    try {
      const blocked = reason(sessionId, root, mode, signal, externalTarget)
      if (blocked) return fail(blocked)
      const target = link(root)
      if (!target.ok) return target
      if (mode === 'newTab') {
        try {
          const opened = window.open(target.url, '_blank', 'noopener,noreferrer')
          return opened == null ? fail('popup-unconfirmed') : { ok: true }
        } catch {
          return fail('popup-blocked')
        }
      }
      // Validated by link(root), but the narrowing must remain explicit at the navigation boundary.
      if (typeof root !== 'string') return fail('invalid-folder')
      sidebar.openTab(KIND, { params: { root, mode: 'sidebar' } })
      return { ok: true }
    } catch {
      return fail('open-failed')
    }
  }
  /** HTTP demand and directory mutations stay with the owning Session/tab seat. */
  function CodeServerSeat({
    sessionId,
    frame,
    translate,
  }: {
    sessionId: string
    frame: CodeServerFrameProps
    translate: ((key: LocaleKey) => string) | undefined
  }) {
    const [workspace, setWorkspace] = React.useState<string | undefined>(() =>
      frame.current && isValidFolderPath(frame.defaultRoot) ? frame.defaultRoot : undefined,
    )
    const [selectedRoot, setSelectedRoot] = React.useState<string>()
    const [pickerOpen, setPickerOpen] = React.useState(false)
    const live = frame.current && !frame.disposed && !frame.tab.signal.aborted
    const showing = live && frame.tab.visible
    React.useEffect(() => {
      if (live && workspace === undefined && isValidFolderPath(frame.defaultRoot)) setWorkspace(frame.defaultRoot)
      if (!showing) setPickerOpen(false)
      const cancel = () => setPickerOpen(false)
      frame.tab.signal.addEventListener('abort', cancel, { once: true })
      return () => frame.tab.signal.removeEventListener('abort', cancel)
    }, [live, showing, workspace, frame.defaultRoot, frame.tab.signal])
    const params = frame.tab.navigation.params
    const valid = frame.tab.kind === KIND && (params === undefined || validNavigation(params))
    const root = selectedRoot ?? (validNavigation(params) ? params.root : workspace)
    const TreeView = React.useSyncExternalStore(
      host?.tree?.subscribe ?? noTreeSubscription,
      host?.tree?.getSnapshot ?? noTree,
      noTree,
    )
    const directories = useCodeServerDirectories(sessionId, pickerOpen && showing && valid && TreeView !== undefined)
    const view = forms?.get<ViewConfig>('dev-kit').getSnapshot().value
    const treeData = treeSnapshotData(
      sessionId,
      directories.snapshot,
      directories.status === 'idle' ? 'loading' : directories.status,
      {
        workspaceOnly: view?.workspaceOnly !== false,
        gitStatus: view?.gitStatus !== false,
        agentMarkers: view?.agentMarkers !== false,
      },
    )
    return (
      <CodeServerPanel
        frame={{ ...frame, defaultRoot: workspace, selectedRoot }}
        root={root}
        sessionId={sessionId}
        TreeView={TreeView}
        treeContext={ctx}
        treeData={treeData}
        treeTranslate={host?.tree?.t ?? ((key) => key)}
        open={pickerOpen}
        t={translate}
        onOpenChange={(open) => {
          if (!open || (showing && valid && current(sessionId))) setPickerOpen(open)
        }}
        onRetry={directories.retry}
        onSwitch={(path) => {
          if (!current(sessionId) || frame.tab.signal.aborted || !frame.tab.visible || !valid) return fail('cancelled')
          try {
            const target = link(path)
            if (!target.ok) return target
            const blocked = embedReason(pageOrigin(), target.origin)
            if (blocked) return fail(blocked)
            setSelectedRoot(path)
            return { ok: true }
          } catch {
            return fail('invalid-config')
          }
        }}
      />
    )
  }
  const locale = ctx.get('locale') ?? ctx.locale
  const t =
    typeof locale?.bind === 'function'
      ? locale.bind('plugin.dev-kit-code-server')
      : (key: LocaleKey): string => failureMessage(key, window.navigator?.language)
  if (typeof locale?.register === 'function')
    own(() => locale.register('plugin.dev-kit-code-server', COPY), 'dev-kit code-server: copy')
  if (sidebar?.mounted?.subscribe) own(() => sidebar.mounted.subscribe(publish), 'dev-kit code-server: session')
  for (const id of ['dev-kit', 'code-server']) {
    const form = forms?.get<unknown>(id)
    if (form?.subscribe) own(() => form.subscribe(publish), `dev-kit code-server: ${id} settings`)
  }
  if (
    typeof types?.register === 'function' &&
    typeof slots?.inject === 'function' &&
    typeof slots?.register === 'function'
  ) {
    try {
      own(() => {
        const release = types.register({
          id: ID,
          kind: KIND,
          multiple: true,
          keepMounted: true,
          priority: 'extension',
          title: () => t('title'),
          guide: [
            {
              id: 'code-server',
              order: 25,
              title: () => t('title'),
              description: () => t('description'),
              icon: codeServerTabIcon,
            },
          ],
        })
        registered = true
        return () => {
          registered = false
          release()
        }
      }, 'dev-kit code-server: type')
      own(
        () =>
          slots.inject(BODY, () =>
            slots.register(
              { name: BODY, key: ID, ...(locale ? { locale: 'plugin.dev-kit-code-server' as const } : {}) },
              (props) => {
                const { tab } = props.useTabInfo()
                const workspaceRoot = props.useSessions((sessions) => sessions.byId[props.sessionId]?.cwd)
                React.useSyncExternalStore(subscribe, getSnapshot)
                return (
                  <CodeServerSeat
                    key={`${props.sessionId}:${tab.id}`}
                    sessionId={props.sessionId}
                    translate={props.t}
                    frame={{
                      tab,
                      current: current(props.sessionId),
                      disposed,
                      config: config(),
                      defaultRoot: workspaceRoot,
                      pageOrigin: pageOrigin(),
                      t: props.t,
                      language: window.navigator?.language,
                    }}
                  />
                )
              },
            ),
          ),
        'dev-kit code-server: body',
      )
    } catch {
      registered = false
      for (const cleanup of cleanups.splice(0).reverse()) cleanup()
    }
  }
  function dispose(): void {
    if (disposed) return
    disposed = true
    registered = false
    publish()
    for (const cleanup of cleanups.splice(0).reverse()) cleanup()
    listeners.clear()
  }
  if (typeof ctx.effect === 'function') ctx.effect(() => dispose, 'dev-kit code-server: launcher lifetime')
  return { modes, open, link: nativeLink, dispose, failureMessage, subscribe, getSnapshot }
}
