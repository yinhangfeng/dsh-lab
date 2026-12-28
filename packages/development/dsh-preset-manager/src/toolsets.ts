import { createHash } from 'node:crypto'
import type { HostGeneration } from './host-generation.js'
import { hostRows } from './host-preset-rows.js'
import type { HostLeafRow, HostRowSpec } from './host-preset-rows.js'
import type { JsonObject, JsonValue } from './types.js'

/** Fingerprint of the vendored rows a generation compiles to. */
function rowsFingerprint(generation: HostGeneration): string {
  const rows = JSON.stringify([hostRows(generation, 'standard'), hostRows(generation, 'ptc')])
  return createHash('sha256').update(rows).digest('hex').slice(0, 8)
}
/**
 * Baselines: the row composition of each Host generation, plus a fingerprint of that table.
 *
 * They are the recompile trigger. A stored version keeps the baseline it was compiled against and is
 * reused only while this string matches, so a Host upgrade — or a corrected row table — makes every
 * active preset rebuild its rows instead of mounting stale or missing ones. Keying on the table
 * itself also covers a Host that stays on the same release line but ships a different composition.
 */
export const TOOLSET_BASELINE = `0.3.0-rc.1+${rowsFingerprint('0.3')}`
/** 0.4 retired the workflow engine and added `progress-updates` ahead of the instruction rows. */
export const TOOLSET_BASELINE_0_4 = `0.4.0-rc.1+${rowsFingerprint('0.4')}`
export type Toolset = 'standard' | 'ptc'
export const COMPONENT_PACKAGES = {
  'agent-instructions': '@deepseek-ai/dsh-agent-instructions',
  'time-context': '@deepseek-ai/dsh-time-context',
  terminal: '@deepseek-ai/dsh-tool-bash',
  filesystem: '@deepseek-ai/dsh-tool-fs',
  'fs-search': '@deepseek-ai/dsh-tool-fs-search',
  jobs: '@deepseek-ai/dsh-tool-jobs',
  schedule: '@deepseek-ai/dsh-tool-schedule',
  'skill-filesystem': '@deepseek-ai/dsh-skill-filesystem',
  'tool-skill': '@deepseek-ai/dsh-tool-skill',
  'goal-command': '@deepseek-ai/dsh-command-goal',
  'goal-tool': '@deepseek-ai/dsh-tool-goal',
  'ask-user': '@deepseek-ai/dsh-tool-ask-user',
  todo: '@deepseek-ai/dsh-tool-todo',
  web: '@deepseek-ai/dsh-tool-web',
  present: '@deepseek-ai/dsh-tool-present',
  office: '@deepseek-ai/dsh-tool-document',
  'plugin-tools': '@deepseek-ai/dsh-plugin-manager/tools',
  'plugin-market-tools': '@deepseek-ai/dsh-plugin-market/tools',
  'ptc-executor': '@deepseek-ai/dsh-tool-registry-ptc',
  cordis: '@deepseek-ai/dsh-tool-cordis',
} as const
export type Component = keyof typeof COMPONENT_PACKAGES
/**
 * Package names a compiled preset may carry for one component besides the current one.
 *
 * `0.3.0` renamed the Office tools to `dsh-tool-document` and the PTC executor to
 * `dsh-tool-registry-ptc`. Presets compiled against the older Host keep the older names, and
 * refusing them would invalidate every preset a user already imported — so a compiled row is
 * read by either name while new compilations emit the current one.
 *
 * `dsh-office-kit` is here because one release compiled `preset-office` to it. That package is
 * the Host's own `officeKit` provider, mounted by every profile composition, so a preset that
 * mounts it again fails with `service "officeKit" has been registered`. It stays readable only so
 * the stored row can be rewritten to the current consumer row instead of becoming unreadable.
 */
