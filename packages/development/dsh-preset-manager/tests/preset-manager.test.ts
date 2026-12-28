import { mkdtemp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PresetManager } from '../src/preset-manager.js'
import type { PresetRegistry, PresetSource } from '../src/preset-manager.js'
import { compiledDefinitionHash } from '../src/preset-definition.js'
import type { PresetCatalogInput } from '../src/preset-definition.js'
import { emptyPresetState, FilePresetStore, PresetConflictError, validatePresetState } from '../src/preset-store.js'
import type { PresetState, PresetStore } from '../src/preset-store.js'
import type { CompiledPresetDefinition, PluginEntry } from '../src/toolsets.js'
import { TOOLSET_BASELINE } from '../src/toolsets.js'
import type { HostGeneration } from '../src/host-generation.js'
const leaf = (rows: readonly PluginEntry[] | undefined, id: string) => {
  const row = rows?.find((entry) => entry.id === id && !('group' in entry))
  return row && !('group' in row) ? row : undefined
}
/** Every package name a compiled tree mounts, group children included. */
const flatten = (rows: readonly PluginEntry[]): string[] =>
  rows.flatMap((row) => ('group' in row ? (row.config ?? []).map((child) => child.name) : [row.name]))

class MemoryStore implements PresetStore {
  state = emptyPresetState()
  failSave = false
  async read(): Promise<PresetState> {
    return structuredClone(this.state)
  }
  async transact(revision: number, change: (state: PresetState) => void | Promise<void>): Promise<PresetState> {
    if (revision !== this.state.revision) throw new PresetConflictError(this.state.revision)
    const state = await this.read()
    await change(state)
    if (this.failSave) throw new Error('disk full')
    state.revision += 1
    this.state = validatePresetState(state)
    return this.read()
  }
}
class Registry implements PresetRegistry {
  definitions = new Map<string, CompiledPresetDefinition>()
  calls: CompiledPresetDefinition[] = []
  fail: ((definition: CompiledPresetDefinition) => boolean) | undefined
  throws = false
  async register(definition: CompiledPresetDefinition): Promise<() => Promise<void>> {
    if (this.definitions.has(definition.id)) throw new Error('Duplicate registration')
    if (this.throws) throw new Error('register threw')
    this.definitions.set(definition.id, structuredClone(definition))
    this.calls.push(definition)
    return async () => {
      this.definitions.delete(definition.id)
    }
  }
  async resolve(id: string): Promise<{ id: string; broken?: string }> {
    const definition = this.definitions.get(id)
    if (!definition) throw new Error('Not registered')
    return { id, ...(this.fail?.(definition) ? { broken: 'dependency absent' } : {}) }
  }
}
const dev = {
  id: 'dev',
  name: 'Development',
  description: 'Dev description',
  prompt: 'original prompt',
  skills: ['one'],
  toolset: 'standard',
}
function fixture(overrides: { opsAvailable?: boolean; slow?: boolean; hostGeneration?: HostGeneration } = {}) {
  const store = new MemoryStore()
  const registry = new Registry()
  let counter = 0
  let catalog: PresetCatalogInput = {
    sourceKey: 'repo',
    commit: 'a',
    manifest: { schemaVersion: 1, presets: [dev] },
    availableSkills: ['one', 'two'],
    readPrompt: async () => 'prompt',
  }
  let available = ['one', 'two']
  let refreshes = 0
  const ensured: string[][] = []
  let ensureFailure = false
  const source: PresetSource = {
    refresh: async () => {
      refreshes += 1
    },
    catalog: async () => catalog,
    available: async () => available,
    ensureSkills: async (names) => {
      if (ensureFailure) throw new Error('source unavailable')
      ensured.push([...names])
    },
  }
  const warnings: string[] = []
  let clock = 0
  const manager = new PresetManager({
    store,
    registry,
    source,
    clock: () => (overrides.slow ? (clock += 4000) : (clock += 10)),
    warn: (message) => warnings.push(message),
    opsAvailable: overrides.opsAvailable ?? true,
    hostGeneration: overrides.hostGeneration,
    uuid: () => `11111111-1111-4111-8111-${String(++counter).padStart(12, '0')}`,
    now: () => '2026-11-20T00:00:00Z',
  })
  return {
    manager,
    store,
    registry,
    source,
    ensured,
    warnings,
    refreshes: () => refreshes,
    catalog: (presets: unknown[], key = 'repo', error?: string) => {
      const { error: _prior, ...clean } = catalog
      catalog = {
        ...clean,
        sourceKey: key,
        commit: 'b',
        manifest: { schemaVersion: 1, presets },
        ...(error ? { error } : {}),
      }
    },
    available: (names: string[]) => {
      available = names
    },
    failEnsure: () => {
      ensureFailure = true
    },
  }
}
function persona(definition: CompiledPresetDefinition | undefined): unknown {
  return leaf(definition?.plugins, 'preset-persona')?.config?.prefix
}

