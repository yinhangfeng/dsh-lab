import * as React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { COPY, SessionDocsBody, type LocaleKey } from './SessionDocsBody.tsx'
import { sessionDocsTabIcon } from './tab-icons.tsx'
export { COPY, __pure } from './SessionDocsBody.tsx'

/** Tab type identity; the package prefix keeps it clear of other plugins. */
export const KIND = 'dev-kit-session-docs'
export const ID = '@vuact/dsh-dev-kit/session-docs'
export const BODY = 'sidebar.right.pane.tab'
export const NS = 'plugin.dev-kit-session-docs'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'plugin.dev-kit-session-docs': LocaleKey
  }
}

/**
 * Own the tab type, its guide entry, locale and body registration.
 *
 * The type is reachable only through the guide page: there is no public API that
 * makes a page type appear per Session on its own.
 */
export function createLauncher(ctx: Context) {
  const cleanups: Array<() => void> = []
  let disposed = false
  const locale = ctx.get('locale') ?? ctx.locale
  const tabs = ctx.get('sidebarRightTabs') ?? ctx.sidebarRightTabs
  const slots = ctx.get('slots') ?? ctx.slots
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
    if (typeof ctx.effect === 'function') ctx.effect(install, `dev-kit session-docs: ${label}`)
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
              id: 'session-docs',
              order: 20,
              title: () => t('title'),
              description: () => t('description'),
              icon: sessionDocsTabIcon,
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
            return <SessionDocsBody sessionId={props.sessionId} visible={tab.visible} t={props.t} />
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
  if (typeof ctx.effect === 'function') ctx.effect(() => dispose, 'dev-kit session-docs: lifetime')
  return { dispose, KIND, ID }
}