export const LEGACY_COMPONENT_PACKAGES: Partial<Record<Component, readonly string[]>> = {
  office: ['@deepseek-ai/dsh-tool-office', '@deepseek-ai/dsh-office-kit'],
  'ptc-executor': ['@deepseek-ai/dsh-tool-executor-ptc'],
}

/** Every package name a compiled row may carry for `component`, current name first. */
export function componentPackageNames(component: Component): readonly string[] {
  return [COMPONENT_PACKAGES[component], ...(LEGACY_COMPONENT_PACKAGES[component] ?? [])]
}

export interface SafeComponent {
  id: string
  component: Component
  config: JsonObject
  enabled: boolean
}
export interface LeafEntry {
  id: string
  name: string
  config?: JsonObject
  disabled?: boolean
}
/** A `cordis:group` row: its children mount inside the isolated group, exactly as DSH declares them. */
export interface GroupEntry {
  id: string
  name: 'cordis:group'
  group: true
  isolate: Record<string, true>
  config: readonly LeafEntry[]
}
export type PluginEntry = LeafEntry | GroupEntry
export interface CompiledPresetDefinition {
  id: string
  name: string
  description: string
  plugins: PluginEntry[]
}

export function plainObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype)
    throw new Error(`Invalid ${label}`)
  return value as Record<string, unknown>
}
export function exactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error(`Unsupported ${label} field: ${key}`)
}
export function identifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,95}$/.test(value)) throw new Error(`Invalid ${label}`)
  return value
}

export function parseComponent(value: unknown): SafeComponent {
  const object = plainObject(value, 'component')
  exactKeys(object, ['id', 'component', 'config', 'enabled'], 'component')
  const id = identifier(object.id, 'component id')
  if (typeof object.component !== 'string' || !Object.hasOwn(COMPONENT_PACKAGES, object.component))
    throw new Error('Unsupported component')
  const component = object.component as Component
  if (object.enabled !== undefined && typeof object.enabled !== 'boolean') throw new Error('Invalid component enabled')
  const raw = object.config === undefined ? {} : plainObject(object.config, 'component config')
  const rules: Partial<Record<Component, Record<string, 'boolean' | readonly [number, number]>>> = {
    'agent-instructions': { maxBytes: [1024, 65536] },
    filesystem: { applyPatch: 'boolean' },
    'fs-search': { sampleOverCapGlobResults: 'boolean' },
    todo: { allowParallelInProgress: 'boolean' },
    web: { fetch: 'boolean', searchTimeoutMs: [1000, 60000] },
  }
  const allowed = rules[component] ?? {}
  exactKeys(raw, Object.keys(allowed), 'component config')
  const config: JsonObject = {}
  for (const [key, setting] of Object.entries(raw)) {
    const rule = allowed[key]
    if (rule === 'boolean') {
      if (typeof setting !== 'boolean') throw new Error(`Invalid component config: ${key}`)
      config[key] = setting
    } else {
      if (
        !rule ||
        typeof setting !== 'number' ||
        !Number.isSafeInteger(setting) ||
        setting < rule[0] ||
        setting > rule[1]
      )
        throw new Error(`Invalid component config: ${key}`)
      config[key] = setting
    }
  }
  return { id, component, config, enabled: object.enabled !== false }
}

/** The OPS consumer row; it binds dsh-ops to exactly this preset id inside the preset composition. */
export const OPS_INTEGRATION_PACKAGE = 'dsh-ops/integration'
/** Baseline string that makes a stored version recompile when the Host generation changes. */
export function toolsetBaseline(generation: HostGeneration): string {
  return generation === '0.4' ? TOOLSET_BASELINE_0_4 : TOOLSET_BASELINE
}
/**
 * Mount the rows the Host preset of this generation and toolset declares.
 *
 * The list is data: `hostRows()` returns the vendored Host composition, and the only edits this
 * function makes are the ones a preset needs — a user component override, the Windows member of
 * the terminal pair, and an executor a repository asked for on top of the standard toolset.
 */