describe('manual repository import and independent local presets', () => {
  it('discovers without importing and follows only explicitly chosen subset', async () => {
    const f = fixture()
    let view = await f.manager.initialize()
    expect(view.candidates[0]?.selected).toBe(false)
    expect(f.registry.definitions.size).toBe(0)
    expect(f.ensured).toEqual([])
    await expect(
      f.manager.setRepositorySelection({ expectedRevision: 0, ids: ['dev'], confirmed: false }),
    ).rejects.toThrow('confirmation')
    view = await f.manager.setRepositorySelection({ expectedRevision: 0, ids: ['dev'], confirmed: true })
    const id = view.candidates[0]?.runtimeId
    expect(id).toBeDefined()
    if (!id) throw new Error('No id')
    expect(f.registry.definitions.size).toBe(1)
    expect(leaf(f.registry.definitions.get(id)?.plugins, 'preset-repository-skills')?.config).toEqual({
      selectedSkills: ['one'],
      repositorySourceKey: 'repo',
    })
    const before = f.registry.calls.length
    f.catalog([dev, { ...dev, id: 'new' }])
    view = await f.manager.sync()
    expect(view.candidates.find((item) => item.id === 'new')?.selected).toBe(false)
    expect(f.registry.calls).toHaveLength(before)
    f.catalog([{ ...dev, prompt: 'new prompt', skills: ['two'] }])
    view = await f.manager.sync()
    expect(persona(f.registry.definitions.get(id))).toBe('new prompt')
    expect(view.versions.filter((version) => version.runtimeId === id)).toHaveLength(2)
    expect(f.registry.definitions.size).toBe(1)
    expect(f.registry.calls.some((definition) => definition.id.startsWith('preset-validation-'))).toBe(true)
    await f.manager.dispose()
    await f.manager.dispose()
    expect(f.registry.definitions.size).toBe(0)
    await expect(f.manager.list()).rejects.toThrow('disposed')
  })
  it('retains last-good on deletion, invalid catalogs and source switches', async () => {
    const f = fixture()
    let view = await f.manager.setRepositorySelection({ expectedRevision: 0, ids: ['dev'], confirmed: true })
    const id = view.candidates[0]?.runtimeId ?? ''
    f.catalog([])
    view = await f.manager.sync()
    expect(view.candidates[0]?.status).toBe('retained')
    expect(persona(f.registry.definitions.get(id))).toBe('original prompt')
    f.catalog([dev], 'repo', 'corrupt catalog')
    view = await f.manager.sync()
    expect(view.catalogError).toBe('corrupt catalog')
    expect(f.registry.definitions.has(id)).toBe(true)
    f.catalog([dev], 'other')
    view = await f.manager.sync()
    expect(view.candidates.filter((item) => item.selected)).toHaveLength(1)
    expect(view.candidates.find((item) => item.sourceKey === 'other')?.selected).toBe(false)
    const currentId = view.candidates.find((item) => item.sourceKey === 'other')?.runtimeId ?? ''
    view = await f.manager.setRepositorySelection({ expectedRevision: view.revision, ids: [id], confirmed: true })
    expect(view.selectedRepositoryIds).toEqual([id])
    expect(f.registry.definitions.has(currentId)).toBe(false)
    expect(persona(f.registry.definitions.get(id))).toBe('original prompt')
    view = await f.manager.setRepositorySelection({ expectedRevision: view.revision, ids: [], confirmed: true })
    expect(f.registry.definitions.size).toBe(0)
    expect(view.versions).toHaveLength(1)
  })
  it('reports a phase breakdown only when an import is slow', async () => {
    const fast = fixture()
    fast.catalog([{ ...dev, id: 'one' }])
    await fast.manager.setRepositorySelection({ expectedRevision: 0, ids: ['one'], confirmed: true })
    expect(fast.warnings).toEqual([])
    const slow = fixture({ slow: true })
    slow.catalog([{ ...dev, id: 'one' }])
    await slow.manager.setRepositorySelection({ expectedRevision: 0, ids: ['one'], confirmed: true })
    expect(slow.warnings).toHaveLength(1)
    expect(slow.warnings[0]).toMatch(/^Preset preset import took \d+ms \(materialize=\d+ms publish=\d+ms\)$/)
  })
  it('keeps user-bound extra skills through a repository sync', async () => {
    const f = fixture()
    f.available(['one', 'two'])
    let view = await f.manager.setRepositorySelection({ expectedRevision: 0, ids: ['dev'], confirmed: true })
    const id = view.candidates[0]?.runtimeId ?? ''
    expect(persona(f.registry.definitions.get(id))).toBe('original prompt')
    // The definition declares only `one`; the user binds `two` on top of it.
    view = await f.manager.setExtraSkills({
      expectedRevision: view.revision,
      runtimeId: id,
      extraSkills: ['two'],
      confirmed: true,
    })
    expect(view.imports[0]?.extraSkills).toEqual(['two'])
    expect(view.versions.filter((version) => version.runtimeId === id).at(-1)?.spec.skills).toEqual(['one', 'two'])
    // A later repository change republishes the union: the prompt follows the source, the extra stays.
    f.catalog([{ ...dev, prompt: 'updated prompt', skills: ['one'] }])
    view = await f.manager.sync()
    const published = view.versions.filter((version) => version.runtimeId === id).at(-1)
    expect(published?.spec.skills).toEqual(['one', 'two'])
    expect(persona(f.registry.definitions.get(id))).toBe('updated prompt')
    expect(view.imports[0]?.extraSkills).toEqual(['two'])
    // Clearing them returns the preset to the repository's exact set.
    view = await f.manager.setExtraSkills({
      expectedRevision: view.revision,
      runtimeId: id,
      extraSkills: [],
      confirmed: true,
    })
    expect(view.imports[0]?.extraSkills).toBeUndefined()
    expect(view.versions.filter((version) => version.runtimeId === id).at(-1)?.spec.skills).toEqual(['one'])
  })
  it('binds extra skills while the base catalog lags the branch', async () => {
    const f = fixture()
    let view = await f.manager.setRepositorySelection({ expectedRevision: 0, ids: ['dev'], confirmed: true })
    const id = view.candidates[0]?.runtimeId ?? ''
    // The branch moved after the base catalog was read: the pinned generation no longer matches
    // what a fresh materialization fetches, which used to reject the whole save.
    f.catalog([{ ...dev, prompt: 'moved on', skills: ['one'] }], 'repo')
    expect((await f.source.catalog()).commit).toBe('b')
    view = await f.manager.setExtraSkills({
      expectedRevision: view.revision,
      runtimeId: id,
      extraSkills: ['two'],
      confirmed: true,
    })
    expect(view.imports[0]?.extraSkills).toEqual(['two'])
    expect(view.versions.filter((version) => version.runtimeId === id).at(-1)?.spec.skills).toEqual(['one', 'two'])
    expect(view.runtimeErrors[id]).toBeUndefined()
  })
  it('refreshes a lagging source before an explicit import or edit', async () => {
    const f = fixture()
    let view = await f.manager.setRepositorySelection({ expectedRevision: 0, ids: ['dev'], confirmed: true })
    expect(f.refreshes()).toBe(1)
    const id = view.candidates[0]?.runtimeId ?? ''
    view = await f.manager.setExtraSkills({
      expectedRevision: view.revision,
      runtimeId: id,
      extraSkills: ['two'],
      confirmed: true,
    })
    // The edit reads the catalog twice: once for the definition, once for the merged publish.
    expect(f.refreshes()).toBeGreaterThanOrEqual(2)
  })
  it('refuses an extra skill the source cannot supply and leaves the record unchanged', async () => {
    const f = fixture()
    let view = await f.manager.setRepositorySelection({ expectedRevision: 0, ids: ['dev'], confirmed: true })
    const id = view.candidates[0]?.runtimeId ?? ''
    await expect(
      f.manager.setExtraSkills({
        expectedRevision: view.revision,
        runtimeId: id,
        extraSkills: ['absent'],
        confirmed: true,
      }),
    ).rejects.toThrow(/Missing repository skills|absent/)
    expect((await f.manager.list()).imports[0]?.extraSkills).toBeUndefined()
  })
  it('requires explicit confirmation before binding extra skills', async () => {
    const f = fixture()
    const view = await f.manager.setRepositorySelection({ expectedRevision: 0, ids: ['dev'], confirmed: true })
    const id = view.candidates[0]?.runtimeId ?? ''
    await expect(
      f.manager.setExtraSkills({
        expectedRevision: view.revision,
        runtimeId: id,
        extraSkills: ['two'],
        confirmed: false,
      }),
    ).rejects.toThrow('confirmation')
  })
  it('publishes every selected preset only after all of their skills are ready', async () => {
    const f = fixture()
    f.catalog([
      { ...dev, id: 'one' },
      { ...dev, id: 'two', prompt: 'second' },
    ])
    const view = await f.manager.setRepositorySelection({ expectedRevision: 0, ids: ['one', 'two'], confirmed: true })
    expect(view.selectedRepositoryIds).toHaveLength(2)
    // Both presets are registered together: a slow second selection never leaves the first alone.
    expect(f.registry.definitions.size).toBe(2)
    expect(f.ensured.length).toBe(2)
  })
  it('keeps one identity when the same repository changes branch or preset path', async () => {
    const f = fixture()
    let view = await f.manager.setRepositorySelection({ expectedRevision: 0, ids: ['dev'], confirmed: true })
    const id = view.candidates[0]?.runtimeId ?? ''
    expect(id).toMatch(/^preset-repo-/)
    // Same repository, different branch/cache/preset path: the snapshot key changes, identity does not.
    f.catalog(
      [{ ...dev, prompt: 'updated prompt' }],
      JSON.stringify({ repository: 'repo', branch: 'other', presetManifestPath: 'dsh/presets' }),
    )
    view = await f.manager.sync()
    expect(view.candidates[0]?.runtimeId).toBe(id)
    expect(view.selectedRepositoryIds).toEqual([id])
    expect(view.imports[0]?.repository).toBe('repo')
    expect(persona(f.registry.definitions.get(id))).toBe('updated prompt')
    expect(view.versions.filter((version) => version.runtimeId === id)).toHaveLength(2)
    expect(view.candidates[0]?.status).toBe('ready')
  })
  it('accepts canonical runtime ids and never remaps or reactivates retired foreign-source identities', async () => {
    const f = fixture()
    let view = await f.manager.list()
    const oldId = view.candidates[0]?.runtimeId ?? ''
    view = await f.manager.setRepositorySelection({ expectedRevision: 0, ids: [oldId], confirmed: true })
    await expect(
      f.manager.setRepositorySelection({ expectedRevision: view.revision, ids: ['dev', oldId], confirmed: true }),
    ).rejects.toThrow('normalized')
    f.catalog([{ ...dev, prompt: 'other source' }], 'other')
    view = await f.manager.sync()
    const newId = view.candidates.find((item) => item.sourceKey === 'other')?.runtimeId ?? ''
    view = await f.manager.setRepositorySelection({
      expectedRevision: view.revision,
      ids: [oldId, newId],
      confirmed: true,
    })
    expect(view.selectedRepositoryIds).toEqual([oldId, newId])
    expect(persona(f.registry.definitions.get(oldId))).toBe('original prompt')
    expect(persona(f.registry.definitions.get(newId))).toBe('other source')
    view = await f.manager.setRepositorySelection({ expectedRevision: view.revision, ids: [newId], confirmed: true })
    expect(f.registry.definitions.has(oldId)).toBe(false)
    await expect(
      f.manager.setRepositorySelection({ expectedRevision: view.revision, ids: [oldId], confirmed: true }),
    ).rejects.toThrow('retired')
    expect(view.selectedRepositoryIds).toEqual([newId])
  })
  it('recovers legacy repository source binding without ensuring same-name replacement source skills', async () => {
    const f = fixture()
    let view = await f.manager.setRepositorySelection({ expectedRevision: 0, ids: ['dev'], confirmed: true })
    const id = view.candidates[0]?.runtimeId ?? ''
    view = await f.manager.copyRepository({ expectedRevision: view.revision, repositoryId: 'dev' })
    const localId = view.localPresets[0]?.id ?? ''
    expect(
      leaf(f.registry.definitions.get(localId)?.plugins, 'preset-repository-skills')?.config?.repositorySourceKey,
    ).toBeUndefined()
    await f.manager.dispose()
    const version = f.store.state.lastGood[id]
    if (!version?.compiledDefinition) throw new Error('Missing saved repository rows')
    const provider = leaf(version.compiledDefinition.plugins, 'preset-repository-skills')
    if (!provider?.config) throw new Error('Missing provider')
    delete provider.config.repositorySourceKey
    version.compiledHash = compiledDefinitionHash(version.compiledDefinition)
    f.catalog([{ ...dev, prompt: 'R2' }], 'other')
    const count = f.ensured.length
    const restored = new PresetManager({ store: f.store, registry: f.registry, source: f.source })
    view = await restored.initialize()
    expect(leaf(f.registry.definitions.get(id)?.plugins, 'preset-repository-skills')?.config?.repositorySourceKey).toBe(
      'repo',
    )
    expect(
      leaf(f.registry.definitions.get(localId)?.plugins, 'preset-repository-skills')?.config?.repositorySourceKey,
    ).toBeUndefined()
    expect(f.ensured.length - count).toBe(1) // Only the independent local copy follows R2.
    expect(view.runtimeErrors[id]).toContain('original source')
    await restored.dispose()
  })
  it('does not silently apply new capabilities; explicit user update confirmation is required', async () => {
    const f = fixture()
    let view = await f.manager.setRepositorySelection({ expectedRevision: 0, ids: ['dev'], confirmed: true })
    const id = view.candidates[0]?.runtimeId ?? ''
    // Opt into the PTC twin first: capability confirmation approves the definition, the
    // variant selection decides which combination this record registers.
    view = await f.manager.setVariants({
      expectedRevision: view.revision,
      runtimeId: id,
      variants: { standard: true, ptc: true, opsPtc: false },
      confirmed: true,
    })
    f.catalog([{ ...dev, toolset: 'ptc' }])
    view = await f.manager.sync()
    expect(view.candidates[0]?.status).toBe('needs-confirmation')
    expect(f.registry.definitions.get(id)?.plugins.some((plugin) => plugin.name.endsWith('tool-registry-ptc'))).toBe(
      false,
    )
    view = await f.manager.setRepositorySelection({ expectedRevision: view.revision, ids: ['dev'], confirmed: true })
    expect(view.candidates[0]?.status).toBe('needs-confirmation')
    await expect(
      f.manager.confirmRepositoryUpdate({ expectedRevision: view.revision, repositoryId: 'dev', confirmed: false }),
    ).rejects.toThrow('confirmation')
    view = await f.manager.confirmRepositoryUpdate({
      expectedRevision: view.revision,
      repositoryId: 'dev',
      confirmed: true,
    })
    expect(view.candidates[0]?.status).toBe('ready')
    expect(f.registry.definitions.get(id)?.plugins.some((plugin) => plugin.name.endsWith('tool-registry-ptc'))).toBe(
      true,
    )
  })
  it('registers toolset variants under stable identities and retires only the switched-off twin', async () => {
    const f = fixture()
    let view = await f.manager.setRepositorySelection({ expectedRevision: 0, ids: ['dev'], confirmed: true })
    const base = view.candidates[0]?.runtimeId ?? ''
    expect(view.candidates[0]?.variants).toEqual({ standard: true, ptc: false, opsPtc: false })
    expect([...f.registry.definitions.keys()]).toEqual([base])
    expect(persona(f.registry.definitions.get(base))).toBe('original prompt')

    view = await f.manager.setVariants({
      expectedRevision: view.revision,
      runtimeId: base,
      variants: { standard: true, ptc: true, opsPtc: false },
      confirmed: true,
    })
    const twin = `${base}-ptc`
    expect(view.candidates[0]?.variants).toEqual({ standard: true, ptc: true, opsPtc: false })
    expect(f.registry.definitions.get(twin)?.name).toBe('Development（PTC）')
    expect(f.registry.definitions.get(twin)?.plugins.some((plugin) => plugin.name.endsWith('tool-registry-ptc'))).toBe(
      true,
    )
    expect(f.registry.definitions.get(base)?.plugins.some((plugin) => plugin.name.endsWith('tool-registry-ptc'))).toBe(
      false,
    )

    // A repository update republishes both variants from the same definition.
    f.catalog([{ ...dev, prompt: 'updated prompt' }])
    view = await f.manager.sync()
    expect(persona(f.registry.definitions.get(base))).toBe('updated prompt')
    expect(persona(f.registry.definitions.get(twin))).toBe('updated prompt')

    // Switching PTC off retires the twin and keeps the base identity untouched.
    view = await f.manager.setVariants({
      expectedRevision: view.revision,
      runtimeId: base,
      variants: { standard: true, ptc: false, opsPtc: false },
      confirmed: true,
    })
    expect(f.registry.definitions.has(twin)).toBe(false)
    expect(f.registry.definitions.has(base)).toBe(true)
    await expect(
      f.manager.setVariants({
        expectedRevision: view.revision,
        runtimeId: base,
        variants: { standard: false, ptc: false, opsPtc: false },
        confirmed: true,
      }),
    ).rejects.toThrow('At least one toolset variant')
  })
  it('mounts the OPS consumer row for the OPS PTC variant and skips it without dsh-ops', async () => {
    const f = fixture()
    let view = await f.manager.setRepositorySelection({ expectedRevision: 0, ids: ['dev'], confirmed: true })
    const base = view.candidates[0]?.runtimeId ?? ''
    view = await f.manager.setVariants({
      expectedRevision: view.revision,
      runtimeId: base,
      variants: { standard: true, ptc: false, opsPtc: true },
      confirmed: true,
    })
    const ops = `${base}-ops-ptc`
    const definition = f.registry.definitions.get(ops)
    expect(definition?.name).toBe('Development（OPS PTC）')
    const row = definition?.plugins.find((plugin) => plugin.name === 'dsh-ops/integration')
    expect(row?.config).toEqual({ preset: ops, profile: 'ptc', files: true, replaceOfficial: true })
    expect(definition?.plugins.some((plugin) => plugin.name.endsWith('tool-registry-ptc'))).toBe(true)
    // The plain PTC twin stays a separate registration without the OPS row.
    expect(f.registry.definitions.get(`${base}-ptc`)).toBeUndefined()

    // Without dsh-ops the OPS combination is skipped instead of breaking activation.
    const g = fixture({ opsAvailable: false })
    let other = await g.manager.setRepositorySelection({ expectedRevision: 0, ids: ['dev'], confirmed: true })
    const otherBase = other.candidates[0]?.runtimeId ?? ''
    other = await g.manager.setVariants({
      expectedRevision: other.revision,
      runtimeId: otherBase,
      variants: { standard: true, ptc: false, opsPtc: true },
      confirmed: true,
    })
    expect(g.registry.definitions.has(`${otherBase}-ops-ptc`)).toBe(false)
    expect(g.registry.definitions.has(otherBase)).toBe(true)
    expect(other.runtimeErrors[otherBase]).toContain('dsh-ops is not installed')
  })
  it('rejects a second local preset with the same name', async () => {
    const f = fixture()
    let view = await f.manager.createBlank({ expectedRevision: 0, name: 'Mine' })
    await expect(f.manager.createBlank({ expectedRevision: view.revision, name: '  mine ' })).rejects.toThrow(
      'already exists',
    )
    await expect(
      f.manager.copyRepository({ expectedRevision: view.revision, repositoryId: 'dev', name: 'MINE' }),
    ).rejects.toThrow('already exists')
    // Renaming an existing preset to its own name stays allowed.
    const id = view.localPresets[0]?.id ?? ''
    view = await f.manager.updateLocal({ expectedRevision: view.revision, id, name: 'Mine' })
    expect(view.localPresets[0]?.spec.name).toBe('Mine')
  })
  it('inherits the declared toolset for local copies and republishes both variants on edit', async () => {
    const f = fixture()
    f.catalog([{ ...dev, toolset: 'ptc' }])
    let view = await f.manager.copyRepository({ expectedRevision: 0, repositoryId: 'dev', name: 'Mine' })
    const local = view.localPresets[0]
    if (!local) throw new Error('Missing local')
    expect(local.variants).toEqual({ standard: false, ptc: true, opsPtc: false })
    expect([...f.registry.definitions.keys()]).toEqual([local.id])

    view = await f.manager.setVariants({
      expectedRevision: view.revision,
      runtimeId: local.id,
      variants: { standard: true, ptc: true, opsPtc: false },
      confirmed: true,
    })
    expect(f.registry.definitions.get(`${local.id}-standard`)?.name).toBe('Mine（标准）')
    view = await f.manager.updateLocal({
      expectedRevision: view.revision,
      id: local.id,
      name: 'Renamed',
      prompt: 'new prompt',
    })
    expect(persona(f.registry.definitions.get(local.id))).toBe('new prompt')
    expect(persona(f.registry.definitions.get(`${local.id}-standard`))).toBe('new prompt')
    expect(f.registry.definitions.get(`${local.id}-standard`)?.name).toBe('Renamed（标准）')
  })
  it('applies the combinations and edits collected in the create dialog', async () => {
    const f = fixture()
    let view = await f.manager.createBlank({
      expectedRevision: 0,
      name: 'Blank',
      description: 'mine',
      prompt: 'my prompt',
      skills: ['one'],
      variants: { standard: true, ptc: true, opsPtc: false },
    })
    const blank = view.localPresets[0]
    if (!blank) throw new Error('Missing local')
    expect(blank.variants).toEqual({ standard: true, ptc: true, opsPtc: false })
    // The declared toolset keeps the bare id; the other combination is suffixed.
    expect(persona(f.registry.definitions.get(blank.id))).toBe('my prompt')
    expect(persona(f.registry.definitions.get(`${blank.id}-ptc`))).toBe('my prompt')

    // A copy carries the edits the dialog collected instead of the repository text.
    view = await f.manager.copyRepository({
      expectedRevision: view.revision,
      repositoryId: 'dev',
      name: 'From dev',
      description: 'edited',
      prompt: 'edited prompt',
      variants: { standard: false, ptc: true, opsPtc: false },
    })
    const copy = view.localPresets.find((item) => item.id !== blank.id)
    if (!copy) throw new Error('Missing copy')
    expect(copy.spec.prompt).toBe('edited prompt')
    expect(copy.spec.description).toBe('edited')
    expect(copy.variants).toEqual({ standard: false, ptc: true, opsPtc: false })

    // Editing applies a new combination set to the same record.
    view = await f.manager.updateLocal({
      expectedRevision: view.revision,
      id: copy.id,
      name: copy.spec.name,
      variants: { standard: true, ptc: false, opsPtc: false },
    })
    expect(view.localPresets.find((item) => item.id === copy.id)?.variants).toEqual({
      standard: true,
      ptc: false,
      opsPtc: false,
    })

    // An empty selection is refused rather than silently registering nothing.
    await expect(
      f.manager.createBlank({
        expectedRevision: view.revision,
        name: 'None',
        variants: { standard: false, ptc: false, opsPtc: false },
      }),
    ).rejects.toThrow('At least one toolset variant must stay enabled')
  })
  it('copies unimported templates independently and edits identity in place', async () => {
    const f = fixture()
    let view = await f.manager.copyRepository({ expectedRevision: 0, repositoryId: 'dev', name: 'Mine' })
    const local = view.localPresets[0]
    expect(local).toBeDefined()
    if (!local) throw new Error('Missing local')
    expect(view.candidates[0]?.selected).toBe(false)
    expect(local.provenance?.commit).toBe('a')
    expect(local.spec.prompt).toBe('original prompt')
    f.catalog([{ ...dev, prompt: 'changed template', skills: ['two'] }])
    view = await f.manager.sync()
    expect(view.localPresets[0]?.spec.skills).toEqual(['one'])
    expect(view.localPresets[0]?.spec.prompt).toBe('original prompt')
    view = await f.manager.updateLocal({
      expectedRevision: view.revision,
      id: local.id,
      name: 'Renamed',
      description: '',
      prompt: 'my own prompt',
      skills: ['two'],
    })
    expect(view.localPresets[0]?.id).toBe(local.id)
    expect(persona(f.registry.definitions.get(local.id))).toBe('my own prompt')
    await expect(f.manager.updateLocal({ expectedRevision: 0, id: local.id, name: 'stale' })).rejects.toBeInstanceOf(
      PresetConflictError,
    )
    expect(view.localPresets[0]?.spec.name).toBe('Renamed')
    view = await f.manager.setLocalEnabled({
      expectedRevision: view.revision,
      id: local.id,
      enabled: false,
      confirmed: true,
    })
    expect(view.localPresets[0]?.status).toBe('disabled')
    expect(f.registry.definitions.size).toBe(0)
    view = await f.manager.updateLocal({
      expectedRevision: view.revision,
      id: local.id,
      name: 'Disabled edit',
      prompt: 'saved while disabled',
      skills: [],
    })
    expect(f.registry.definitions.size).toBe(0)
    view = await f.manager.setLocalEnabled({
      expectedRevision: view.revision,
      id: local.id,
      enabled: true,
      confirmed: true,
    })
    expect(persona(f.registry.definitions.get(local.id))).toBe('saved while disabled')
    await expect(
      f.manager.removeLocal({ expectedRevision: view.revision, id: local.id, confirmed: false }),
    ).rejects.toThrow('confirmation')
    view = await f.manager.removeLocal({ expectedRevision: view.revision, id: local.id, confirmed: true })
    expect(view.localPresets).toHaveLength(0)
    expect(view.versions.some((version) => version.provenance?.repositoryId === 'dev')).toBe(true)
    expect(f.registry.definitions.size).toBe(0)
  })
  it('creates content-blank basics and restores persisted latest without claiming historical cold resume', async () => {
    const f = fixture()
    const view = await f.manager.createBlank({ expectedRevision: 0, name: 'Blank' })
    expect(view.localPresets[0]?.spec).toMatchObject({ prompt: '', skills: [], toolset: 'standard' })
    expect(f.ensured).toEqual([])
    await f.manager.dispose()
    const restarted = new PresetManager({ store: f.store, registry: f.registry, source: f.source })
    const resumed = await restarted.initialize()
    expect(resumed.localPresets[0]?.id).toBe(view.localPresets[0]?.id)
    expect(f.registry.definitions.size).toBe(1)
    expect(resumed.coldResumeLimitation).toContain('currently registered generation')
    expect(resumed.versions).toHaveLength(1)
    await restarted.dispose()
  })
  it('restores exact recorded child rows instead of silently recompiling historical versions', async () => {
    const f = fixture()
    const view = await f.manager.createBlank({ expectedRevision: 0, name: 'Historical' })
    const id = view.localPresets[0]?.id ?? ''
    await f.manager.dispose()
    const version = f.store.state.lastGood[id]
    const compiled = version?.compiledDefinition
    if (!version || !compiled) throw new Error('Missing persisted definition')
    const instructions = compiled.plugins.find((row) => row.id === 'preset-agent-instructions')
    if (!instructions) throw new Error('Missing instructions')
    instructions.config = { maxBytes: 2048 }
    version.compiledHash = compiledDefinitionHash(compiled)
    const restored = new PresetManager({ store: f.store, registry: f.registry, source: f.source })
    await restored.initialize()
    expect(
      f.registry.definitions.get(id)?.plugins.find((row) => row.id === 'preset-agent-instructions')?.config,
    ).toEqual({ maxBytes: 2048 })
    await restored.dispose()
    delete version.compiledDefinition
    delete version.compiledHash
    const legacy = new PresetManager({ store: f.store, registry: f.registry, source: f.source })
    expect((await legacy.initialize()).coldResumeLimitation).toContain('Legacy versions')
    expect(
      f.registry.definitions.get(id)?.plugins.find((row) => row.id === 'preset-agent-instructions')?.config,
    ).toEqual({ maxBytes: 65536 })
    await legacy.dispose()
  })
  it('rebuilds a stored 0.3 composition when the same profile boots a 0.4 Host', async () => {
    const f = fixture()
    const view = await f.manager.createBlank({ expectedRevision: 0, name: 'Carried over' })
    const id = view.localPresets[0]?.id ?? ''
    const stored = f.store.state.lastGood[id]
    expect(stored?.compilerBaseline).toBe(TOOLSET_BASELINE)
    const legacyRows = flatten(f.registry.definitions.get(id)?.plugins ?? [])
    expect(legacyRows.some((name) => name === '@deepseek-ai/dsh-tool-workflow')).toBe(true)
    await f.manager.dispose()
    // Same store, same spec, newer Host: the retired rows would fail to import with
    // `never started`, so the manager rebuilds them instead of trusting the stored definition.
    const upgraded = new PresetManager({
      store: f.store,
      registry: f.registry,
      source: f.source,
      hostGeneration: '0.4',
    })
    await upgraded.initialize()
    const rows = flatten(f.registry.definitions.get(id)?.plugins ?? [])
    expect(rows.some((name) => name.includes('workflow'))).toBe(false)
    expect(rows).toContain('@deepseek-ai/dsh-progress-updates')
    expect(f.store.state.lastGood[id]?.compilerBaseline).toBe(TOOLSET_BASELINE)
    await upgraded.dispose()
    // A downgrade rebuilds the 0.3 rows back instead of keeping the newer shape.
    const restored = new PresetManager({ store: f.store, registry: f.registry, source: f.source })
    await restored.initialize()
    expect(flatten(f.registry.definitions.get(id)?.plugins ?? [])).toContain('@deepseek-ai/dsh-tool-workflow')
    await restored.dispose()
  })
  it('restores profile-isolated disk state and historical definitions even when source is unavailable', async () => {
    const f = fixture()
    const root = await realpath(await mkdtemp(join(tmpdir(), 'preset-manager-disk-')))
    const store = new FilePresetStore(join(root, 'first-profile'))
    const manager = new PresetManager({ store, registry: f.registry, source: f.source })
    let view = await manager.copyRepository({ expectedRevision: 0, repositoryId: 'dev' })
    const id = view.localPresets[0]?.id ?? ''
    view = await manager.updateLocal({
      expectedRevision: view.revision,
      id,
      name: 'Disk saved',
      prompt: 'edited on disk',
    })
    await manager.dispose()
    const isolated = new FilePresetStore(join(root, 'second-profile'))
    expect((await isolated.read()).localPresets).toEqual([])
    f.failEnsure()
    const restored = new PresetManager({
      store: new FilePresetStore(join(root, 'first-profile')),
      registry: f.registry,
      source: f.source,
    })
    view = await restored.initialize()
    expect(view.localPresets[0]?.status).toBe('retained')
    expect(view.localPresets[0]?.id).toBe(id)
    expect(view.versions).toHaveLength(2)
    expect(persona(f.registry.definitions.get(id))).toBe('edited on disk')
    await restored.dispose()
  })
  it('keeps local last-good when source dependencies disappear and rejects invalid new saves', async () => {
    const f = fixture()
    let view = await f.manager.createBlank({ expectedRevision: 0, name: 'One', skills: ['one'] })
    f.available([])
    view = await f.manager.sync()
    expect(view.localPresets[0]?.status).toBe('retained')
    expect(f.registry.definitions.size).toBe(1)
    await expect(
      f.manager.createBlank({ expectedRevision: view.revision, name: 'Bad', skills: ['one'] }),
    ).rejects.toThrow('Missing repository skills')
    expect((await f.store.read()).revision).toBe(view.revision)
  })
})

