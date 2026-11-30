import { readFile } from 'node:fs/promises'
import { vi } from 'vitest'
import type { DirectorySnapshot } from '../../src/types.ts'

export type Element = { type: unknown; props: Record<string, any>; children: unknown[] }
export function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!node || typeof node !== 'object' || !('props' in node)) return []
  const item = node as Element
  return [item, ...elements(item.children), ...elements(item.props.anchor), ...elements(item.props.icon)]
}
export function contents(node: unknown): string {
  if (Array.isArray(node)) return node.map(contents).join(' ')
  if (!node || typeof node !== 'object') return node === undefined || node === null ? '' : String(node)
  return contents((node as Element).children)
}
/**
 * Render with one settings group opened. The page starts with every group collapsed, so a test
 * that reads a group's controls from the element tree has to open it first; already-open groups
 * cost no extra render, which keeps this safe to call on every read.
 * @param render - renders the panel and returns its current element tree.
 * @param group - the group key, as carried by `data-dev-kit-settings-group`.
 * @returns the tree with that group open.
 */
export function expandedGroup(render: () => unknown, group: string): unknown {
  const tree = render()
  const section = elements(tree).find((element) => element.props['data-dev-kit-settings-group'] === group)
  const toggle = section
    ? elements(section).find((element) => element.type === 'button' && element.props['aria-expanded'] === false)
    : undefined
  if (!toggle) return tree
  toggle.props.onClick()
  return render()
}
export function snapshot(revision = 'one'): DirectorySnapshot {
  const coverage = {
    status: 'complete' as const,
    throughSeq: 5,
    sourceThroughSeq: 5,
    inheritedEventCount: 0,
    truncated: false,
    unknownExecutions: 0,
    unresolvedPaths: 0,
    notes: [],
  }
  const directories = ['a', 'b'].map((id, index) => ({
    id,
    repositoryId: 'repo',
    repo: 'project',
    branch: id,
    kind: index === 0 ? ('primary' as const) : ('worktree' as const),
    path: `/workspace/${id}`,
    presence: 'present' as const,
    firstSourceSeq: index,
    lastSourceSeq: 5,
    uses: 2,
  }))
  const history = ['a', 'b', 'a'].map((id, index) => ({
    id: `h${index}`,
    directoryIds: [id],
    directoryId: id,
    sourceSeq: index,
    lastSourceSeq: index,
    time: index * 100,
    lastTime: index * 100,
    evidence: ['file-path' as const],
    count: 1,
  }))
  return {
    schemaVersion: 1,
    sessionId: 'seat',
    workspaceRoot: '/workspace',
    revision,
    coverage,
    agents: [
      {
        sessionId: 'seat',
        label: 'same-name',
        relation: 'seat',
        coverage,
        directories,
        history,
        unresolvedPaths: [],
        latestDirectoryId: 'a',
        latestDirectoryIds: ['a'],
        currentCwd: '/workspace/a/src',
      },
      {
        sessionId: 'child',
        label: 'same-name',
        relation: 'teammate',
        coverage,
        directories: [directories[1]!],
        history: [history[1]!],
        unresolvedPaths: [],
        latestDirectoryId: 'b',
        latestDirectoryIds: ['b'],
        currentCwd: '/workspace/b',
      },
    ],
  }
}

