import { readFile } from 'node:fs/promises'
import { vi } from 'vitest'
import { hookDriver } from '../client/harness.ts'

export function source<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next: T) {
      value = next
      for (const listener of listeners) listener()
    },
    listeners,
  }
}
export async function harness() {
  const code = await readFile(new URL('../../lib/code-server-client.js', import.meta.url), 'utf8')
  let definition: any
  const hooks = hookDriver()
  const window = {
    __ModuleLoader__: {
      load: (value: any) => {
        definition = value
      },
    },
    location: { origin: 'https://host.test:3090' },
    navigator: { language: 'en' },
    open: vi.fn((_url: string, _target: string, _features: string): any => ({})),
  }
  new Function('window', code)(window)
  const imports: string[] = []
  const client = definition.factory((name: string) => {
    imports.push(name)
    if (name === 'react') return hooks.react
    if (name === 'react/jsx-runtime') return { jsx: hooks.react.createElement, jsxs: hooks.react.createElement }
    if (name === '@deepseek-ai/dsh-client-ui-primitives/client')
      return {
        Button: 'Button',
        Menu: 'Menu',
        Modal: 'Modal',
        Tooltip: 'Tooltip',
        IconFolderOpenOutlineRegular: 'IconFolderOpenOutlineRegular',
        IconChevronDownOutlineRegular: 'IconChevronDownOutlineRegular',
      }
    throw new Error('Unexpected module')
  })
  const mounted = source<string | undefined>('seat')
  const forms = new Map<string, ReturnType<typeof source<any>>>([
    ['dev-kit', source<any>({ value: { codeServer: { origin: '', port: 8080, basePath: '/' } } })],
  ])
  const registrations: any[] = [],
    bodies: any[] = [],
    disposers: Array<() => void> = []
  const kindMap = new Map<string, any>()
  const typeRelease = vi.fn(),
    bodyRelease = vi.fn(),
    localeRelease = vi.fn()
  const services = {
    sidebarRight: { mounted, openTab: vi.fn() },
    sidebarRightTabs: {
      get: (kind: string) => kindMap.get(kind),
      register: vi.fn((definition: any) => {
        if (kindMap.has(definition.kind)) throw new Error('Collision')
        kindMap.set(definition.kind, definition)
        registrations.push(definition)
        return () => {
          kindMap.delete(definition.kind)
          typeRelease()
        }
      }),
    },
    slots: {
      inject: vi.fn((_name: string, callback: () => any) => callback()),
      register: vi.fn((options: any, component: any) => {
        bodies.push({ options, component })
        return bodyRelease
      }),
    },
    configForms: { get: (id: string) => forms.get(id) },
    locale: { register: vi.fn(() => localeRelease) },
  }
  const ctx = {
    ...services,
    get: (name: string) => services[name as keyof typeof services],
    effect(factory: () => any) {
      const cleanup = factory()
      if (typeof cleanup === 'function') disposers.push(cleanup)
    },
  }
  return {
    client,
    definition,
    imports,
    hooks,
    window,
    ctx,
    forms,
    services,
    registrations,
    bodies,
    typeRelease,
    bodyRelease,
    localeRelease,
    disposeEffects() {
      for (const cleanup of disposers.reverse()) cleanup()
    },
  }
}
export function tabProps(params: unknown = { root: '/workspace/project', mode: 'sidebar' }) {
  const abort = new AbortController()
  const tab = {
    id: 'own-tab',
    kind: 'dev-kit-code-server',
    visible: true,
    navigation: { params, revision: 1 },
    signal: abort.signal,
  }
  return { tab, abort, props: { sessionId: 'seat', useTabInfo: () => ({ tab }) } }
}
