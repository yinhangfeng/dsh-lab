/**
 * Turn the Host's own preset declarations into the rows this plugin compiles against.
 *
 * `host-presets/<generation>/{standard,ptc}.patch.yml` are verbatim copies of the
 * `@deepseek-ai/dsh-web-app` preset files shipped by the Host. The Host mounts those rows for its
 * own 标准模式 / PTC 模式; a repository preset only swaps the prompt and the skill source, so its
 * rows must be the same list. Keeping copies and generating from them means a Host release that
 * changes the composition shows up as a diff here instead of as a hand-maintained table drifting.
 *
 * Anything this script cannot map fails the generation on purpose: an unknown package, an unknown
 * `!!js` expression, or a changed platform pair is a decision someone has to make, not a value to
 * guess.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'

const ROOT = join(import.meta.dirname, '..', 'host-presets')

export const GENERATIONS = ['0.3', '0.4']
export const TOOLSETS = ['standard', 'ptc']

/** Package each toggleable component stands for; must stay equal to COMPONENT_PACKAGES. */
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
  cordis: '@deepseek-ai/dsh-tool-cordis',
  present: '@deepseek-ai/dsh-tool-present',
  office: '@deepseek-ai/dsh-tool-document',
  'plugin-tools': '@deepseek-ai/dsh-plugin-manager/tools',
  'plugin-market-tools': '@deepseek-ai/dsh-plugin-market/tools',
  'ptc-executor': '@deepseek-ai/dsh-tool-registry-ptc',
}

const COMPONENT_OF = new Map(Object.entries(COMPONENT_PACKAGES).map(([component, name]) => [name, component]))

/** Packages the Host preset owns without exposing them as components; they only appear in groups. */
const GROUP_CHILD_PACKAGES = new Set([
  '@deepseek-ai/dsh-plan-mode',
  '@deepseek-ai/dsh-compaction-basic',
  '@deepseek-ai/dsh-command-compact',
  '@deepseek-ai/dsh-compaction-tool-result-pruner',
  '@deepseek-ai/dsh-tool-subagent-control',
  '@deepseek-ai/dsh-tool-subagent',
  '@deepseek-ai/dsh-workflow-ptc',
  '@deepseek-ai/dsh-tool-workflow',
])

/** Rows every preset carries but no repository author can reach. */
const FIXED_PACKAGES = new Set(['@deepseek-ai/dsh-progress-updates'])

/** `!!js` value kept as its source text so the generator can decide instead of evaluating. */
const expressionTag = {
  tag: 'tag:yaml.org,2002:js',
  resolve: (value) => ({ expression: String(value).trim() }),
}

/** Expression the Host disables a row with, and the platform the row therefore stays on. */
const PLATFORM_EXPRESSION = {
  "process.platform === 'win32'": 'posix',
  "process.platform !== 'win32'": 'win32',
}

function loadPreset(file) {
  const text = readFileSync(join(ROOT, file), 'utf8')
  const document = parse(text, { customTags: [expressionTag] })
  if (!Array.isArray(document) || document.length !== 1 || !Array.isArray(document[0]?.insert))
    throw new Error(`${file}: expected a single insert list`)
  const declaration = document[0].insert.find((row) => row?.name === '@deepseek-ai/dsh-agent-preset')
  if (!declaration || !Array.isArray(declaration.config?.plugins))
    throw new Error(`${file}: expected one @deepseek-ai/dsh-agent-preset declaration`)
  return declaration.config.plugins
}

/** `disabled` the Host writes as data or as one of the known expressions. */
function disabledOf(row, file) {
  if (row.disabled === undefined) return {}
  if (row.disabled === true) return { disabled: true }
  const expression = row.disabled?.expression
  if (expression === undefined) throw new Error(`${file}: ${row.id} has an unreadable disabled flag`)
  // The Host mounts every preset inside a profile, so this evaluates false there. The plugin is
  // itself a profile plugin, so the row stays enabled and the expression needs no equivalent.
  if (expression === "!ctx.get('profileContext')") return {}
  const platform = PLATFORM_EXPRESSION[expression]
  if (platform === undefined) throw new Error(`${file}: ${row.id} disabled by an unknown expression: ${expression}`)
  return { platform }
}

/**
 * Config keys the Host fills with `!!js` expressions that resolve inside the Host's own preset
 * package. A repository preset mounts the repository's skills instead, so those keys are dropped
 * rather than mirrored; every other computed value is a decision this script refuses to guess.
 */
const PLUGIN_OWNED_CONFIG_KEYS = new Set(['roots', 'customSkillDirs'])

function computed(value) {
  if (Array.isArray(value)) return value.some(computed)
  return value !== null && typeof value === 'object' && 'expression' in value
}

/** Config of a row, minus the parts the plugin owns. */
function configOf(row, file) {
  if (row.config === undefined) return {}
  const config = structuredClone(row.config)
  for (const [key, value] of Object.entries(config)) {
    if (!computed(value)) continue
    if (PLUGIN_OWNED_CONFIG_KEYS.has(key)) {
      delete config[key]
      continue
    }
    throw new Error(`${file}: ${row.id}.${key} is computed by the Host`)
  }
  return Object.keys(config).length === 0 ? {} : { config }
}

