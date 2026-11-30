import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { Context, Service } from '@deepseek-ai/cordis'
import type { InvocationDescriptor } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { remoteDescriptors } from '../src/remote.js'
import type { PresetManagerView } from '../src/preset-manager.js'
import type { SkillsView } from '../src/types.js'
import { normalizeConfig } from '../src/config.js'

interface NodeView {
  type: string | Component
  props: Record<string, unknown>
  children: unknown[]
}
type Component = (props: Record<string, unknown>) => NodeView | null
interface Registration {
  options: { name: string; id?: string; label?: () => string; inject?: () => { ctx: Context } }
  component: Component
}
interface ClientPlugin {
  inject: string[]
  apply(ctx: Context): Promise<() => Promise<void>>
}
interface LoaderModule {
  id: string
  factory(require: (name: string) => unknown): ClientPlugin
}
interface Result {
  ok: boolean
  value?: unknown
  error?: { code?: string; message: string }
}
interface Call {
  namespace: string
  method: string
  request: unknown
}
interface HookState {
  values: unknown[]
  cursor: number
  refs: { current: unknown }[]
  refCursor: number
  effects: { deps: unknown[] | undefined; clean?: () => void }[]
  effectCursor: number
  pending: (() => void)[]
}
class HookRenderer {
  private readonly hooks = new Map<string, HookState>()
  private current: HookState | undefined
  readonly React = {
    Fragment: 'fragment',
    createElement: (
      type: string | Component,
      props: Record<string, unknown> | null,
      ...children: unknown[]
    ): NodeView => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState: (initial: unknown) => {
      const state = this.required()
      const index = state.cursor++
      if (!(index in state.values)) state.values[index] = initial
      return [
        state.values[index],
        (value: unknown) => {
          state.values[index] =
            typeof value === 'function' ? (value as (old: unknown) => unknown)(state.values[index]) : value
        },
      ]
    },
    useRef: (initial: unknown) => {
      const state = this.required()
      const index = state.refCursor++
      state.refs[index] ??= { current: initial }
      return state.refs[index]
    },
    useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
      const state = this.required()
      const index = state.effectCursor++
      const prior = state.effects[index]
      if (!prior || !deps || JSON.stringify(deps) !== JSON.stringify(prior.deps)) {
        state.pending.push(() => {
          prior?.clean?.()
          const clean = effect()
          state.effects[index] = { deps, ...(typeof clean === 'function' ? { clean } : {}) }
        })
      }
    },
    useId: () => 'test-page',
    useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
  }
  private required(): HookState {
    if (!this.current) throw new Error('Hook outside component')
    return this.current
  }
  render(component: Component, props: Record<string, unknown>): NodeView {
    const expand = (node: unknown, key: string): unknown => {
      if (!node || typeof node !== 'object' || !('type' in node)) return node
      const value = node as NodeView
      if (typeof value.type === 'function') {
        const id = `${key}:${value.type.name}`
        let state = this.hooks.get(id)
        if (!state) {
          state = { values: [], cursor: 0, refs: [], refCursor: 0, effects: [], effectCursor: 0, pending: [] }
          this.hooks.set(id, state)
        }
        const prior = this.current
        this.current = state
        state.cursor = 0
        state.refCursor = 0
        state.effectCursor = 0
        // React passes children inside props; keep that shape so a component can forward them.
        const rendered = value.type({
          ...value.props,
          ...(value.children.length === 0
            ? {}
            : { children: value.children.length === 1 ? value.children[0] : value.children }),
        })
        this.current = prior
        return expand(rendered, id)
      }
      return { ...value, children: value.children.map((child, index) => expand(child, `${key}:${index}`)) }
    }
    const result = expand({ type: component, props, children: [] }, 'root') as NodeView
    for (const state of this.hooks.values()) for (const effect of state.pending.splice(0)) effect()
    return result
  }
  dispose(): void {
    for (const state of this.hooks.values()) for (const effect of state.effects) effect?.clean?.()
  }
}
function find(node: unknown, predicate: (node: NodeView) => boolean): NodeView | null {
  if (!node || typeof node !== 'object' || !('type' in node)) return null
  const value = node as NodeView
  if (predicate(value)) return value
  for (const child of value.children) {
    const match = find(child, predicate)
    if (match) return match
  }
  return null
}
function all(node: unknown, predicate: (node: NodeView) => boolean): NodeView[] {
  if (!node || typeof node !== 'object' || !('type' in node)) return []
  const value = node as NodeView
  return [...(predicate(value) ? [value] : []), ...value.children.flatMap((child) => all(child, predicate))]
}
function button(tree: NodeView, label: string): NodeView {
  const value = find(tree, (item) => item.type === 'button' && item.children.includes(label))
  if (!value) throw new Error(`Button not found: ${label}`)
  return value
}
function input(tree: NodeView, label: string): NodeView {
  const value = find(
    tree,
    (item) => item.props['aria-label'] === label && ['input', 'textarea'].includes(String(item.type)),
  )
  if (!value) throw new Error(`Input not found: ${label}`)
  return value
}
function click(node: NodeView): unknown {
  return (node.props.onClick as () => unknown)()
}
function change(node: NodeView, value: unknown, checked?: boolean): void {
  ;(node.props.onChange as (event: unknown) => void)({ target: { value, checked } })
}
const flush = async () => {
  await new Promise<void>((resolve) => setImmediate(resolve))
}
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
const spec = (id: string, name = id) => ({
  id,
  name,
  description: `${name} description`,
  prompt: `${name} prompt`,
  skills: ['one'],
  toolset: 'standard' as const,
  plugins: [],
})
function managerView(): PresetManagerView {
  return {
    revision: 0,
    sourceKey: 'repo-a',
    commit: 'commit-a',
    ptcAvailable: true,
    opsAvailable: true,
    candidates: [
      {
        id: 'dev',
        runtimeId: 'preset-repo-a-dev',
        repository: 'repo-a',
        variants: { standard: true, ptc: false, opsPtc: false },
        sourceKey: 'repo-a',
        commit: 'commit-a',
        valid: true,
        selected: false,
        status: 'available',
        spec: spec('dev', 'Development'),
      },
    ],
    localPresets: [],
    selectedRepositoryIds: [],
    imports: [],
    versions: [],
    catalogError: null,
    runtimeErrors: {},
    coldResumeLimitation: 'Live revision leases; cold resume uses current registered definitions.',
  }
}
function skillsView(): SkillsView {
  const config = normalizeConfig({ repository: 'git@git.example.com:acme/presets.git', autoSync: false })
  return {
    config,
    effectiveConfig: config,
    pending: false,
    status: {
      state: 'ready',
      repository: config.repository,
      branch: config.branch,
      cacheRoot: config.cacheRoot,
      commit: 'commit-a',
      generation: 'a',
      lastAttempt: null,
      lastSuccess: null,
      error: null,
      nextCheck: null,
      operation: null,
    },
    pendingStatus: null,
    skills: [],
    available: [
      { name: 'one', description: 'First skill', valid: true, selected: true },
      { name: 'two', description: 'Second skill', valid: true, selected: false },
      { name: 'invalid', description: 'Invalid skill', valid: false, selected: false },
    ],
  }
}
function emptySource(autoSync = true): SkillsView {
  const view = skillsView()
  const config = normalizeConfig({ repository: view.config.repository, autoSync })
  return {
    ...view,
    config,
    effectiveConfig: config,
    status: { ...view.status, state: 'unavailable', commit: null, generation: null },
    available: [],
  }
}
function emptyManager(): PresetManagerView {
  return { ...managerView(), candidates: [] }
}
async function fixture(
  denied: string[] = [],
  options: {
    skills?: SkillsView
    manager?: PresetManagerView
    delaySync?: boolean
    fail?: (call: Call) => Result | undefined
  } = {},
) {
  const renderer = new HookRenderer()
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  let loaded: LoaderModule | undefined
  vm.runInNewContext(source, {
    window: {
      __ModuleLoader__: {
        load: (value: LoaderModule) => {
          loaded = value
        },
      },
    },
    AbortController,
    setInterval,
    clearInterval,
  })
  if (!loaded) throw new Error('Factory did not load')
  // The client only pulls the shared module table: React for rendering and the
  // primitives package for the dialog shell.
  // The tree walker renders host elements only, so each primitive maps to the element it
  // really renders: a button, an input, or a labelled checkbox row.
  const primitives = {
    Modal: (props: { open?: boolean; title?: string; children?: unknown; footer?: unknown }) =>
      props.open === false
        ? null
        : {
            type: 'div',
            props: { role: 'dialog', 'aria-label': props.title },
            children: [props.children, props.footer].flat(Infinity).filter(Boolean),
          },
    Button: (props: Record<string, unknown>) => ({
      type: 'button',
      props,
      children: [props.children].flat(Infinity).filter(Boolean),
    }),
    Input: (props: Record<string, unknown>) => ({ type: 'input', props, children: [] }),
    Checkbox: (props: {
      checked?: boolean
      label?: string
      disabled?: boolean
      onChange?: (next: boolean) => void
    }) => ({
      type: 'label',
      props: {},
      children: [
        {
          type: 'input',
          props: {
            type: 'checkbox',
            checked: props.checked === true,
            disabled: props.disabled === true,
            'aria-label': props.label,
            onChange: (event: { target: { checked: boolean } }) => props.onChange?.(event.target.checked),
          },
          children: [],
        },
        props.label,
      ],
    }),
    SegmentedControl: (props: {
      id?: string
      value?: string
      options?: readonly { value: string; label: string }[]
      onChange?: (next: string) => void
    }) => ({
      type: 'div',
      props: { role: 'tablist' },
      children: (props.options ?? []).map((option) => ({
        type: 'button',
        props: {
          role: 'tab',
          id: `${props.id}-${option.value}`,
          'data-tab': option.value,
          'aria-selected': props.value === option.value,
          onClick: () => props.onChange?.(option.value),
        },
        children: [option.label],
      })),
    }),
    Switch: (props: { checked?: boolean; label?: string; disabled?: boolean; onChange?: (next: boolean) => void }) => ({
      type: 'input',
      props: {
        type: 'checkbox',
        role: 'switch',
        checked: props.checked === true,
        disabled: props.disabled === true,
        'aria-label': props.label,
        onChange: (event: { target: { checked: boolean } }) => props.onChange?.(event.target.checked),
      },
      children: [],
    }),
    // The frame draws the read-only notice and the save; the page only supplies the draft.
    SettingsForm: (props: {
      labels: { unavailable: string; readOnly: string; saveFailed: string; save: string; saving: string }
      state: {
        available: boolean
        writable: boolean
        dirty: boolean
        invalid: boolean
        saving: boolean
        failed: boolean
      }
      onSave: () => void
      children?: unknown
    }) =>
      props.state.available === false
        ? { type: 'p', props: { role: 'status' }, children: [props.labels.unavailable] }
        : {
            type: 'div',
            props: {},
            children: [
              props.state.writable === false
                ? { type: 'p', props: { role: 'status' }, children: [props.labels.readOnly] }
                : null,
              props.children,
              {
                type: 'button',
                props: {
                  type: 'button',
                  disabled: !props.state.dirty || props.state.invalid || props.state.saving,
                  onClick: props.onSave,
                },
                children: [props.state.saving ? props.labels.saving : props.labels.save],
              },
            ]
              .flat(Infinity)
              .filter(Boolean),
          },
    // One labelled text control; the overridden badge and reset are presentation only here.
    SettingsValueField: (props: {
      id: string
      label: string
      text: string
      disabled?: boolean
      invalid?: boolean
      invalidLabel?: string
      onEdit: (text: string) => void
    }) => ({
      type: 'div',
      props: {},
      children: [
        { type: 'label', props: { htmlFor: props.id }, children: [props.label] },
        {
          type: 'input',
          props: {
            id: props.id,
            type: 'text',
            value: props.text,
            disabled: props.disabled === true,
            'aria-label': props.label,
            onChange: (event: { target: { value: string } }) => props.onEdit(event.target.value),
          },
          children: [],
        },
        props.invalid ? { type: 'p', props: { role: 'alert' }, children: [props.invalidLabel] } : null,
      ].filter(Boolean),
    }),
    Toast: (props: { text?: string }) => ({ type: 'p', props: { role: 'status' }, children: [props.text] }),
  }
  const plugin = loaded.factory((name) => {
    if (name === 'react') return renderer.React
    expect(name).toBe('@deepseek-ai/dsh-client-ui-primitives/client')
    return primitives
  })
  const ctx = new Context()
  const registrations: Registration[] = []
  const calls: Call[] = []
  let descriptors: InvocationDescriptor[] = []
  let manager = options.manager ?? managerView()
  let skills = options.skills ?? skillsView()
  let fail = options.fail
  let pendingSync: ((result: Result) => void) | undefined
  let delaySync = options.delaySync ?? false
  let delayedMethod: { name: string; resolve: (result: Result) => void } | undefined
  const dispatch = async (namespace: string, method: string, request?: unknown): Promise<Result> => {
    const call = { namespace, method, request }
    calls.push(call)
    const refused = fail?.(call)
    if (refused) return refused
    if (namespace === 'presetSource') {
      if (method === 'sync' && delaySync)
        return new Promise((resolve) => {
          pendingSync = resolve
        })
      if (method === 'save') skills = { ...skills, config: request as SkillsView['config'], pending: true }
      return { ok: true, value: skills }
    }
    if (method === 'list') return { ok: true, value: manager }
    if (delayedMethod?.name === method)
      return new Promise<Result>((resolve) => {
        delayedMethod = { name: method, resolve }
      })
    const args = request as Record<string, unknown>
    manager = { ...manager, revision: manager.revision + 1 }
    if (method === 'setExtraSkills') {
      const extra = args.extraSkills as string[]
      manager = {
        ...manager,
        imports: (manager.imports ?? []).map((item) => {
          if (item.runtimeId !== args.runtimeId) return item
          const { extraSkills: _prior, ...rest } = item
          return extra.length ? { ...rest, extraSkills: extra } : rest
        }),
      }
    }
    if (method === 'setRepositorySelection')
      manager = {
        ...manager,
        candidates: manager.candidates.map((item) => ({
          ...item,
          selected: (args.ids as string[]).includes(item.runtimeId),
        })),
        selectedRepositoryIds: args.ids as string[],
      }
    if (method === 'copyRepository' || method === 'createBlank') {
      const id = `preset-local-11111111-1111-4111-8111-111111111111`
      const value =
        method === 'copyRepository'
          ? manager.candidates.find((item) => item.id === args.repositoryId)?.spec
          : {
              ...spec(id),
              name: String(args.name),
              description: String(args.description ?? ''),
              prompt: String(args.prompt ?? ''),
              skills: args.skills as string[],
            }
      if (!value) throw new Error('No template')
      manager = {
        ...manager,
        localPresets: [
          ...manager.localPresets,
          { id, enabled: true, variants: { standard: true, ptc: false, opsPtc: false }, spec: value, status: 'ready' },
        ],
      }
    }
    if (method === 'updateLocal')
      manager = {
        ...manager,
        localPresets: manager.localPresets.map((item) =>
          item.id === args.id
            ? {
                ...item,
                spec: {
                  ...item.spec,
                  name: String(args.name),
                  description: String(args.description),
                  prompt: String(args.prompt),
                  skills: args.skills as string[],
                },
              }
            : item,
        ),
      }
    if (method === 'setLocalEnabled')
      manager = {
        ...manager,
        localPresets: manager.localPresets.map((item) =>
          item.id === args.id ? { ...item, enabled: Boolean(args.enabled) } : item,
        ),
      }
    if (method === 'removeLocal')
      manager = { ...manager, localPresets: manager.localPresets.filter((item) => item.id !== args.id) }
    return { ok: true, value: manager }
  }
  class RemoteFace extends Service {
    constructor() {
      super(ctx, 'remote')
      Object.defineProperty(this, '$mount', {
        configurable: true,
        writable: true,
        value: async (contribution: { descriptors: InvocationDescriptor[] }) => {
          descriptors = contribution.descriptors
          const fibers = ['presetSource', 'presetManager'].map((namespace) =>
            ctx.plugin({
              apply: (child) => {
                class Namespace extends Service {
                  constructor() {
                    super(child, `remote.${namespace}`)
                  }
                }
                const face = new Namespace()
                for (const definition of descriptors.filter((item) => item.namespace === namespace))
                  Object.defineProperty(face, definition.method, {
                    configurable: true,
                    writable: true,
                    value: (request?: unknown) => dispatch(namespace, definition.method, request),
                  })
              },
            }),
          )
          await Promise.all(fibers.map((fiber) => Promise.resolve(fiber)))
          return async () => {
            for (const fiber of fibers) await fiber.dispose()
          }
        },
      })
    }
  }
  new RemoteFace()
  ctx.provide('slots', {
    inject: (_name: string, callback: () => unknown) => callback(),
    register: (options: Registration['options'], component: Component) => {
      registrations.push({ options, component })
      return () => {}
    },
  })
  ctx.provide('locale', {
    getSnapshot: () => ({ active: 'en' }),
    subscribe: () => () => {},
    register: (_name: string, dictionaries: Record<string, Record<string, string>>) => {
      expect(Object.keys(dictionaries.en ?? {})).toEqual(Object.keys(dictionaries.zh ?? {}))
      expect(dictionaries.en?.interval).toBe('Check interval (minutes)')
      expect(dictionaries.zh?.interval).toBe('检查间隔（分钟）')
      expect(dictionaries.en?.pickerRefresh).toBe('Refresh page to update the new-session preset picker.')
      expect(dictionaries.zh?.pickerRefresh).toBe('刷新页面以更新新会话的预设选择器')
      return () => {}
    },
    bind: () => (key: string) => key,
  })
  const mounted = ctx.plugin(plugin)
  await mounted
  const registration = registrations.find((item) => item.options.name === 'settings.section')
  if (!registration) throw new Error('No settings page')
  const props = {
    ...registration.options.inject?.(),
    useRemoteAccess: (endpoint: string) => !denied.includes(endpoint),
    close: () => {},
  }
  const render = () => renderer.render(registration.component, props)
  render()
  await flush()
  render()
  await flush()
  render()
  await flush()
  cleanups.push(async () => {
    renderer.dispose()
    await mounted.dispose()
    await ctx.fiber.dispose()
  })
  return {
    ctx,
    loaded,
    plugin,
    descriptors,
    registrations,
    calls,
    render,
    manager: () => manager,
    skills: () => skills,
    setManager: (value: PresetManagerView) => {
      manager = value
    },
    setSkills: (value: SkillsView) => {
      skills = value
    },
    unmount: () => mounted.dispose(),
    fail: (value: typeof fail) => {
      fail = value
    },
    delaySync: () => {
      delaySync = true
    },
    finishSync: (result: Result) => pendingSync?.(result),
    delayMethod: (name: string) => {
      delayedMethod = { name, resolve: () => undefined }
    },
    finishMethod: (result: Result) => delayedMethod?.resolve(result),
  }
}

