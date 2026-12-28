import { randomUUID } from 'node:crypto'
import { mkdir, open, realpath, rename, rmdir, unlink } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import {
  compilePreset,
  compiledDefinitionHash,
  defaultVariants,
  definitionHash,
  parseCompiledDefinition,
  parsePresetSpec,
  parseVariants,
  repositoryOfSourceKey,
  repositoryRuntimeId,
  skillNames,
  text,
} from './preset-definition.js'
import type { PresetProvenance, PresetSpec, ToolsetVariants } from './preset-definition.js'
import type { HostGeneration } from './host-generation.js'
import {
  COMPONENT_PACKAGES,
  componentPackageNames,
  exactKeys,
  leafConfig,
  plainObject,
  toolsetBaseline,
} from './toolsets.js'
import type { CompiledPresetDefinition, Component, LeafEntry } from './toolsets.js'

export interface LocalPreset {
  id: string
  enabled: boolean
  variants: ToolsetVariants
  spec: PresetSpec
  provenance?: PresetProvenance
}
export interface RepositoryImport {
  runtimeId: string
  /** Repository identity; branch, cache and preset paths do not split an import. */
  repository: string
  /** Source snapshot that produced the last published definition, kept for audit. */
  sourceKey?: string
  repositoryId: string
  variants: ToolsetVariants
  /** Skills the user bound on top of the repository definition; the definition still follows it. */
  extraSkills?: string[]
}
/** Durable recovery input, not a claim that DSH cold resume can select an old revision. */
export interface PublishedVersion {
  runtimeId: string
  hash: string
  spec: PresetSpec
  publishedAt: string
  compilerBaseline: string
  provenance?: PresetProvenance
  /** Exact published child rows; absent only for legacy records requiring current-compiler fallback. */
  compiledDefinition?: CompiledPresetDefinition
  compiledHash?: string
}
export interface PresetState {
  schemaVersion: 2
  revision: number
  selectedRepositoryIds: string[]
  imports: RepositoryImport[]
  lastGood: Record<string, PublishedVersion>
  localPresets: LocalPreset[]
  versions: PublishedVersion[]
}
export interface PresetStore {
  read(): Promise<PresetState>
  transact(expectedRevision: number, change: (state: PresetState) => void | Promise<void>): Promise<PresetState>
}
export class PresetConflictError extends Error {
  readonly code = 'PRESET_CAS_CONFLICT'
  constructor(readonly currentRevision: number) {
    super(`Preset data changed; refresh before saving (revision ${currentRevision})`)
  }
}
export function emptyPresetState(): PresetState {
  return {
    schemaVersion: 2,
    revision: 0,
    selectedRepositoryIds: [],
    imports: [],
    lastGood: {},
    localPresets: [],
    versions: [],
  }
}
function provenance(value: unknown): PresetProvenance {
  const object = plainObject(value, 'provenance')
  exactKeys(object, ['repository', 'sourceKey', 'repositoryId', 'commit', 'hash'], 'provenance')
  const sourceKey = object.sourceKey === undefined ? undefined : text(object.sourceKey, 'source key', 4096, false)
  const repository =
    object.repository === undefined
      ? sourceKey === undefined
        ? undefined
        : repositoryOfSourceKey(sourceKey)
      : text(object.repository, 'repository', 4096, false)
  if (repository === undefined) throw new Error('Repository provenance is missing its repository')
  return {
    repository,
    ...(sourceKey === undefined ? {} : { sourceKey }),
    repositoryId: text(object.repositoryId, 'repository id', 96, false),
    commit: text(object.commit, 'commit', 256, false),
    hash: text(object.hash, 'hash', 64, false),
  }
}
function version(value: unknown): PublishedVersion {
  const object = plainObject(value, 'version')
  exactKeys(
    object,
    [
      'runtimeId',
      'hash',
      'spec',
      'publishedAt',
      'compilerBaseline',
      'provenance',
      'compiledDefinition',
      'compiledHash',
    ],
    'version',
  )
  const spec = parsePresetSpec(object.spec)
  const ownedId = runtimeId(object.runtimeId)
  const source = object.provenance === undefined ? undefined : provenance(object.provenance)
  if (ownedId.startsWith('preset-repo-') && !source) throw new Error('Repository version is missing source provenance')
  if (ownedId.startsWith('preset-repo-') && source) {
    const base = repositoryRuntimeId(source.repository, source.repositoryId)
    // A toolset variant keeps the base identity plus its combination suffix.
    // `-ops-ptc` is the retired OPS PTC combination: no new version carries it, but a record
    // published while it existed keeps its provenance valid.
    if (ownedId !== base && !['-standard', '-ptc', '-ops-ptc'].some((suffix) => ownedId === `${base}${suffix}`))
      throw new Error('Repository provenance identity mismatch')
  }
  const hash = text(object.hash, 'hash', 64, false)
  if (hash !== definitionHash(spec)) throw new Error('Preset version hash mismatch')
  let compiledDefinition: CompiledPresetDefinition | undefined
  let compiledHash: string | undefined
  if ((object.compiledDefinition === undefined) !== (object.compiledHash === undefined))
    throw new Error('Incomplete compiled version')
  if (object.compiledDefinition !== undefined) {
    compiledDefinition = parseCompiledDefinition(object.compiledDefinition)
    compiledHash = text(object.compiledHash, 'compiled hash', 64, false)
    if (compiledHash !== compiledDefinitionHash(compiledDefinition) || compiledDefinition.id !== object.runtimeId)
      throw new Error('Compiled version hash/identity mismatch')
    const binding = leafConfig(compiledDefinition.plugins, 'preset-repository-skills')?.repositorySourceKey
    if (binding !== undefined && (!ownedId.startsWith('preset-repo-') || binding !== source?.repository))
      throw new Error('Compiled repository source binding mismatch')
    if (
      compiledDefinition.name !== spec.name ||
      compiledDefinition.description !== spec.description ||
      leafConfig(compiledDefinition.plugins, 'preset-persona')?.prefix !== spec.prompt ||
      JSON.stringify(leafConfig(compiledDefinition.plugins, 'preset-repository-skills')?.selectedSkills) !==
        JSON.stringify(spec.skills)
    )
      throw new Error('Compiled version content mismatch')
  }
  return {
    runtimeId: runtimeId(object.runtimeId),
    hash,
    spec,
    publishedAt: text(object.publishedAt, 'publishedAt', 64, false),
    compilerBaseline: text(object.compilerBaseline, 'compilerBaseline', 64, false),
    ...(compiledDefinition && compiledHash ? { compiledDefinition, compiledHash } : {}),
    ...(source ? { provenance: source } : {}),
  }
}
function runtimeId(value: unknown): string {
  const id = text(value, 'runtime id', 160, false)
  if (
    !/^preset-(?:repo-[a-f0-9]{20}|local-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(?:-[a-z0-9][a-z0-9-]{0,95})?$/.test(
      id,
    )
  )
    throw new Error('Invalid owned runtime id')
  return id
}
function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value) || value.length > 10000) throw new Error(`Invalid ${label}`)
  return value
}
/**
 * Re-key identities that were derived from the source snapshot (branch, cache, preset path) to the
 * repository identity, so the same repository keeps one preset across branch or cache changes.
 */