function convertChild(row, file) {
  if (!GROUP_CHILD_PACKAGES.has(row.name))
    throw new Error(`${file}: group child ${row.id} names an unknown package ${row.name}`)
  const disabled = disabledOf(row, file)
  if (disabled.platform) throw new Error(`${file}: group child ${row.id} is platform dependent`)
  return {
    id: `preset-${row.id}`,
    name: row.name,
    ...configOf(row, file),
    ...(disabled.disabled ? { disabled: true } : {}),
  }
}

function convertGroup(row, file) {
  if (!Array.isArray(row.config) || row.config.length === 0) throw new Error(`${file}: group ${row.id} has no children`)
  return {
    id: `preset-${row.id}`,
    name: 'cordis:group',
    group: true,
    isolate: { ...row.isolate },
    children: row.config.map((child) => convertChild(child, file)),
  }
}

function convertLeaf(row, file) {
  const component = COMPONENT_OF.get(row.name)
  const disabled = disabledOf(row, file)
  if (disabled.platform) throw new Error(`${file}: ${row.id} is platform dependent outside a pair`)
  // A Host row without a component is still legal at the top level: 0.4 lifted the subagent rows
  // out of their group, so they now sit beside progress-updates.
  if (component === undefined && !FIXED_PACKAGES.has(row.name) && !GROUP_CHILD_PACKAGES.has(row.name))
    throw new Error(`${file}: row ${row.id} names an unknown package ${row.name}`)
  return {
    id: component === undefined ? `preset-${row.id}` : `preset-${component}`,
    name: row.name,
    ...(component === undefined ? {} : { component }),
    ...configOf(row, file),
    ...(disabled.disabled ? { disabled: true } : {}),
  }
}

/** The Host declares the POSIX and Windows terminal as two rows; one row swaps by platform. */
function convertTerminal(rows, index, file) {
  const next = rows[index + 1]
  const posix = disabledOf(rows[index], file).platform === 'posix'
  const windows = next !== undefined && next.name === '@deepseek-ai/dsh-tool-pwsh'
  if (!posix || !windows || disabledOf(next, file).platform !== 'win32')
    throw new Error(`${file}: the terminal pair is no longer a complementary platform pair`)
  return {
    row: {
      id: 'preset-terminal',
      name: '@deepseek-ai/dsh-tool-bash',
      component: 'terminal',
      win32Name: '@deepseek-ai/dsh-tool-pwsh',
    },
    consumed: 1,
  }
}

function convertPreset(rows, file) {
  const out = []
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    // compilePreset supplies the persona row from the preset prompt, so the Host's copy is dropped.
    if (row.name === '@deepseek-ai/dsh-persona') continue
    if (row.name === '@deepseek-ai/dsh-tool-bash') {
      const terminal = convertTerminal(rows, index, file)
      out.push(terminal.row)
      index += terminal.consumed
      continue
    }
    out.push(row.name === 'cordis:group' ? convertGroup(row, file) : convertLeaf(row, file))
  }
  return out
}

/**
 * Rows a stored definition may carry without naming a component, keyed by id.
 *
 * Readback needs this because a Host-owned row (`progress-updates`, the subagent rows 0.4 lifted to
 * the top level) is data the plugin never lets a repository author supply.
 */
export function allowlistOf(data) {
  const allowlist = {}
  for (const generation of Object.keys(data))
    for (const toolset of Object.keys(data[generation]))
      for (const row of data[generation][toolset]) {
        if (row.group === true || row.component !== undefined) continue
        allowlist[row.id] = { packages: [row.name], keys: Object.keys(row.config ?? {}) }
      }
  return allowlist
}

/** Every generation's rows for both toolsets, in the Host's own order. */
export function buildRows() {
  const data = {}
  for (const generation of GENERATIONS) {
    data[generation] = {}
    for (const toolset of TOOLSETS) {
      const file = `${generation}/${toolset}.patch.yml`
      data[generation][toolset] = convertPreset(loadPreset(file), file)
    }
  }
  return data
}

/** The generated module's source; formatting is left to the repository formatter. */
export function render(data = buildRows()) {
  const allowlist = allowlistOf(data)
  return `// Generated by scripts/generate-host-rows.mjs from host-presets/<generation>/*.patch.yml.
// Do not edit: change the snapshot, then run \`pnpm gen:host-rows\`.
import type { JsonObject } from './types.js'

/** A row the Host preset declares, minus the parts this plugin owns (persona, skills, OPS). */
export interface HostLeafRow {
  id: string
  name: string
  /** Component key the settings page may toggle, when the row is user selectable. */
  component?: string
  config?: JsonObject
  disabled?: true
  /** Package this row mounts instead on Windows, for the pair the Host declares as two rows. */
  win32Name?: string
}

export interface HostGroupRow {
  id: string
  name: 'cordis:group'
  group: true
  isolate: Record<string, true>
  children: readonly HostLeafRow[]
}

export type HostRowSpec = HostLeafRow | HostGroupRow

/** Host composition each generation mounts for its own standard and PTC presets. */
export const HOST_PRESET_ROWS: Record<'0.3' | '0.4', Record<'standard' | 'ptc', readonly HostRowSpec[]>> = ${JSON.stringify(
    data,
    null,
    2,
  )}

/** Host-owned rows a stored definition may carry, with the config keys each one allows. */
export const HOST_ROW_ALLOWLIST: Readonly<
  Record<string, { readonly packages: readonly string[]; readonly keys: readonly string[] }>
> = ${JSON.stringify(allowlist, null, 2)}
`
}