// A deterministic React hook driver: effects, reducers and callbacks are real
// client functions. This is not a real React DOM or browser mounting test.
export function hookDriver() {
  const cells: any[] = []
  let cursor = 0,
    pending: Array<() => void> = [],
    dirty = false
  const createElement = (type: unknown, props: Record<string, any> | null, ...children: unknown[]) => ({
    type,
    props: props ?? {},
    children: children.flat(),
  })
  const state = (initial: any) => {
    const index = cursor++
    if (!(index in cells)) cells[index] = typeof initial === 'function' ? initial() : initial
    return [
      cells[index],
      (next: any) => {
        cells[index] = typeof next === 'function' ? next(cells[index]) : next
        dirty = true
      },
    ]
  }
  const react = {
    createElement,
    // Module evaluation creates the blank-home marker. Context propagation itself is
    // covered by real React/DOM tests, not by this deterministic hook-only driver.
    createContext<T>(value: T) {
      return { defaultValue: value, Provider: Symbol('Context.Provider') }
    },
    useContext<T>(context: { defaultValue: T }): T {
      return context.defaultValue
    },
    useState: state,
    useReducer(reducer: any, initial: any, init: any) {
      const index = cursor++
      if (!(index in cells)) cells[index] = init(initial)
      return [
        cells[index],
        (action: any) => {
          const next = reducer(cells[index], action)
          if (next !== cells[index]) dirty = true
          cells[index] = next
        },
      ]
    },
    useRef(initial: any) {
      const index = cursor++
      cells[index] ??= { current: initial }
      return cells[index]
    },
    useCallback(callback: any, deps: any[]) {
      const index = cursor++,
        previous = cells[index]
      if (!previous || deps.some((item, i) => !Object.is(item, previous.deps[i]))) cells[index] = { deps, callback }
      return cells[index].callback
    },
    useSyncExternalStore(subscribe: any, get: any) {
      const index = cursor++,
        previous = cells[index],
        value = get()
      if (!previous || previous.subscribe !== subscribe) {
        pending.push(() => {
          previous?.cleanup?.()
          cells[index] = {
            subscribe,
            cleanup: subscribe(() => {
              dirty = true
            }),
          }
          // React performs this consistency check after a new subscription is mounted.
          if (!Object.is(value, get())) dirty = true
        })
      }
      return value
    },
    // The vendored explorer memoises its row components and derived lists.
    memo(component: any) {
      return component
    },
    // The merged sidebar shell keeps one class error boundary; these factory tests
    // never render it, they only evaluate the module.
    Component: class {
      props: any
      state: any
      constructor(props: any) {
        this.props = props
      }
      setState() {}
      render() {
        return null
      }
    },
    useMemo(factory: () => any, deps: any[]) {
      const index = cursor++,
        previous = cells[index]
      if (!previous || deps.some((item, i) => !Object.is(item, previous.deps[i])))
        cells[index] = { deps, value: factory() }
      return cells[index].value
    },
    useEffect(effect: () => any, deps: any[]) {
      const index = cursor++
      const previous = cells[index]
      if (!previous || deps.some((item, i) => !Object.is(item, previous.deps[i]))) {
        pending.push(() => {
          previous?.cleanup?.()
          cells[index] = { deps, cleanup: effect() }
        })
      }
    },
  }
  return {
    react,
    render(component: (props: any) => unknown, props: any) {
      let output: unknown
      for (let count = 0; count < 20; count++) {
        cursor = 0
        dirty = false
        pending = []
        output = component(props)
        for (const effect of pending) effect()
        if (!dirty) return output
      }
      throw new Error('Hook render did not settle')
    },
    dispose() {
      for (const cell of cells) cell?.cleanup?.()
    },
  }
}
/** Exercise retained legacy menu actions in their menu seat, not the new tree-only Modal. */
export function renderOpenDirectoryMenu(driver: ReturnType<typeof hookDriver>, client: any, props: any): unknown {
  const menuProps = { ...props, surface: 'menu' }
  let tree = driver.render(client.HeaderDirectoryMenu, menuProps)
  const trigger = elements(tree).find((e) => e.props['aria-haspopup'] === 'menu')
  if (trigger && !trigger.props['aria-expanded']) {
    trigger.props.onClick()
    tree = driver.render(client.HeaderDirectoryMenu, menuProps)
  }
  return tree
}
export const bundleText = await readFile(new URL('../../lib/client.js', import.meta.url), 'utf8')

/** The page the fixture plays by default: a reverse-proxied web deployment. */
export const WEB_PAGE = Object.freeze({ baseURI: 'https://host/proxy/', origin: 'https://host' })
/**
 * The official desktop shell's page: the GUI is served from the shell's own `dsh-app:`
 * scheme and every non-static path is forwarded to the Host same-origin. Chromium
 * reports `dsh-app://app` as that page's origin; Node keeps a non-special scheme
 * opaque, so a spec passes `origin: 'null'` to match its own URL semantics.
 */
