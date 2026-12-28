import { createHash } from 'node:crypto'
import type { HostGeneration } from './host-generation.js'
import { HOST_ROW_ALLOWLIST } from './host-preset-rows.js'
import {
  COMPONENT_PACKAGES,
  compileTools,
  exactKeys,
  identifier,
  OPS_INTEGRATION_PACKAGE,
  parseComponent,
  plainObject,
  componentPackageNames,
  type Component,
} from './toolsets.js'
import type { CompiledPresetDefinition, LeafEntry, SafeComponent, Toolset } from './toolsets.js'
import type { JsonObject } from './types.js'

export interface PresetSpec {
  id: string
  name: string
  description: string
  prompt: string
  toolset: Toolset
  skills: string[]
  plugins: SafeComponent[]
}
export interface ToolsetVariants {
  standard: boolean
  ptc: boolean
  /** PTC composition plus the `dsh-ops/integration` consumer; requires dsh-ops in the profile. */
  opsPtc: boolean
}
/** The declared toolset is exposed by default; the other combination is opt-in. */
export function defaultVariants(toolset: Toolset): ToolsetVariants {
  return { standard: toolset === 'standard', ptc: toolset === 'ptc', opsPtc: false }
}
export function parseVariants(value: unknown): ToolsetVariants {
  const object = plainObject(value, 'toolset variants')
  exactKeys(object, ['standard', 'ptc', 'opsPtc'], 'toolset variants')
  if (typeof object.standard !== 'boolean' || typeof object.ptc !== 'boolean')
    throw new Error('Invalid toolset variants')
  // Records written before the OPS variant existed stay valid.
  if (object.opsPtc !== undefined && typeof object.opsPtc !== 'boolean') throw new Error('Invalid toolset variants')
  const opsPtc = object.opsPtc === true
  if (!object.standard && !object.ptc && !opsPtc) throw new Error('At least one toolset variant must stay enabled')
  return { standard: object.standard, ptc: object.ptc, opsPtc }
}
export type VariantKey = 'standard' | 'ptc' | 'opsPtc'
export function enabledVariants(variants: ToolsetVariants): VariantKey[] {
  return (['standard', 'ptc', 'opsPtc'] as const).filter((key) => variants[key])
}
/** Runtime identity is bound to one combination so toggling never re-purposes an existing id. */
export function variantRuntimeId(runtimeId: string, key: VariantKey, declared: Toolset): string {
  if (key === 'opsPtc') return `${runtimeId}-ops-ptc`
  return key === declared ? runtimeId : `${runtimeId}-${key}`
}
export function variantName(name: string, key: VariantKey, declared: Toolset): string {
  if (key === 'opsPtc') return `${name}（OPS PTC）`
  return key === declared ? name : `${name}（${key === 'ptc' ? 'PTC' : '标准'}）`
}
export function variantSpec(spec: PresetSpec, key: VariantKey): PresetSpec {
  const toolset: Toolset = key === 'opsPtc' ? 'ptc' : key
  return { ...spec, toolset, name: variantName(spec.name, key, spec.toolset) }
}
export interface PresetProvenance {
  /** Repository identity; branch, cache and preset paths are not part of it. */
  repository: string
  /** Source snapshot that produced the current definition, kept for audit. */
  sourceKey?: string
  repositoryId: string
  commit: string
  hash: string
}
export interface PresetCatalogInput {
  sourceKey: string
  /** Repository the source points at; defaults to the repository inside `sourceKey`. */
  repository?: string
  commit: string
  manifest: unknown | null
  availableSkills: readonly string[]
  readPrompt: (path: string) => Promise<string>
  error?: string
  entryErrors?: Readonly<Record<string, string>>
}
export interface RepositoryCandidate {
  id: string
  repository: string
  sourceKey: string
  commit: string
  valid: boolean
  spec?: PresetSpec
  hash?: string
  error?: string
}
export interface PresetCatalog {
  repository: string
  sourceKey: string
  commit: string
  candidates: RepositoryCandidate[]
  error?: string
}
export function text(value: unknown, label: string, maximum: number, empty = true): string {
  if (
    typeof value !== 'string' ||
    (!empty && !value.trim()) ||
    Buffer.byteLength(value, 'utf8') > maximum ||
    value.includes('\0') ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)
  )
    throw new Error(`Invalid ${label}`)
  return value
}
export function skillNames(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 256) throw new Error('Invalid skills')
  const names = value.map((name) => identifier(name, 'skill name'))
  if (new Set(names).size !== names.length) throw new Error('Duplicate skill name')
  return names
}
export function promptPath(value: unknown): string {
  const path = text(value, 'promptFile', 512, false)
  if (
    path.startsWith('/') ||
    path.includes('\\') ||
    /[:?#%]/.test(path) ||
    path.split('/').some((part) => !part || part === '.' || part === '..') ||
    !/^[a-zA-Z0-9_./-]+$/.test(path)
  )
    throw new Error('Unsafe promptFile path')
  return path
}
export function validateSkills(names: readonly string[], available: readonly string[]): void {
  const missing = names.filter((name) => !available.includes(name))
  if (missing.length) throw new Error(`Missing repository skills: ${missing.join(', ')}`)
}
export function parsePresetSpec(value: unknown): PresetSpec {
  const object = plainObject(value, 'preset definition')
  exactKeys(object, ['id', 'name', 'description', 'prompt', 'toolset', 'skills', 'plugins'], 'preset')
  const id = identifier(object.id, 'preset id')
  const name = text(object.name, 'preset name', 256, false)
  const description = text(object.description ?? '', 'preset description', 4096)
  const prompt = text(object.prompt ?? '', 'preset prompt', 131072)
  if (object.toolset !== 'standard' && object.toolset !== 'ptc') throw new Error('Unsupported toolset')
  const skills = skillNames(object.skills)
  if (object.plugins !== undefined && (!Array.isArray(object.plugins) || object.plugins.length > 32))
    throw new Error('Invalid plugins')
  const plugins = ((object.plugins as unknown[] | undefined) ?? []).map(parseComponent)
  if (
    new Set(plugins.map((plugin) => plugin.id)).size !== plugins.length ||
    new Set(plugins.map((plugin) => plugin.component)).size !== plugins.length
  )
    throw new Error('Duplicate component')
  return { id, name, description, prompt, toolset: object.toolset, skills, plugins }
}
export function definitionHash(spec: PresetSpec): string {
  return createHash('sha256')
    .update(JSON.stringify(parsePresetSpec(spec)))
    .digest('hex')
}
/** Same repository keeps one preset identity across branches, caches and preset paths. */
export function repositoryIdentity(repository: string): string {
  return createHash('sha256').update(repository).digest('hex').slice(0, 20)
}
export function repositoryRuntimeId(repository: string, id: string): string {
  return `preset-repo-${repositoryIdentity(repository)}-${identifier(id, 'preset id')}`
}
export function compilePreset(
  spec: PresetSpec,
  runtimeId: string,
  providerName = '@vuact/dsh-preset-manager/provider',
  repositorySourceKey?: string,
  ops = false,
  generation: HostGeneration = '0.3',
): CompiledPresetDefinition {
  const valid = parsePresetSpec(spec)
  return {
    id: runtimeId,
    name: valid.name,
    description: valid.description,
    plugins: [
      { id: 'preset-persona', name: '@deepseek-ai/dsh-persona', config: { prefix: valid.prompt } },
      ...compileTools(
        valid.toolset,
        valid.plugins,
        process.platform,
        ops ? { presetId: runtimeId } : undefined,
        generation,
      ),
      {
        id: 'preset-repository-skills',
        name: providerName,
        config: {
          selectedSkills: valid.skills,
          ...(repositorySourceKey === undefined
            ? {}
            : { repositorySourceKey: text(repositorySourceKey, 'repository source key', 4096, false) }),
        },
      },
    ],
  }
}
/** Validate stored child rows as data; a saved version never re-opens arbitrary module loading. */
export function parseCompiledDefinition(value: unknown): CompiledPresetDefinition {
  const object = plainObject(value, 'compiled definition')
  exactKeys(object, ['id', 'name', 'description', 'plugins'], 'compiled definition')
  const id = text(object.id, 'compiled id', 160, false)
  const name = text(object.name, 'compiled name', 256, false)
  const description = text(object.description, 'compiled description', 4096)
  if (!Array.isArray(object.plugins) || object.plugins.length > 32) throw new Error('Invalid compiled plugin rows')
  const plugins = object.plugins.map((value) => {
    const row = plainObject(value, 'compiled row')
    // A group row carries its children instead of a config object; both shapes are data, never code.
    if (row.group === true) {
      exactKeys(row, ['id', 'name', 'group', 'isolate', 'config'], 'compiled group row')
      if (row.name !== 'cordis:group') throw new Error('Unsupported compiled group')
      const isolate = plainObject(row.isolate ?? {}, 'compiled group isolate')
      exactKeys(isolate, ['planMode', 'compaction', 'toolResultPruner', 'workflowEngine'], 'compiled group isolate')
      for (const flag of Object.values(isolate)) if (flag !== true) throw new Error('Invalid compiled group isolate')
      if (!Array.isArray(row.config) || row.config.length === 0 || row.config.length > 16)
        throw new Error('Invalid compiled group children')
      const children: LeafEntry[] = row.config.map((raw): LeafEntry => {
        const entry = plainObject(raw, 'compiled group child')
        exactKeys(entry, ['id', 'name', 'config', 'disabled'], 'compiled group child')
        const childId = identifier(entry.id, 'compiled group child id')
        const childConfig = plainObject(entry.config ?? {}, 'compiled group child config') as JsonObject
        if (entry.disabled !== undefined && typeof entry.disabled !== 'boolean')
          throw new Error('Invalid compiled disabled flag')
        const child: LeafEntry = { id: childId, name: text(entry.name, 'compiled group child name', 256, false) }
        if (Object.keys(childConfig).length) child.config = childConfig
        if (entry.disabled !== undefined) child.disabled = entry.disabled
        return child
      })
      return {
        id: identifier(row.id, 'compiled row id'),
        name: 'cordis:group' as const,
        group: true as const,
        isolate: isolate as Record<string, true>,
        config: children,
      }
    }
    exactKeys(row, ['id', 'name', 'config', 'disabled'], 'compiled row')
    const rowId = identifier(row.id, 'compiled row id')
    const config = plainObject(row.config ?? {}, 'compiled config')
    if (row.disabled !== undefined && typeof row.disabled !== 'boolean')
      throw new Error('Invalid compiled disabled flag')
    if (row.name === '@deepseek-ai/dsh-persona' && rowId === 'preset-persona') {
      exactKeys(config, ['prefix'], 'compiled persona')
      return { id: rowId, name: row.name, config: { prefix: text(config.prefix, 'compiled prompt', 131072) } }
    }
    if (row.name === '@vuact/dsh-preset-manager/provider' && rowId === 'preset-repository-skills') {
      exactKeys(config, ['selectedSkills', 'repositorySourceKey'], 'compiled provider')
      return {
        id: rowId,
        name: row.name,
        config: {
          selectedSkills: skillNames(config.selectedSkills),
          ...(config.repositorySourceKey === undefined
            ? {}
            : { repositorySourceKey: text(config.repositorySourceKey, 'compiled repository source key', 4096, false) }),
        },
      }
    }
    // The OPS consumer row is plugin-owned: it carries one exact preset id and no repo-controlled config.
    if (row.name === OPS_INTEGRATION_PACKAGE) {
      if (rowId !== 'preset-ops') throw new Error('Unsupported compiled module')
      const opsConfig = plainObject(config, 'compiled ops consumer')
      exactKeys(opsConfig, ['preset', 'profile', 'files', 'replaceOfficial'], 'compiled ops consumer')
      if (opsConfig.preset !== id || opsConfig.profile !== 'ptc' || opsConfig.files !== true)
        throw new Error('Invalid compiled ops consumer')
      return {
        id: rowId,
        name: OPS_INTEGRATION_PACKAGE,
        config: { preset: id, profile: 'ptc', files: true, replaceOfficial: opsConfig.replaceOfficial === true },
      }
    }
    // Rows the Host preset owns without exposing as a component — `progress-updates`, and the
    // subagent rows 0.4 lifted to the top level. They are data from the vendored snapshot, so the
    // allowlist fixes both the package a row may mount and the config keys it may carry.
    const host = HOST_ROW_ALLOWLIST[rowId]
    if (host?.packages.includes(String(row.name))) {
      exactKeys(config, host.keys, 'compiled host row')
      for (const [key, value] of Object.entries(config))
        if (typeof value !== 'string' && typeof value !== 'boolean' && typeof value !== 'number')
          throw new Error(`Unsupported compiled host row field: ${key}`)
      if (row.disabled !== undefined) throw new Error('Invalid compiled disabled flag')
      return {
        id: rowId,
        name: String(row.name),
        ...(Object.keys(config).length ? { config: config as JsonObject } : {}),
      }
    }
    // A compiled row may name the component by its current package or by a pre-`0.3.0` alias,
    // so presets imported against the older Host stay readable.
    const component = (Object.keys(COMPONENT_PACKAGES) as Component[]).find(
      (key) =>
        componentPackageNames(key).includes(String(row.name)) ||
        (key === 'terminal' && row.name === '@deepseek-ai/dsh-tool-pwsh'),
    )
    if (!component || rowId !== `preset-${component}`) throw new Error('Unsupported compiled module')
    const validated = parseComponent({ id: rowId, component, config, enabled: row.disabled !== true })
    return {
      id: rowId,
      name: String(row.name),
      config: validated.config,
      ...(row.disabled === undefined ? {} : { disabled: row.disabled }),
    }
  })
  if (
    new Set(plugins.map((row) => row.id)).size !== plugins.length ||
    plugins.filter((row) => row.id === 'preset-persona').length !== 1 ||
    plugins.filter((row) => row.id === 'preset-repository-skills').length !== 1
  )
    throw new Error('Invalid compiled row identity')
  return { id, name, description, plugins }
}
export function compiledDefinitionHash(definition: CompiledPresetDefinition): string {
  return createHash('sha256')
    .update(JSON.stringify(parseCompiledDefinition(definition)))
    .digest('hex')
}
/** Recover the repository from a source key; older keys are plain repository markers. */
export function repositoryOfSourceKey(sourceKey: string): string {
  try {
    const value: unknown = JSON.parse(sourceKey)
    if (value && typeof value === 'object' && 'repository' in value && typeof value.repository === 'string')
      return value.repository
  } catch {
    // Not a structured source key: the key itself names the repository.
  }
  return sourceKey
}
export async function parseCatalog(input: PresetCatalogInput): Promise<PresetCatalog> {
  const repository = input.repository ?? repositoryOfSourceKey(input.sourceKey)
  const catalog: PresetCatalog = { repository, sourceKey: input.sourceKey, commit: input.commit, candidates: [] }
  if (input.error) return { ...catalog, error: input.error }
  if (input.manifest === null) return catalog
  let entries: unknown[]
  try {
    const manifest = plainObject(input.manifest, 'preset catalog')
    exactKeys(manifest, ['schemaVersion', 'presets'], 'catalog')
    if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.presets) || manifest.presets.length > 128)
      throw new Error('Invalid preset catalog schema')
    entries = manifest.presets
  } catch (error) {
    return { ...catalog, error: error instanceof Error ? error.message : 'Invalid preset catalog' }
  }
  const duplicates = new Set<string>()
  const seen = new Set<string>()
  for (const entry of entries) {
    if (entry && typeof entry === 'object' && 'id' in entry && typeof entry.id === 'string') {
      if (seen.has(entry.id)) duplicates.add(entry.id)
      seen.add(entry.id)
    }
  }
  for (const [index, entry] of entries.entries()) {
    let id = `invalid-${index}`
    while (seen.has(id)) id += '-invalid'
    try {
      const raw = plainObject(entry, 'repository preset')
      id = identifier(raw.id, 'preset id')
      if (duplicates.has(id)) throw new Error('Duplicate preset id')
      if (input.entryErrors?.[String(index)]) throw new Error(input.entryErrors[String(index)])
      exactKeys(
        raw,
        ['id', 'name', 'description', 'promptFile', 'prompt', 'toolset', 'skills', 'plugins'],
        'repository preset',
      )
      if ((raw.promptFile !== undefined) === (raw.prompt !== undefined))
        throw new Error('Specify exactly one of prompt or promptFile')
      const prompt = raw.promptFile === undefined ? raw.prompt : await input.readPrompt(promptPath(raw.promptFile))
      const { promptFile: _file, ...rest } = raw
      const spec = parsePresetSpec({ ...rest, prompt })
      validateSkills(spec.skills, input.availableSkills)
      catalog.candidates.push({
        id,
        repository,
        sourceKey: input.sourceKey,
        commit: input.commit,
        valid: true,
        spec,
        hash: definitionHash(spec),
      })
    } catch (error) {
      catalog.candidates.push({
        id,
        repository,
        sourceKey: input.sourceKey,
        commit: input.commit,
        valid: false,
        error: error instanceof Error ? error.message : 'Invalid preset definition',
      })
    }
  }
  return catalog
}
