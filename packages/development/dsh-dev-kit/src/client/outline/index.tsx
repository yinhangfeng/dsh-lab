import * as React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { COPY, type LocaleKey } from './locales.ts'
import { OutlineBody } from './OutlineBody.tsx'
import { outlineTabIcon } from '../tab-icons.tsx'
import type { SessionsLike, UiConversationLike } from './dsh-contract.ts'
export { COPY } from './locales.ts'

/** Tab type identity; the package prefix keeps it clear of other plugins. */
export const KIND = 'dev-kit-outline'
export const ID = '@vuact/dsh-dev-kit/outline'
export const BODY = 'sidebar.right.pane.tab'
export const NS = 'plugin.dev-kit-outline'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'plugin.dev-kit-outline': LocaleKey
  }
}

/**
 * Own the outline tab type, its guide entry, locale and body registration.
 *
 * The tab is reachable only through the guide page, and the body needs the Chat
 * view target to read the Session's messages.
 */
export function createLauncher(ctx: Context) {
  const cleanups: Array<() => void> = []
  let disposed = false
  const locale = ctx.get('locale') ?? ctx.locale
  const tabs = ctx.get('sidebarRightTabs') ?? ctx.sidebarRightTabs
  const slots = ctx.get('slots') ?? ctx.slots
  const resolveUiConversation = (): UiConversationLike | undefined => ctx.get('uiConversation') ?? ctx.uiConversation
  /**
   * The Client session service, resolved lazily for the same reason: the tab is
   * useful without it (it just cannot page older history), so waiting on it here
   * would turn a missing optional service into a missing tab.
   */
  const resolveSessions = (): SessionsLike | undefined =>
    (ctx as unknown as { get?: (name: string) => unknown }).get?.('sessions') as SessionsLike | undefined
  const own = (fn: () => () => void, label: string): void => {
    const install = (): (() => void) => {
      const release = fn()
      let released = false
      const cleanup = (): void => {
        if (released) return
        released = true
        release()
      }
      cleanups.push(cleanup)
      return cleanup
    }
    if (typeof ctx.effect === 'function') ctx.effect(install, `dev-kit outline: ${label}`)
    else install()
  }
  const t = typeof locale?.bind === 'function' ? locale.bind(NS) : (key: LocaleKey): string => COPY.zh[key]
  if (typeof locale?.register === 'function') own(() => locale.register(NS, COPY), 'copy')
  if (
    typeof tabs?.register === 'function' &&
    typeof slots?.inject === 'function' &&
    typeof slots?.register === 'function'
  ) {
    own(
      () =>
        tabs.register({
          id: ID,
          kind: KIND,
          multiple: false,
          priority: 'extension',
          title: () => t('title'),
          guide: [
            {
              id: 'outline',
              order: 30,
              title: () => t('title'),
              description: () => t('description'),
              icon: outlineTabIcon,
            },
          ],
        }),
      'type',
    )
    own(
      () =>
        slots.inject(BODY, () =>
          slots.register({ name: BODY, key: ID, ...(locale ? { locale: NS } : {}) }, (props) => {
            const { tab } = props.useTabInfo()
            // The projection hook is the framework's own; the body calls it with
            // one key, so the outline sees turns the loaded window never held.
            const projection: ((key: string) => unknown) | undefined = props.useProjection
            return (
              <OutlineBody
                sessionId={props.sessionId}
                visible={tab.visible}
                uiConversation={resolveUiConversation}
                sessions={resolveSessions}
                {...(projection === undefined ? {} : { projection })}
                t={props.t as (key: string, params?: Record<string, unknown>) => string}
              />
            )
          }),
        ),
      'body',
    )
  }
  function dispose(): void {
    if (disposed) return
    disposed = true
    for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  }
  if (typeof ctx.effect === 'function') ctx.effect(() => dispose, 'dev-kit outline: lifetime')
  return { dispose, KIND, ID }
}