export const DESKTOP_SHELL_PAGE = Object.freeze({ baseURI: 'dsh-app://app/', origin: 'null' })
export interface FixturePage {
  readonly baseURI: string
  readonly origin: string
}

/** A factory-owned document model: CSS/script nodes never touch a shared DOM or load URLs. */
function fixtureDocument(baseURI: string = WEB_PAGE.baseURI) {
  type Node = {
    tagName: string
    dataset: Record<string, string>
    textContent: string
    remove(): void
    addEventListener: ReturnType<typeof vi.fn>
  }
  const nodes: Node[] = [],
    listeners = new Map<string, Set<(event: { type: string }) => void>>()
  const append = (node: Node) => {
    nodes.push(node)
    return node
  }
  return {
    baseURI,
    visibilityState: 'visible',
    head: { appendChild: vi.fn(append), append: vi.fn((...values: Node[]) => values.forEach(append)) },
    createElement: vi.fn((tagName: string): Node => {
      const node: Node = {
        tagName,
        dataset: {},
        textContent: '',
        addEventListener: vi.fn(),
        remove: vi.fn(() => {
          const index = nodes.indexOf(node)
          if (index >= 0) nodes.splice(index, 1)
        }),
      }
      return node
    }),
    querySelector: vi.fn((selector: string) => {
      const match = /^style\[data-plugin-css=(.+)\]$/.exec(selector)
      return match
        ? (nodes.find((node) => node.tagName === 'style' && node.dataset.pluginCss === JSON.parse(match[1]!)) ?? null)
        : null
    }),
    addEventListener: vi.fn((name: string, listener: (event: { type: string }) => void) => {
      const group = listeners.get(name) ?? new Set()
      group.add(listener)
      listeners.set(name, group)
    }),
    removeEventListener: vi.fn((name: string, listener: (event: { type: string }) => void) => {
      listeners.get(name)?.delete(listener)
    }),
    dispatchEvent: (event: { type: string }) => {
      for (const listener of Array.from(listeners.get(event.type) ?? [])) listener(event)
    },
  }
}