export function compileTools(
  toolset: Toolset,
  components: readonly SafeComponent[],
  platform = process.platform,
  ops?: { presetId: string },
  generation: HostGeneration = '0.3',
): PluginEntry[] {
  const override = (component: Component) => components.find((entry) => entry.component === component)
  const leaf = (row: HostLeafRow): LeafEntry => {
    const component = row.component as Component | undefined
    const extra = component === undefined ? undefined : override(component)
    const config = { ...(row.config ?? {}), ...(extra?.config ?? {}) }
    return {
      id: row.id,
      // The Host declares the terminal as two rows that disable each other; one row that renames
      // itself on Windows mounts the same single tool the Host ends up with.
      name: platform === 'win32' && row.win32Name !== undefined ? row.win32Name : row.name,
      ...(Object.keys(config).length ? { config } : {}),
      ...(extra?.enabled === false || row.disabled === true ? { disabled: true } : {}),
    }
  }
  const rows: PluginEntry[] = hostRows(generation, toolset).map((row: HostRowSpec) =>
    'group' in row
      ? { id: row.id, name: 'cordis:group', group: true, isolate: row.isolate, config: row.children.map(leaf) }
      : leaf(row),
  )
  // The PTC toolset ships its executor as part of the Host rows; a standard preset may still
  // request it, and then it takes the same slot the Host gives it.
  const requested = toolset === 'standard' && components.some((entry) => entry.component === 'ptc-executor')
  if (requested) {
    const at = rows.findIndex((row) => row.id === 'preset-present')
    rows.splice(at < 0 ? rows.length : at, 0, {
      id: 'preset-ptc-executor',
      name: COMPONENT_PACKAGES['ptc-executor'],
      ...(override('ptc-executor')?.enabled === false ? { disabled: true } : {}),
    })
  }
  if (ops) {
    rows.push({
      id: 'preset-ops',
      name: OPS_INTEGRATION_PACKAGE,
      config: {
        preset: ops.presetId,
        profile: 'ptc',
        files: true,
        // OPS file tools take over the official counterparts only while they are visible.
        replaceOfficial: true,
      },
    })
  }
  return rows
}
/** Config of one leaf row; group rows never carry provider config. */
export function leafConfig(rows: readonly PluginEntry[], id: string): JsonObject | undefined {
  const row = rows.find((entry) => entry.id === id && !('group' in entry))
  return row && !('group' in row) ? row.config : undefined
}
/** Leaf rows a preset actually mounts, groups flattened: the unit capability expansion compares. */
export function flattenRows(
  rows: readonly PluginEntry[],
): { key: string; name: string; config: JsonObject; disabled: boolean }[] {
  return rows.flatMap((row) =>
    'group' in row
      ? row.config.map((child) => ({
          key: `${row.id}/${child.id}`,
          name: child.name,
          config: child.config ?? {},
          disabled: child.disabled === true,
        }))
      : [{ key: row.id, name: row.name, config: row.config ?? {}, disabled: row.disabled === true }],
  )
}
/** Conservative expansion detector: added enabled components and changed non-restrictive flags need user confirmation. */
export function capabilityExpanded(
  previous: { toolset: Toolset; plugins: SafeComponent[] },
  next: { toolset: Toolset; plugins: SafeComponent[] },
  generation: HostGeneration = '0.3',
): boolean {
  const before = flattenRows(compileTools(previous.toolset, previous.plugins, process.platform, undefined, generation))
  const after = flattenRows(compileTools(next.toolset, next.plugins, process.platform, undefined, generation))
  return after.some((entry) => {
    if (entry.disabled) return false
    const old = before.find((prior) => prior.name === entry.name && !prior.disabled)
    if (!old) return true
    return Object.entries(entry.config ?? {}).some(([key, value]) => {
      const prior: JsonValue | undefined = old.config?.[key]
      if (value === prior) return false
      if (typeof value === 'boolean') return value === true
      // Increased instruction/read/search budgets do not grant new executable capabilities.
      return false
    })
  })
}