describe('activation rollback and persistent failure handling', () => {
  it('inspects broken native registrations and rolls stable failed replacement back to old', async () => {
    const f = fixture()
    let view = await f.manager.setRepositorySelection({ expectedRevision: 0, ids: ['dev'], confirmed: true })
    const id = view.candidates[0]?.runtimeId ?? ''
    f.catalog([{ ...dev, prompt: 'bad' }])
    f.registry.fail = (definition) => definition.id === id && persona(definition) === 'bad'
    view = await f.manager.sync()
    expect(view.candidates[0]?.status).toBe('retained')
    expect(persona(f.registry.definitions.get(id))).toBe('original prompt')
    expect(f.registry.definitions.size).toBe(1)
    expect(view.versions).toHaveLength(1)
    f.registry.fail = (definition) => persona(definition) === 'bad'
    await f.manager.sync()
    expect(persona(f.registry.definitions.get(id))).toBe('original prompt')
    expect(f.registry.definitions.size).toBe(1)
  })
  it('reports rollback failures while preserving durable recovery input', async () => {
    const f = fixture()
    let view = await f.manager.setRepositorySelection({ expectedRevision: 0, ids: ['dev'], confirmed: true })
    const id = view.candidates[0]?.runtimeId ?? ''
    f.catalog([{ ...dev, prompt: 'bad' }])
    f.registry.fail = (definition) => definition.id === id
    view = await f.manager.sync()
    expect(view.runtimeErrors[id]).toContain('rollback failed')
    expect(view.versions).toHaveLength(1)
    expect(f.registry.definitions.size).toBe(0)
    f.registry.fail = undefined
    view = await f.manager.sync()
    expect(view.candidates[0]?.status).toBe('ready')
    expect(f.registry.definitions.size).toBe(1)
  })
  it('rejects generation changes between metadata and selected materialization', async () => {
    const f = fixture()
    const ensure = f.source.ensureSkills
    f.source.ensureSkills = async (names, expectedCommit) => {
      await ensure(names, expectedCommit)
      f.catalog([dev])
    }
    await expect(f.manager.copyRepository({ expectedRevision: 0, repositoryId: 'dev' })).rejects.toThrow(
      'generation changed',
    )
    expect((await f.store.read()).localPresets).toEqual([])
    expect(f.registry.definitions.size).toBe(0)
  })
  it('rolls runtime changes back when atomic persistence fails', async () => {
    const f = fixture()
    let view = await f.manager.createBlank({ expectedRevision: 0, name: 'Old', prompt: 'old' })
    const id = view.localPresets[0]?.id ?? ''
    f.store.failSave = true
    await expect(
      f.manager.updateLocal({ expectedRevision: view.revision, id, name: 'New', prompt: 'new' }),
    ).rejects.toThrow('disk full')
    expect(persona(f.registry.definitions.get(id))).toBe('old')
    await expect(f.manager.removeLocal({ expectedRevision: view.revision, id, confirmed: true })).rejects.toThrow(
      'disk full',
    )
    expect(f.registry.definitions.has(id)).toBe(true)
    await expect(f.manager.createBlank({ expectedRevision: view.revision, name: 'New' })).rejects.toThrow('disk full')
    expect(f.registry.definitions.size).toBe(1)
    view = await f.manager.list()
    expect(view.localPresets).toHaveLength(1)
    expect(view.localPresets[0]?.spec.name).toBe('Old')
  })
  it('validates bad/missing requests and source failure without importing', async () => {
    const f = fixture()
    await expect(
      f.manager.setRepositorySelection({ expectedRevision: 0, ids: ['dev', 'dev'], confirmed: true }),
    ).rejects.toThrow('Invalid repository selection')
    await expect(f.manager.copyRepository({ expectedRevision: 0, repositoryId: 'missing' })).rejects.toThrow(
      'unavailable',
    )
    await expect(f.manager.updateLocal({ expectedRevision: 0, id: 'missing', name: 'x' })).rejects.toThrow('not found')
    await expect(
      f.manager.setLocalEnabled({ expectedRevision: 0, id: 'missing', enabled: true, confirmed: true }),
    ).rejects.toThrow('not found')
    await expect(f.manager.removeLocal({ expectedRevision: 0, id: 'missing', confirmed: true })).rejects.toThrow(
      'not found',
    )
    await expect(
      f.manager.confirmRepositoryUpdate({ expectedRevision: 0, repositoryId: 'dev', confirmed: true }),
    ).rejects.toThrow('not selected')
    f.failEnsure()
    await expect(f.manager.createBlank({ expectedRevision: 0, name: 'No source', skills: ['one'] })).rejects.toThrow(
      'source unavailable',
    )
    expect(f.registry.definitions.size).toBe(0)
    expect((await f.store.read()).revision).toBe(0)
  })
})
