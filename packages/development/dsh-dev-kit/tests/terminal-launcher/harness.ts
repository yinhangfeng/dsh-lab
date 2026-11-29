import { readFile } from 'node:fs/promises'
import { vi } from 'vitest'

export async function nativeModule() {
  const source = await readFile(new URL('../../lib/terminal-client.js', import.meta.url), 'utf8')
  let definition: any,
    nextId = 0
  const events = new Map<string, Set<(event: any) => void>>()
  const document = {
    addEventListener: vi.fn((name: string, callback: (event: any) => void) => {
      const listeners = events.get(name) ?? new Set()
      listeners.add(callback)
      events.set(name, listeners)
    }),
    removeEventListener: vi.fn((name: string, callback: (event: any) => void) => events.get(name)?.delete(callback)),
    dispatch(name: string, event: any) {
      for (const callback of events.get(name) ?? []) callback(event)
    },
  }
  const window = {
    document,
    __ModuleLoader__: {
      load(value: any) {
        definition = value
      },
    },
    crypto: {
      randomUUID: () => `new-${++nextId}`,
      getRandomValues: (bytes: Uint8Array) => {
        bytes.fill(nextId)
        return bytes
      },
    },
  }
  // Supplemental factory/distribution tests use captured synthetic targets. Real DOM
  // observation/cancellation is tested separately by the source-import Client suite.
  class FixtureElement {
    static [Symbol.hasInstance](value: unknown) {
      return typeof value === 'object' && value !== null
    }
  }
  new Function('window', 'Element', source)(window, FixtureElement)
  const require = vi.fn(() => {
    throw new Error('Pure launcher must not import a renderer, slots, or sidebar fork')
  })
  const module = definition.factory(require)
  return { module, window, require, id: definition.id }
}
export const shell = { path: '/bin/bash', name: 'bash', args: ['-i'] }
export function source<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(callback: () => void) {
      listeners.add(callback)
      return () => listeners.delete(callback)
    },
    set(next: T) {
      value = next
      for (const callback of listeners) callback()
    },
    listeners,
  }
}
export function view(id = 'new-1', initial: any = {}) {
  const state = source<any>({ phase: 'connected', info: { id, state: 'running', shell }, writable: true, ...initial })
  return {
    id,
    state,
    write: vi.fn(),
    acknowledge: vi.fn(),
    mount: vi.fn(),
    connect: vi.fn(),
    close: vi.fn(),
    dispose: vi.fn(),
  }
}
export function frame(target: ReturnType<typeof view>, data: string, revision: number, extra = {}) {
  target.state.set({ ...target.state.getSnapshot(), ...extra, render: { revision, frame: { type: 'output', data } } })
}
export function controller() {
  const mounted = source<string | undefined>('seat'),
    membership = source<any[]>([]),
    inventory: any[] = [],
    views = new Map<string, ReturnType<typeof view>>(),
    occurrences = new Map<string, any>(),
    aborts = new Map<string, AbortController>()
  const ctx = {
    slots: { register: vi.fn() },
    sidebarRightTabs: { register: vi.fn() },
    betterSidebar: undefined,
    sidebarRight: {
      mounted,
      openTabs: membership,
      tabsIn: vi.fn((_id: string) => membership.getSnapshot()),
      tabDomain: {
        occurrence: vi.fn((_sessionId: string, tab: any) => {
          const occurrence = occurrences.get(tab.id)
          if (!occurrence) throw new Error('No committed occurrence')
          return occurrence
        }),
      },
      focusedTarget: vi.fn((element: any) => element?.capturedTarget),
      isTargetCurrent: vi.fn(() => true),
      openTab: vi.fn((_kind: string, options: any) => {
        const id = options.params.terminalId,
          tabId = `tab-${id}`,
          address = `sidebar://terminal/content-${id}`,
          abort = new AbortController()
        aborts.set(tabId, abort)
        const occurrence = {
          sessionId: 'seat',
          tabId,
          id: `occurrence-${id}`,
          signal: abort.signal,
          navigation: source({ address, params: options.params, revision: 1 }),
        }
        occurrences.set(tabId, occurrence)
        membership.set([...membership.getSnapshot(), { id: tabId, kind: 'terminal', contentId: address }])
      }),
    },
    webTerminals: {
      launchShells: vi.fn(async () => ({ shells: [shell], selectedShell: shell.path })),
      recover: vi.fn(async () => inventory),
      view: vi.fn((_sessionId: string, key: string, _address: string, id: string) => {
        if (!views.has(id)) views.set(id, view(id))
        return views.get(id)!
      }),
    },
    remote: {
      terminal: {
        create: vi.fn(async (_session: string, request: any) => {
          const info = { id: request.id, state: 'running', shell }
          inventory.push(info)
          return { ok: true, value: info }
        }),
      },
    },
  }
  return { ctx, mounted, membership, inventory, views, occurrences, aborts }
}