function migrateRepositoryIdentities(object: Record<string, unknown>): Record<string, unknown> {
  const state = { ...object }
  const remap = new Map<string, string>()
  const rebase = (value: unknown, sourceKey: unknown, repository: unknown, repositoryId: unknown) => {
    // Local copies keep their own identity; only repository-derived ids are re-keyed.
    if (typeof value !== 'string' || !value.startsWith('preset-repo-') || typeof repositoryId !== 'string') return value
    // Records that already name their repository are canonical: a mismatched id fails closed
    // instead of being silently re-keyed. Only legacy source-key-only records are migrated.
    if (typeof repository === 'string') return value
    const repo = typeof sourceKey === 'string' ? repositoryOfSourceKey(sourceKey) : undefined
    if (repo === undefined) return value
    const oldBase = typeof sourceKey === 'string' ? repositoryRuntimeId(sourceKey, repositoryId) : value
    const suffix = value.startsWith(oldBase) ? value.slice(oldBase.length) : ''
    const next = `${repositoryRuntimeId(repo, repositoryId)}${suffix}`
    if (next !== value) remap.set(value, next)
    return next
  }
  const rewriteRows = (definition: unknown, repository: unknown) => {
    if (!definition || typeof definition !== 'object') return definition
    const compiled = { ...(definition as Record<string, unknown>) }
    if (typeof compiled.id === 'string') compiled.id = remap.get(compiled.id) ?? compiled.id
    if (Array.isArray(compiled.plugins))
      compiled.plugins = compiled.plugins.map((row) => {
        if (!row || typeof row !== 'object') return row
        const entry = { ...(row as Record<string, unknown>) }
        // Group rows carry their children as an array; only leaf rows hold provider config.
        if (typeof entry.config !== 'object' || entry.config === null || Array.isArray(entry.config)) return entry
        const config = { ...(entry.config as Record<string, unknown>) }
        if (typeof config.repositorySourceKey === 'string' && typeof repository === 'string')
          config.repositorySourceKey = repository
        entry.config = config
        return entry
      })
    return compiled
  }
  if (Array.isArray(state.versions))
    state.versions = state.versions.map((item) => {
      if (!item || typeof item !== 'object') return item
      const entry = { ...(item as Record<string, unknown>) }
      const source =
        entry.provenance && typeof entry.provenance === 'object'
          ? (entry.provenance as Record<string, unknown>)
          : undefined
      const next = rebase(entry.runtimeId, source?.sourceKey, source?.repository, source?.repositoryId)
      if (typeof next === 'string') entry.runtimeId = next
      if (source && typeof source.repository !== 'string' && typeof source.sourceKey === 'string') {
        const repository = repositoryOfSourceKey(source.sourceKey)
        entry.provenance = { ...source, repository }
        if (entry.compiledDefinition !== undefined) {
          entry.compiledDefinition = rewriteRows(entry.compiledDefinition, repository)
          entry.compiledHash = compiledDefinitionHash(entry.compiledDefinition as CompiledPresetDefinition)
        }
      }
      return entry
    })
  if (Array.isArray(state.imports))
    state.imports = state.imports.map((item) => {
      if (!item || typeof item !== 'object') return item
      const entry = { ...(item as Record<string, unknown>) }
      const next = rebase(entry.runtimeId, entry.sourceKey, entry.repository, entry.repositoryId)
      if (typeof next === 'string') entry.runtimeId = next
      if (typeof entry.repository !== 'string' && typeof entry.sourceKey === 'string')
        entry.repository = repositoryOfSourceKey(entry.sourceKey)
      return entry
    })
  if (Array.isArray(state.selectedRepositoryIds))
    state.selectedRepositoryIds = [
      ...new Set(state.selectedRepositoryIds.map((id) => (typeof id === 'string' ? (remap.get(id) ?? id) : id))),
    ]
  if (state.lastGood && typeof state.lastGood === 'object') {
    const entries = Object.entries(state.lastGood as Record<string, unknown>).map(([key, value]) => {
      const nextKey = remap.get(key) ?? key
      let nextValue = value
      if (value && typeof value === 'object') {
        const entry = { ...(value as Record<string, unknown>) }
        if (typeof entry.runtimeId === 'string') entry.runtimeId = remap.get(entry.runtimeId) ?? entry.runtimeId
        if (entry.provenance && typeof entry.provenance === 'object') {
          const source = entry.provenance as Record<string, unknown>
          if (typeof source.repository !== 'string' && typeof source.sourceKey === 'string') {
            const repository = repositoryOfSourceKey(source.sourceKey)
            entry.provenance = { ...source, repository }
            if (entry.compiledDefinition !== undefined) {
              entry.compiledDefinition = rewriteRows(entry.compiledDefinition, repository)
              entry.compiledHash = compiledDefinitionHash(entry.compiledDefinition as CompiledPresetDefinition)
            }
          }
        }
        nextValue = entry
      }
      return [nextKey, nextValue] as const
    })
    state.lastGood = Object.fromEntries(entries)
  }
  return state
}
export function validatePresetState(value: unknown): PresetState {
  const parsed = plainObject(value, 'preset state')
  // Schema 1 与 2 早于当前身份方案，需要重新派生运行时身份。
  const object = parsed.schemaVersion === 1 || parsed.schemaVersion === 2 ? migrateRepositoryIdentities(parsed) : parsed
  exactKeys(
    object,
    ['schemaVersion', 'revision', 'selectedRepositoryIds', 'imports', 'lastGood', 'localPresets', 'versions'],
    'state',
  )
  if (
    (object.schemaVersion !== 1 && object.schemaVersion !== 2 && object.schemaVersion !== 3) ||
    typeof object.revision !== 'number' ||
    !Number.isSafeInteger(object.revision) ||
    object.revision < 0
  )
    throw new Error('Invalid preset state revision/schema')
  const selectedRepositoryIds = array(object.selectedRepositoryIds, 'selection').map(runtimeId)
  const legacy = object.schemaVersion === 1
  const imports = array(object.imports, 'imports').map((value) => {
    const item = plainObject(value, 'import')
    exactKeys(item, ['runtimeId', 'repository', 'sourceKey', 'repositoryId', 'variants', 'extraSkills'], 'import')
    if (item.variants === undefined && !legacy) throw new Error('Import record is missing toolset variants')
    const importSourceKey = item.sourceKey === undefined ? undefined : text(item.sourceKey, 'source key', 4096, false)
    const importRepository =
      item.repository === undefined
        ? importSourceKey === undefined
          ? undefined
          : repositoryOfSourceKey(importSourceKey)
        : text(item.repository, 'repository', 4096, false)
    if (importRepository === undefined) throw new Error('Import record is missing its repository')
    return {
      runtimeId: runtimeId(item.runtimeId),
      repository: importRepository,
      ...(importSourceKey === undefined ? {} : { sourceKey: importSourceKey }),
      repositoryId: text(item.repositoryId, 'repository id', 96, false),
      variants: item.variants === undefined ? { standard: true, ptc: false } : parseVariants(item.variants),
      ...(item.extraSkills === undefined ? {} : { extraSkills: skillNames(item.extraSkills) }),
    }
  })
  const localPresets = array(object.localPresets, 'local presets').map((value) => {
    const item = plainObject(value, 'local preset')
    exactKeys(item, ['id', 'enabled', 'spec', 'provenance', 'variants'], 'local preset')
    if (typeof item.enabled !== 'boolean') throw new Error('Invalid enabled state')
    if (item.variants === undefined && !legacy) throw new Error('Local preset is missing toolset variants')
    const id = runtimeId(item.id)
    if (!id.startsWith('preset-local-')) throw new Error('Invalid local identity')
    const spec = parsePresetSpec(item.spec)
    return {
      id,
      enabled: item.enabled,
      variants: item.variants === undefined ? defaultVariants(spec.toolset) : parseVariants(item.variants),
      spec,
      ...(item.provenance === undefined ? {} : { provenance: provenance(item.provenance) }),
    }
  })
  const lastGood: Record<string, PublishedVersion> = {}
  for (const [key, value] of Object.entries(plainObject(object.lastGood, 'lastGood'))) {
    const item = version(value)
    if (runtimeId(key) !== item.runtimeId) throw new Error('Mismatched lastGood identity')
    lastGood[key] = item
  }
  const versions = array(object.versions, 'versions').map(version)
  if (
    new Set(selectedRepositoryIds).size !== selectedRepositoryIds.length ||
    new Set(imports.map((item) => item.runtimeId)).size !== imports.length ||
    new Set(localPresets.map((item) => item.id)).size !== localPresets.length
  )
    throw new Error('Duplicate preset state identity')
  if (selectedRepositoryIds.some((id) => !imports.some((item) => item.runtimeId === id)))
    throw new Error('Selection missing import identity')
  return migrateComponentRows({
    schemaVersion: 2,
    revision: object.revision,
    selectedRepositoryIds,
    imports,
    lastGood,
    localPresets,
    versions,
  })
}