describe('Preset extra skills', () => {
  it('binds extra skills on an imported preset and keeps the row readable', async () => {
    const base = managerView()
    const imported = {
      ...base,
      candidates: base.candidates.map((item) => ({ ...item, selected: true })),
      selectedRepositoryIds: base.candidates.map((item) => item.runtimeId),
      imports: base.candidates.map((item) => ({
        runtimeId: item.runtimeId,
        repository: 'repo-a',
        repositoryId: item.id,
        variants: item.variants,
      })),
    }
    const f = await fixture([], { manager: imported })
    // No bound skills means no line: the row states a binding, not its absence.
    expect(find(f.render(), (item) => item.children.includes('extraSkillsEmpty'))).toBeNull()
    const open = all(f.render(), (item) => item.type === 'button' && item.children.includes('extraSkills'))
    expect(open.length).toBeGreaterThan(0)
    await click(open[0]!)
    await flush()
    const dialog = find(f.render(), (item) => item.props.role === 'dialog')
    expect(dialog).not.toBeNull()
    // Scope both interactions to the dialog: the row also carries variant checkboxes.
    const box = all(dialog, (item) => item.type === 'input' && item.props.type === 'checkbox')[0]!
    change(box, true, true)
    await flush()
    const reopened = find(f.render(), (item) => item.props.role === 'dialog')
    const save = all(reopened, (item) => item.type === 'button' && item.children.includes('savePreset'))[0]!
    await click(save)
    await flush()
    const request = f.calls.find((call) => call.method === 'setExtraSkills')?.request as
      | { extraSkills: string[]; confirmed: boolean }
      | undefined
    expect(request?.confirmed).toBe(true)
    expect(request?.extraSkills).toHaveLength(1)
  })
})
describe('Preset extras search', () => {
  it('filters the skill list so a long repository stays usable', async () => {
    const base = managerView()
    const imported = {
      ...base,
      candidates: base.candidates.map((item) => ({ ...item, selected: true })),
      selectedRepositoryIds: base.candidates.map((item) => item.runtimeId),
      imports: base.candidates.map((item) => ({
        runtimeId: item.runtimeId,
        repository: 'repo-a',
        repositoryId: item.id,
        variants: item.variants,
      })),
    }
    const f = await fixture([], { manager: imported })
    const open = all(f.render(), (item) => item.type === 'button' && item.children.includes('extraSkills'))[0]!
    await click(open)
    await flush()
    const dialog = () => find(f.render(), (item) => item.props.role === 'dialog')
    const boxes = () => all(dialog(), (item) => item.type === 'input' && item.props.type === 'checkbox')
    // Only valid candidates are offerable, so the fixture lists its two healthy skills.
    expect(boxes().length).toBe(2)
    const search = all(dialog(), (item) => item.type === 'input' && item.props.type === 'search')[0]!
    change(search, 'First')
    await flush()
    expect(boxes().length).toBe(1)
    // Clearing the query brings the whole repository back.
    change(all(dialog(), (item) => item.type === 'input' && item.props.type === 'search')[0]!, '')
    await flush()
    expect(boxes().length).toBe(2)
  })
})
describe('Preset revision races', () => {
  it('lets an unchanged draft follow a background republish instead of rejecting the save', async () => {
    // Opening on an empty cache starts a sync; its republish bumps the revision under the page.
    const f = await fixture([], { skills: emptySource(), manager: emptyManager(), delaySync: true })
    f.setSkills({ ...skillsView(), status: { ...skillsView().status, state: 'ready' } })
    f.setManager({ ...managerView(), revision: 7 })
    f.finishSync({ ok: true, value: skillsView() })
    await flush()
    f.render()
    await flush()
    f.render()
    await flush()
    // Ticking a preset after that must save with the newest revision, not the one first loaded.
    const row = all(f.render(), (item) => item.type === 'input' && item.props.type === 'checkbox')[0]
    if (!row) throw new Error('Missing preset checkbox')
    change(row, true, true)
    await flush()
    click(button(f.render(), 'saveSelection'))
    const confirm = all(f.render(), (item) => item.type === 'button' && item.children.includes('confirm')).at(-1)!
    await click(confirm)
    await flush()
    expect(f.calls.find((call) => call.method === 'setRepositorySelection')?.request).toMatchObject({
      expectedRevision: 7,
    })
  })
  it('explains a stale revision with the localized note instead of the host sentence', async () => {
    const f = await fixture([], {
      fail: (call) =>
        call.method === 'setRepositorySelection'
          ? {
              ok: false,
              error: {
                code: 'PRESET_CAS_CONFLICT',
                message: 'Preset data changed; refresh before saving (revision 6)',
              },
            }
          : undefined,
    })
    const row = all(f.render(), (item) => item.type === 'input' && item.props.type === 'checkbox')[0]
    if (!row) throw new Error('Missing preset checkbox')
    change(row, true, true)
    await flush()
    click(button(f.render(), 'saveSelection'))
    const confirm = all(f.render(), (item) => item.type === 'button' && item.children.includes('confirm')).at(-1)!
    await click(confirm)
    await flush()
    await flush()
    const tree = f.render()
    expect(find(tree, (item) => item.children.includes('cas'))).not.toBeNull()
    expect(
      find(tree, (item) => item.children.includes('Preset data changed; refresh before saving (revision 6)')),
    ).toBeNull()
  })
})
describe('Preset import feedback', () => {
  it('reports progress while the selection is being prepared', async () => {
    const f = await fixture()
    // Selection is a draft: tick the preset's own checkbox before saving it.
    const row = all(f.render(), (item) => item.type === 'input' && item.props.type === 'checkbox')[0]
    if (!row) throw new Error('Missing preset checkbox')
    change(row, true, true)
    await flush()
    click(button(f.render(), 'saveSelection'))
    const dialog = find(f.render(), (item) => item.props.role === 'dialog')
    expect(dialog).not.toBeNull()
    f.delayMethod('setRepositorySelection')
    const confirm = all(f.render(), (item) => item.type === 'button' && item.children.includes('confirm')).at(-1)!
    await click(confirm)
    await flush()
    // The button is disabled for seconds on a cold cache, so the row also states what is happening.
    expect(find(f.render(), (item) => item.children.includes('importingPresets'))).not.toBeNull()
    f.finishMethod({ ok: true, value: managerView() })
    await flush()
    await flush()
    expect(find(f.render(), (item) => item.children.includes('importingPresets'))).toBeNull()
  })
})
describe('Preset settings discovery', () => {
  const syncs = (f: { calls: Call[] }) => f.calls.filter((call) => call.method === 'sync')
  it('syncs once when the page opens on an empty cache and shows the presets it finds', async () => {
    const f = await fixture([], { skills: emptySource(), manager: emptyManager(), delaySync: true })
    expect(syncs(f)).toHaveLength(1)
    // While the read is in flight the empty list reports progress instead of looking broken.
    expect(find(f.render(), (item) => item.children.includes('syncingSource'))).not.toBeNull()
    expect(find(f.render(), (item) => item.children.includes('noPresets'))).toBeNull()
    f.setSkills({ ...skillsView(), status: { ...skillsView().status, state: 'ready' } })
    f.setManager(managerView())
    f.finishSync({ ok: true, value: skillsView() })
    await flush()
    f.render()
    await flush()
    f.render()
    await flush()
    expect(find(f.render(), (item) => item.children.includes('Development'))).not.toBeNull()
    // The discovery is a one-shot: a re-render must not read the repository again.
    f.render()
    await flush()
    expect(syncs(f)).toHaveLength(1)
  })
  it('reports a failed discovery and reads the repository again on demand', async () => {
    const f = await fixture([], {
      skills: emptySource(),
      manager: emptyManager(),
      fail: (call) =>
        call.method === 'sync' ? { ok: false, error: { message: 'repository unreachable' } } : undefined,
    })
    expect(syncs(f)).toHaveLength(1)
    expect(find(f.render(), (item) => item.children.includes('repository unreachable'))).not.toBeNull()
    // The empty list offers its own read, separate from the one the source tab always carries.
    const retry = all(f.render(), (item) => item.type === 'button' && item.children.includes('sync'))[0]!
    expect(retry).toBeDefined()
    expect(retry.props.disabled).toBeFalsy()
    f.fail(undefined)
    await click(retry)
    await flush()
    await flush()
    expect(syncs(f)).toHaveLength(2)
  })
  it('keeps discovery manual when automatic checks are off or a cache already exists', async () => {
    const disabled = await fixture([], { skills: emptySource(false), manager: emptyManager() })
    expect(syncs(disabled)).toHaveLength(0)
    // The empty state still offers the manual read the switch leaves as the only trigger.
    expect(find(disabled.render(), (item) => item.children.includes('noPresets'))).not.toBeNull()
    const reads = all(disabled.render(), (item) => item.type === 'button' && item.children.includes('sync'))
    expect(reads).toHaveLength(2)
    expect(reads.every((item) => !item.props.disabled)).toBe(true)
    const cached = await fixture([], { skills: { ...skillsView(), config: normalizeConfig({ autoSync: true }) } })
    expect(syncs(cached)).toHaveLength(0)
  })
})
describe('Preset native settings client', () => {
  it('registers Settings tabs and exact Remote contracts through actual strict Cordis namespaces', async () => {
    const f = await fixture()
    expect(f.loaded.id).toBe('@vuact/dsh-preset-manager')
    expect(find(f.render(), (item) => item.children.includes('pickerRefresh'))).not.toBeNull()
    expect(f.registrations.find((item) => item.options.name === 'settings.section')?.options.id).toBe('preset-manager')
    const shape = (items: readonly InvocationDescriptor[]) =>
      items.map((item) => ({
        namespace: item.namespace,
        method: item.method,
        wires: item.parameters.map((parameter) => parameter.wire),
        symbols: item.parameters.map((parameter) =>
          parameter.codec.mode === 'strict' ? parameter.codec.typeSymbol : 'src-json',
        ),
        cancellation: Boolean(item.cancellation),
      }))
    expect(shape(f.descriptors)).toEqual(shape(remoteDescriptors))
    expect(all(f.render(), (item) => item.props.role === 'tab').map((item) => item.children[0])).toEqual([
      'presetsTab',
      'sourceTab',
    ])
    const bad = f.ctx.plugin({
      inject: ['remote'],
      apply: (child) => {
        const remote = child.get('remote') as { presetManager: unknown }
        return remote.presetManager
      },
    })
    await expect(Promise.resolve(bad)).rejects.toThrow('without inject')
  })
  it('initial discovery and newly discovered presets stay unselected; explicit saving uses precise runtime ids', async () => {
    const f = await fixture()
    const initial = input(f.render(), 'Development')
    expect(initial.props.checked).toBe(false)
    expect(f.calls.filter((call) => call.method === 'setRepositorySelection')).toHaveLength(0)
    change(initial, undefined, true)
    click(button(f.render(), 'saveSelection'))
    expect(f.calls.filter((call) => call.method === 'setRepositorySelection')).toHaveLength(0)
    click(button(f.render(), 'confirm'))
    await flush()
    f.render()
    expect(f.calls.find((call) => call.method === 'setRepositorySelection')?.request).toEqual({
      expectedRevision: 0,
      ids: ['preset-repo-a-dev'],
      confirmed: true,
    })
    f.setManager({
      ...f.manager(),
      candidates: [
        ...f.manager().candidates,
        {
          ...f.manager().candidates[0]!,
          id: 'new',
          runtimeId: 'preset-repo-a-new',
          selected: false,
          spec: spec('new', 'New'),
        },
      ],
    })
    click(button(f.render(), 'refresh'))
    await flush()
    f.render()
    await flush()
    expect(input(f.render(), 'New').props.checked).toBe(false)
  })
  it('readonly candidate viewing is separate from copying an unimported template', async () => {
    const f = await fixture()
    click(button(f.render(), 'view'))
    expect(input(f.render(), 'prompt').props.readOnly).toBe(true)
    expect(f.calls.some((call) => call.method === 'copyRepository')).toBe(false)
    // The copy action opens the create dialog prefilled; nothing is written until it is saved.
    click(button(f.render(), 'copy'))
    f.render()
    expect(input(f.render(), 'name').props.value).toBe('Development')
    expect(f.calls.some((call) => call.method === 'copyRepository')).toBe(false)
    click(button(f.render(), 'createPreset'))
    await flush()
    f.render()
    expect(f.calls.find((call) => call.method === 'copyRepository')?.request).toMatchObject({
      expectedRevision: 0,
      repositoryId: 'dev',
      name: 'Development',
      variants: { standard: true, ptc: false, opsPtc: false },
    })
    expect(f.manager().localPresets).toHaveLength(1)
    expect(f.manager().selectedRepositoryIds).toEqual([])
  })
  it('blank creation and local edits preserve identity, use source-only skill search, and retain CAS drafts', async () => {
    const f = await fixture()
    click(button(f.render(), 'create'))
    expect(input(f.render(), 'prompt').props.value).toBe('')
    change(input(f.render(), 'name'), 'Local')
    change(input(f.render(), 'prompt'), 'my prompt')
    change(input(f.render(), 'searchSkills'), 'Second')
    const two = find(
      f.render(),
      (item) => item.type === 'label' && all(item, (child) => child.children.includes('two')).length > 0,
    )
    if (!two) throw new Error('Missing source skill')
    const checkbox = find(two, (item) => item.type === 'input')
    if (!checkbox) throw new Error('Missing checkbox')
    change(checkbox, undefined, true)
    click(button(f.render(), 'createPreset'))
    await flush()
    f.render()
    const create = f.calls.find((call) => call.method === 'createBlank')
    expect(create?.request).toMatchObject({ name: 'Local', prompt: 'my prompt', skills: ['two'] })
    const id = f.manager().localPresets[0]?.id
    expect(id).toBeDefined()
    change(input(f.render(), 'prompt'), 'retained draft')
    f.fail((call) =>
      call.method === 'updateLocal'
        ? { ok: false, error: { code: 'PRESET_CAS_CONFLICT', message: 'changed revision' } }
        : undefined,
    )
    f.setManager({ ...f.manager(), revision: 9 })
    click(button(f.render(), 'savePreset'))
    await flush()
    f.render()
    expect(input(f.render(), 'prompt').props.value).toBe('retained draft')
    expect(f.calls.find((call) => call.method === 'updateLocal')?.request).toMatchObject({ id, expectedRevision: 1 })
    click(button(f.render(), 'rebase'))
    f.fail(undefined)
    click(button(f.render(), 'savePreset'))
    await flush()
    expect(f.calls.filter((call) => call.method === 'updateLocal').at(-1)?.request).toMatchObject({
      id,
      expectedRevision: 9,
      prompt: 'retained draft',
    })
  })
  it('enable/delete and capability expansion have independent explicit confirmation actions', async () => {
    const f = await fixture()
    f.setManager({
      ...f.manager(),
      candidates: [{ ...f.manager().candidates[0]!, selected: true, status: 'needs-confirmation' }],
      localPresets: [
        {
          id: 'preset-local-11111111-1111-4111-8111-111111111111',
          enabled: true,
          variants: { standard: true, ptc: false, opsPtc: false },
          status: 'ready',
          spec: spec('local', 'Local'),
        },
      ],
    })
    click(button(f.render(), 'refresh'))
    await flush()
    f.render()
    click(button(f.render(), 'update'))
    expect(f.calls.some((call) => call.method === 'confirmRepositoryUpdate')).toBe(false)
    click(button(f.render(), 'confirm'))
    await flush()
    f.render()
    expect(f.calls.find((call) => call.method === 'confirmRepositoryUpdate')?.request).toMatchObject({
      repositoryId: 'dev',
      confirmed: true,
    })
    click(button(f.render(), 'disable'))
    expect(f.calls.some((call) => call.method === 'setLocalEnabled')).toBe(false)
    click(button(f.render(), 'confirm'))
    await flush()
    f.render()
    expect(f.calls.find((call) => call.method === 'setLocalEnabled')?.request).toMatchObject({
      enabled: false,
      confirmed: true,
    })
    click(button(f.render(), 'remove'))
    expect(f.calls.some((call) => call.method === 'removeLocal')).toBe(false)
    // The delete dialog's accept button repeats the row label, so scope the click to the dialog.
    const deleteDialog = find(
      f.render(),
      (item) => item.props.role === 'dialog' && item.props['aria-label'] === 'deleteConfirm',
    )
    click(button(deleteDialog as NodeView, 'remove'))
    await flush()
    expect(f.manager().localPresets).toHaveLength(0)
  })
  it('preserves cross-source runtime selection identities and requires manual clearing', async () => {
    const f = await fixture()
    const current = f.manager().candidates[0]!
    f.setManager({
      ...f.manager(),
      candidates: [
        current,
        {
          ...current,
          runtimeId: 'preset-repo-old-dev',
          sourceKey: 'repo-old',
          selected: true,
          status: 'retained',
          spec: spec('dev', 'Old source'),
        },
      ],
      selectedRepositoryIds: ['preset-repo-old-dev'],
    })
    click(button(f.render(), 'refresh'))
    await flush()
    f.render()
    change(input(f.render(), 'Development'), undefined, true)
    click(button(f.render(), 'saveSelection'))
    click(button(f.render(), 'confirm'))
    await flush()
    f.render()
    expect(f.calls.filter((call) => call.method === 'setRepositorySelection').at(-1)?.request).toMatchObject({
      ids: ['preset-repo-old-dev', 'preset-repo-a-dev'],
    })
    change(input(f.render(), 'Old source'), undefined, false)
    click(button(f.render(), 'saveSelection'))
    click(button(f.render(), 'confirm'))
    await flush()
    expect(f.calls.filter((call) => call.method === 'setRepositorySelection').at(-1)?.request).toMatchObject({
      ids: ['preset-repo-a-dev'],
    })
  })
  it('hides mutation authority behind exact endpoint permissions and keeps blank drafts across refresh', async () => {
    const f = await fixture(['presetManager/copyRepository', 'presetManager/confirmRepositoryUpdate'])
    expect(button(f.render(), 'copy').props.disabled).toBe(true)
    click(button(f.render(), 'create'))
    change(input(f.render(), 'name'), 'Unsaved local')
    change(input(f.render(), 'prompt'), 'draft text')
    click(button(f.render(), 'refresh'))
    await flush()
    expect(input(f.render(), 'prompt').props.value).toBe('draft text')
    expect(button(f.render(), 'create').props.disabled).toBe(true)
    expect(button(f.render(), 'copy').props.disabled).toBe(true)
  })
  it('local skill selection uses effective source candidates while a new source is pending', async () => {
    const f = await fixture()
    f.setSkills({
      ...f.skills(),
      pending: true,
      available: [{ name: 'pending-only', description: 'Unvalidated source', valid: true, selected: false }],
      effectiveAvailable: [{ name: 'one', description: 'Effective source skill', valid: true, selected: true }],
    } as SkillsView)
    click(button(f.render(), 'refresh'))
    await flush()
    click(button(f.render(), 'create'))
    f.render()
    // The editor opens as a dialog titled for the action; classes are hashed by CSS Modules.
    // The locale stub returns the key itself, so the dialog is labelled by its key.
    const editor = find(
      f.render(),
      (item) => item.props.role === 'dialog' && item.props['aria-label'] === 'createPresetTitle',
    )
    expect(find(editor, (item) => item.children.includes('one'))).not.toBeNull()
    expect(find(editor, (item) => item.children.includes('pending-only'))).toBeNull()
    expect(find(editor, (item) => item.children.includes('invalid'))).toBeNull()
  })
  it('wires the tab control to matching panels', async () => {
    const f = await fixture()
    // The shared control owns the tablist roles and arrow-key walking; this checks our wiring.
    expect(button(f.render(), 'presetsTab').props['aria-selected']).toBe(true)
    expect(all(f.render(), (item) => item.props.role === 'tabpanel').map((item) => item.props.hidden)).toEqual([
      false,
      true,
    ])
    click(button(f.render(), 'sourceTab'))
    expect(button(f.render(), 'sourceTab').props['aria-selected']).toBe(true)
    expect(all(f.render(), (item) => item.props.role === 'tabpanel').map((item) => item.props.hidden)).toEqual([
      true,
      false,
    ])
  })
  it('source saves remain explicit, failed writes preserve draft and both namespaces unload', async () => {
    const f = await fixture()
    click(button(f.render(), 'sourceTab'))
    change(input(f.render(), 'branch'), 'feature')
    click(button(f.render(), 'save'))
    expect(f.calls.some((call) => call.method === 'save')).toBe(false)
    f.fail((call) =>
      call.method === 'save' ? { ok: false, error: { message: 'configuration not writable' } } : undefined,
    )
    click(button(f.render(), 'confirm'))
    await flush()
    expect(input(f.render(), 'branch').props.value).toBe('feature')
    f.fail(undefined)
    click(button(f.render(), 'save'))
    click(button(f.render(), 'confirm'))
    await flush()
    expect(f.calls.filter((call) => call.method === 'save').at(-1)?.request).toMatchObject({
      branch: 'feature',
      presetManifestPath: 'dsh/presets',
    })
    await f.unmount()
    expect(f.ctx.get('remote.presetManager')).toBeUndefined()
    expect(f.ctx.get('remote.presetSource')).toBeUndefined()
  })
  it('source configuration retains defaults and cancellation wins over a late synchronization result', async () => {
    const f = await fixture()
    click(button(f.render(), 'sourceTab'))
    expect(input(f.render(), 'repository').props.value).toBe('git@git.example.com:acme/presets.git')
    expect(input(f.render(), 'branch').props.value).toBe('master')
    // The official value field renders text and never rewrites what the user typed.
    expect(input(f.render(), 'interval').props.value).toBe('240')
    expect(input(f.render(), 'presetManifestPath').props.value).toBe('dsh/presets')
    f.delaySync()
    click(button(f.render(), 'sync'))
    const cancelled = click(button(f.render(), 'cancel'))
    await cancelled
    await flush()
    f.finishSync({ ok: false, error: { message: 'old sync failed' } })
    await flush()
    expect(find(f.render(), (item) => item.children.includes('cancelled'))).not.toBeNull()
    expect(find(f.render(), (item) => item.children.includes('old sync failed'))).toBeNull()
  })
})