export async function loadClient(
  react?: unknown,
  asyncImport?: (name: string) => Promise<any>,
  page: FixturePage = WEB_PAGE,
) {
  const source = bundleText
  let definition: { id: string; factory: (require: (name: string) => unknown) => any } | undefined
  const document = fixtureDocument(page.baseURI)
  const windowListeners = new Map<string, Set<(event: { type: string }) => void>>()
  const window = {
    __ModuleLoader__: {
      load(value: typeof definition) {
        definition = value
      },
    },
    fetch: vi.fn(),
    addEventListener: vi.fn((name: string, listener: (event: { type: string }) => void) => {
      const listeners = windowListeners.get(name) ?? new Set()
      listeners.add(listener)
      windowListeners.set(name, listeners)
    }),
    removeEventListener: vi.fn((name: string, listener: (event: { type: string }) => void) => {
      windowListeners.get(name)?.delete(listener)
    }),
    dispatchEvent: (event: { type: string }) => {
      for (const listener of Array.from(windowListeners.get(event.type) ?? [])) listener(event)
    },
    document,
    location: { href: page.baseURI, origin: page.origin },
    navigator: { clipboard: { writeText: vi.fn() } },
  }
  // Supplemental factory tests use synthetic geometry. The primary DOM suite
  // exercises actual HTMLElement fitting with controlled jsdom layout measurements.
  class FixtureHTMLElement {
    static [Symbol.hasInstance](value: unknown) {
      return typeof value === 'object' && value !== null
    }
  }
  new Function('window', 'HTMLElement', 'document', source)(window, FixtureHTMLElement, document)
  if (!definition) throw new Error('No ModuleLoader registration')
  const require = Object.assign(
    (name: string) => {
      if (name === '@deepseek-ai/dsh-client-ui-primitives/client')
        return {
          Menu: 'Menu',
          MenuSurface: 'MenuSurface',
          useAnchoredMaxHeight: () => 320,
          Modal: 'Modal',
          Checkbox: 'Checkbox',
          Input: 'Input',
          Tooltip: 'Tooltip',
          Button: 'Button',
          Tag: 'Tag',
          SegmentedControl: 'SegmentedControl',
          IconFolderOpenOutlineRegular: 'IconFolderOpenOutlineRegular',
          IconCodeOutlineRegular: 'IconCodeOutlineRegular',
          IconInspectOutlineRegular: 'IconInspectOutlineRegular',
          IconChevronDownOutlineRegular: 'IconChevronDownOutlineRegular',
          IconRefreshOutlineRegular: 'IconRefreshOutlineRegular',
          IconBranchOutlineRegular: 'IconBranchOutlineRegular',
          IconCloseOutlineRegular: 'IconCloseOutlineRegular',
          IconChevronRightOutlineRegular: 'IconChevronRightOutlineRegular',
          IconFolderCloseRegular: 'IconFolderCloseRegular',
          IconFlatListOutlineRegular: 'IconFlatListOutlineRegular',
          IconListPenOutlineRegular: 'IconListPenOutlineRegular',
        }
      // The vendored file tree is JSX, so it pulls the automatic runtime, and it
      // portals its row menu — both must resolve at bundle load time.
      if (name === 'react/jsx-runtime' || name === 'react/jsx-dev-runtime') {
        // A node is `{ type, props, children }` here, so `children` stays in
        // props for the walkers instead of being spread into createElement.
        const factory = (type: unknown, props: Record<string, unknown> | null) => ({
          type,
          props: props ?? {},
          children: [],
        })
        return { jsx: factory, jsxs: factory, Fragment: Symbol.for('react.fragment') }
      }
      if (name === 'react-dom') return { createPortal: (node: unknown) => node }
      // The merged sidebar shell resolves localized view labels through the platform
      // slot helper. Tests never assert its formatting, so a passthrough keeps the
      // bundle loadable without pretending to implement the registry.
      if (name === '@deepseek-ai/dsh-client-ui-slots/client')
        return {
          resolveSlotLabel: (entry: { label?: unknown }, fallback?: unknown) => entry?.label ?? fallback ?? '',
        }
      if (name !== 'react') throw new Error(`Unexpected import: ${name}`)
      return react ?? hookDriver().react
    },
    asyncImport ? { async: asyncImport } : {},
  )
  const client = definition.factory(require)
  return { client, id: definition.id, window, bundle: source }
}
export async function appliedClient(service?: any, page: FixturePage = WEB_PAGE) {
  const { client, id, window } = await loadClient(undefined, undefined, page)
  const disposers: Array<() => void> = []
  const dictionaries: any[] = [],
    providers: any[] = [],
    slots: any[] = []
  const scope = {
    betterSidebar: service,
    // The real injected scope carries every declared service; a module that fills a
    // slot owned by another plugin reaches for these two.
    slots: {
      inject: (_name: string, callback: () => any) => callback(),
      register: (descriptor: any, component: any) => slots.push({ descriptor, component }),
    },
    modelDirectories: {
      directoryFor: () => {
        throw new Error('no directory for this Session')
      },
    },
    effect(factory: () => any) {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  const context = {
    // The declared ConfigForm service exists even when no accepted DevKit form is available.
    configForms: { get: (_namespace: string) => undefined },
    locale: {
      register: (namespace: string, value: any) => {
        dictionaries.push({ namespace, value })
        return vi.fn()
      },
      bind: () => (key: string) => key,
    },
    slots: {
      inject: (_name: string, callback: () => any) => callback(),
      register: (descriptor: any, component: any) => slots.push({ descriptor, component }),
    },
    effect: scope.effect,
    inject: vi.fn((_names: string[], callback: (scope: any) => void) => {
      if (service) callback(scope)
    }),
  }
  if (service)
    service.registerDirectoryContextProvider = vi.fn((descriptor: any) => {
      providers.push(descriptor)
      return vi.fn()
    })
  client.apply(context)
  return {
    client,
    id,
    window,
    providers,
    slots,
    dictionaries,
    context,
    scope,
    dispose: () => {
      for (const dispose of disposers.reverse()) dispose()
    },
  }
}