/**
 * Re-emit stored rows under the package the current Host ships for that component.
 *
 * A version keeps the config it was compiled with; only the module name follows the vocabulary,
 * and only for a row that names a predecessor of the current package. Without this an imported
 * preset keeps a row the Host can no longer mount — `dsh-tool-office` has no `0.3.0` release, and
 * `dsh-office-kit` is the profile's own provider, so mounting it from a preset collides with the
 * service the Host already registered.
 * @param state - the validated state whose compiled rows may predate the current vocabulary
 * @returns the same state with those rows rewritten and their hashes recomputed
 */
function migrateComponentRows(state: PresetState): PresetState {
  const upgrade = (version: PublishedVersion): PublishedVersion => {
    const compiled = version.compiledDefinition
    if (!compiled) return version
    let changed = false
    const rename = (row: LeafEntry): LeafEntry => {
      const component = row.id.startsWith('preset-') ? row.id.slice('preset-'.length) : ''
      if (!Object.hasOwn(COMPONENT_PACKAGES, component)) return row
      const current = COMPONENT_PACKAGES[component as Component]
      if (row.name === current || !componentPackageNames(component as Component).includes(row.name)) return row
      changed = true
      return { ...row, name: current }
    }
    const plugins = compiled.plugins.map((row) =>
      'group' in row ? { ...row, config: row.config.map(rename) } : rename(row),
    )
    if (!changed) return version
    const next: CompiledPresetDefinition = { ...compiled, plugins }
    return { ...version, compiledDefinition: next, compiledHash: compiledDefinitionHash(next) }
  }
  return {
    ...state,
    lastGood: Object.fromEntries(Object.entries(state.lastGood).map(([key, value]) => [key, upgrade(value)])),
    versions: state.versions.map(upgrade),
  }
}

/** Directory is supplied by the Host's actual profileContext, never inferred from ambient DSH env. */
export class FilePresetStore implements PresetStore {
  private readonly file: string
  private readonly lock: string
  constructor(readonly directory: string) {
    if (!isAbsolute(directory)) throw new Error('Preset store requires an absolute owned directory')
    this.file = join(directory, 'presets.json')
    this.lock = join(directory, '.presets.lock')
  }
  private async directoryReady(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    if ((await realpath(this.directory)) !== this.directory)
      throw new Error('Preset store directory must be a canonical non-symlink path')
  }
  async read(): Promise<PresetState> {
    await this.directoryReady()
    try {
      const handle = await open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const stat = await handle.stat()
        if (!stat.isFile() || stat.size > 16777216) throw new Error('Invalid/oversized preset state file')
        const bytes = await handle.readFile()
        return validatePresetState(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
      } finally {
        await handle.close()
      }
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return emptyPresetState()
      throw error
    }
  }
  async transact(expectedRevision: number, change: (state: PresetState) => void | Promise<void>): Promise<PresetState> {
    await this.directoryReady()
    try {
      await mkdir(this.lock, { mode: 0o700 })
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')
        throw new Error('Preset store is busy; retry after the other writer finishes')
      throw error
    }
    const temporary = join(this.directory, `.presets-${randomUUID()}.tmp`)
    let wrote = false
    let committed = false
    try {
      const state = await this.read()
      if (state.revision !== expectedRevision) throw new PresetConflictError(state.revision)
      await change(state)
      state.revision += 1
      const next = validatePresetState(state)
      const bytes = JSON.stringify(next)
      if (Buffer.byteLength(bytes) > 16777216) throw new Error('Preset store size exceeded')
      const handle = await open(temporary, 'wx', 0o600)
      wrote = true
      try {
        await handle.writeFile(bytes, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      // All mutating targets are fixed children of the checked owned canonical directory.
      if (dirname(temporary) !== (await realpath(this.directory))) throw new Error('Preset store path changed')
      await rename(temporary, this.file)
      wrote = false
      committed = true
      return next
    } finally {
      await this.cleanup(temporary, wrote, committed)
    }
  }
  private async cleanup(temporary: string, wrote: boolean, committed: boolean): Promise<void> {
    try {
      if (wrote && dirname(temporary) === (await realpath(this.directory))) await unlink(temporary)
      if (dirname(this.lock) === (await realpath(this.directory))) await rmdir(this.lock)
    } catch (error) {
      // Once rename committed, reporting failure would incorrectly roll runtime back against newer disk state.
      // A leftover lock refuses subsequent writes rather than permitting a second concurrent writer.
      if (!committed) throw error
    }
  }
}
export function publishedVersion(
  runtimeId: string,
  spec: PresetSpec,
  source?: PresetProvenance,
  now = new Date().toISOString(),
  generation: HostGeneration = '0.3',
): PublishedVersion {
  if (runtimeId.startsWith('preset-repo-') && !source)
    throw new Error('Repository version is missing source provenance')
  const compiledDefinition = parseCompiledDefinition(
    compilePreset(
      spec,
      runtimeId,
      undefined,
      runtimeId.startsWith('preset-repo-') && source
        ? (source.repository ?? (source.sourceKey === undefined ? undefined : repositoryOfSourceKey(source.sourceKey)))
        : undefined,
      generation,
    ),
  )
  return {
    runtimeId,
    hash: definitionHash(spec),
    spec: parsePresetSpec(spec),
    publishedAt: now,
    compilerBaseline: toolsetBaseline(generation),
    compiledDefinition,
    compiledHash: compiledDefinitionHash(compiledDefinition),
    ...(source ? { provenance: source } : {}),
  }
}
