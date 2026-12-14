import { createHash } from 'node:crypto'
import { mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  emptyPresetState,
  FilePresetStore,
  PresetConflictError,
  publishedVersion,
  validatePresetState,
} from '../src/preset-store.js'
import {
  compiledDefinitionHash,
  definitionHash,
  parseCompiledDefinition,
  parsePresetSpec,
  repositoryRuntimeId,
} from '../src/preset-definition.js'
import type { PluginEntry } from '../src/toolsets.js'
const leaf = (rows: readonly PluginEntry[] | undefined, id: string) => {
  const row = rows?.find((entry) => entry.id === id && !('group' in entry))
  return row && !('group' in row) ? row : undefined
}
const id = 'preset-local-11111111-1111-4111-8111-111111111111'
const spec = parsePresetSpec({ id: 'test', name: 'Test', prompt: '', skills: [], toolset: 'standard' })
async function directory(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), 'preset-store-test-')))
}

describe('persistent atomic preset state', () => {
  it('persists versions and local provenance across store instances and rejects stale revisions', async () => {
    const root = await directory()
    const store = new FilePresetStore(root)
    expect(await store.read()).toEqual(emptyPresetState())
    const version = publishedVersion(id, spec, {
      repository: 'repo',
      sourceKey: 'repo',
      repositoryId: 'test',
      commit: 'abc',
      hash: 'a'.repeat(64),
    })
    const saved = await store.transact(0, (state) => {
      state.localPresets.push({
        id,
        enabled: true,
        variants: { standard: true, ptc: false, opsPtc: false },
        spec,
        ...(version.provenance ? { provenance: version.provenance } : {}),
      })
      state.versions.push(version)
      state.lastGood[id] = version
    })
    expect(saved.revision).toBe(1)
    expect(leaf(saved.versions[0]?.compiledDefinition?.plugins, 'preset-repository-skills')?.config).toEqual({
      selectedSkills: [],
    })
    expect(saved.versions[0]?.compiledHash).toHaveLength(64)
    expect(await new FilePresetStore(root).read()).toEqual(saved)
    await expect(store.transact(0, () => undefined)).rejects.toBeInstanceOf(PresetConflictError)
    expect(JSON.parse(await readFile(join(root, 'presets.json'), 'utf8'))).toEqual(saved)
    await expect(
      store.transact(1, () => {
        throw new Error('validation failed')
      }),
    ).rejects.toThrow('validation failed')
    expect((await store.read()).revision).toBe(1)
  })
  it('validates exact historical rows and admits legacy recovery input without inventing past rows', () => {
    const current = publishedVersion(id, spec)
    const { compiledDefinition: _rows, compiledHash: _hash, ...legacy } = current
    const legacyState = validatePresetState({ ...emptyPresetState(), versions: [legacy] })
    expect(legacyState.versions[0]?.compiledDefinition).toBeUndefined()
    const compiled = structuredClone(current.compiledDefinition)
    if (!compiled) throw new Error('Missing compiled fixture')
    const instructions = compiled.plugins.find((row) => row.id === 'preset-agent-instructions')
    if (!instructions) throw new Error('Missing instructions fixture')
    instructions.config = { maxBytes: 2048 }
    expect(
      validatePresetState({
        ...emptyPresetState(),
        versions: [{ ...current, compiledDefinition: compiled, compiledHash: compiledDefinitionHash(compiled) }],
      }).versions[0]?.compiledDefinition,
    ).toEqual(compiled)
    expect(() =>
      validatePresetState({ ...emptyPresetState(), versions: [{ ...current, compiledHash: 'bad' }] }),
    ).toThrow('hash')
    expect(() =>
      validatePresetState({ ...emptyPresetState(), versions: [{ ...legacy, compiledHash: 'bad' }] }),
    ).toThrow('Incomplete')
    expect(() =>
      parseCompiledDefinition({ ...compiled, plugins: [{ id: 'evil', name: 'https://evil/plugin.js' }] }),
    ).toThrow('Unsupported')
    expect(() =>
      parseCompiledDefinition({
        ...compiled,
        plugins: compiled.plugins.map((row) =>
          row.id === 'preset-persona' ? { ...row, config: { prefix: '', complete: true } } : row,
        ),
      }),
    ).toThrow('Unsupported')
    expect(() =>
      parseCompiledDefinition({
        ...compiled,
        plugins: compiled.plugins.map((row) =>
          row.id === 'preset-terminal' ? { ...row, disabled: { __jsExpr: 'evil()' } } : row,
        ),
      }),
    ).toThrow('disabled')
    expect(() => parseCompiledDefinition({ ...compiled, plugins: [...compiled.plugins, compiled.plugins[0]] })).toThrow(
      'identity',
    )
    expect(() =>
      parseCompiledDefinition({
        ...compiled,
        plugins: compiled.plugins.map((row) =>
          row.id === 'preset-repository-skills' ? { ...row, config: { selectedSkills: ['../bad'] } } : row,
        ),
      }),
    ).toThrow('skill name')
  })
  it('binds only repository versions and validates provenance against stored provider source', () => {
    const source = { repository: 'R1', sourceKey: 'R1', repositoryId: 'test', commit: 'abc', hash: 'a'.repeat(64) }
    const repoId = repositoryRuntimeId('R1', 'test')
    const version = publishedVersion(repoId, spec, source)
    expect(leaf(version.compiledDefinition?.plugins, 'preset-repository-skills')?.config?.repositorySourceKey).toBe(
      'R1',
    )
    expect(
      leaf(publishedVersion(id, spec, source).compiledDefinition?.plugins, 'preset-repository-skills')?.config
        ?.repositorySourceKey,
    ).toBeUndefined()
    expect(() => publishedVersion(repoId, spec)).toThrow('source provenance')
    expect(() =>
      validatePresetState({
        ...emptyPresetState(),
        versions: [{ ...version, provenance: { ...source, repository: 'R2' } }],
      }),
    ).toThrow('provenance identity')
    const compiled = structuredClone(version.compiledDefinition)
    if (!compiled) throw new Error('Missing bound rows')
    const provider = leaf(compiled.plugins, 'preset-repository-skills')
    if (!provider?.config) throw new Error('Missing provider')
    provider.config.repositorySourceKey = 'R2'
    expect(() =>
      validatePresetState({
        ...emptyPresetState(),
        versions: [
          {
            ...version,
            provenance: { ...version.provenance, repository: 'R1' },
            compiledDefinition: compiled,
            compiledHash: compiledDefinitionHash(compiled),
          },
        ],
      }),
    ).toThrow('binding mismatch')
    delete provider.config.repositorySourceKey
    // Legacy missing binding is accepted only with provenance; manager safely reinstates it at registration.
    expect(
      validatePresetState({
        ...emptyPresetState(),
        versions: [{ ...version, compiledDefinition: compiled, compiledHash: compiledDefinitionHash(compiled) }],
      }).versions[0]?.provenance?.sourceKey,
    ).toBe('R1')
    const { provenance: _source, ...missing } = version
    expect(() => validatePresetState({ ...emptyPresetState(), versions: [missing] })).toThrow('source provenance')
    const local = publishedVersion(id, spec, source)
    if (!leaf(local.compiledDefinition?.plugins, 'preset-repository-skills')?.config)
      throw new Error('Missing local rows')
    if (!local.compiledDefinition) throw new Error('Missing local definition')
    leaf(local.compiledDefinition.plugins, 'preset-repository-skills')!.config!.repositorySourceKey = 'R1'
    local.compiledHash = compiledDefinitionHash(local.compiledDefinition)
    expect(() => validatePresetState({ ...emptyPresetState(), versions: [local] })).toThrow('binding mismatch')
  })
  it('serializes filesystem writers without lost updates', async () => {
    const root = await directory()
    const first = new FilePresetStore(root)
    const second = new FilePresetStore(root)
    let entered!: () => void
    let release!: () => void
    const acquired = new Promise<void>((resolve) => {
      entered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const saving = first.transact(0, async () => {
      entered()
      await gate
    })
    await acquired
    await expect(second.transact(0, () => undefined)).rejects.toThrow('busy')
    release()
    await saving
    await expect(second.transact(0, () => undefined)).rejects.toThrow('revision 1')
  })
  it('migrates schemaVersion 1 records to declared-toolset variants', async () => {
    const id = 'preset-local-33333333-3333-4333-8333-333333333333'
    const spec = {
      id: '33333333-3333-4333-8333-333333333333',
      name: 'Legacy',
      description: '',
      prompt: '',
      toolset: 'ptc',
      skills: [],
      plugins: [],
    }
    const legacy = {
      schemaVersion: 1,
      revision: 3,
      selectedRepositoryIds: [],
      imports: [{ runtimeId: 'preset-repo-aaaaaaaaaaaaaaaaaaaa-legacy', sourceKey: 'repo', repositoryId: 'legacy' }],
      lastGood: {},
      localPresets: [{ id, enabled: true, spec }],
      versions: [],
    }
    const migrated = validatePresetState(legacy)
    expect(migrated.schemaVersion).toBe(2)
    expect(migrated.localPresets[0]?.variants).toEqual({ standard: false, ptc: true, opsPtc: false })
    expect(migrated.imports[0]?.variants).toEqual({ standard: true, ptc: false, opsPtc: false })
    // A version-2 record without variants is corrupt rather than silently defaulted.
    expect(() => validatePresetState({ ...legacy, schemaVersion: 2 })).toThrow('missing toolset variants')
  })
  it('re-keys legacy snapshot identities to the repository and keeps them loadable', () => {
    const spec = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Legacy',
      description: '',
      prompt: 'legacy prompt',
      toolset: 'standard' as const,
      skills: ['sample-skill'],
      plugins: [],
    }
    const repository = 'git@github.com:example/dsh-presets.git'
    const legacySourceKey = JSON.stringify({
      repository,
      branch: 'feat/example-preset',
      presetManifestPath: 'dsh/presets',
    })
    const legacyId = `preset-repo-${createHash('sha256').update(legacySourceKey).digest('hex').slice(0, 20)}-dev`
    const version = publishedVersion(legacyId, spec, {
      repository,
      sourceKey: legacySourceKey,
      repositoryId: 'dev',
      commit: 'abc',
      hash: definitionHash(spec),
    })
    // Records written before the repository identity existed carry only the snapshot key.
    delete (version.provenance as { repository?: string }).repository
    const migrated = validatePresetState({
      schemaVersion: 2,
      revision: 3,
      selectedRepositoryIds: [legacyId],
      imports: [
        {
          runtimeId: legacyId,
          sourceKey: legacySourceKey,
          repositoryId: 'dev',
          variants: { standard: true, ptc: false, opsPtc: false },
        },
      ],
      lastGood: { [legacyId]: version },
      localPresets: [],
      versions: [version],
    })
    const canonical = repositoryRuntimeId(repository, 'dev')
    expect(migrated.selectedRepositoryIds).toEqual([canonical])
    expect(migrated.imports[0]).toMatchObject({ runtimeId: canonical, repository })
    expect(Object.keys(migrated.lastGood)).toEqual([canonical])
    expect(migrated.lastGood[canonical]?.runtimeId).toBe(canonical)
    expect(migrated.lastGood[canonical]?.compiledDefinition?.id).toBe(canonical)
    expect(migrated.lastGood[canonical]?.provenance?.repository).toBe(repository)
    // A rewritten row keeps a compiled hash that still verifies, so the preset stays loadable.
    const saved = migrated.lastGood[canonical]
    if (!saved?.compiledDefinition || !saved.compiledHash) throw new Error('Missing migrated rows')
    expect(saved.compiledHash).toBe(compiledDefinitionHash(saved.compiledDefinition))
    expect(leaf(saved.compiledDefinition.plugins, 'preset-repository-skills')?.config?.repositorySourceKey).toBe(
      repository,
    )
  })
  it('rewrites rows compiled under an older package vocabulary to the current one', () => {
    const current = publishedVersion(id, spec)
    const compiled = structuredClone(current.compiledDefinition)
    if (!compiled) throw new Error('Missing compiled fixture')
    for (const name of ['@deepseek-ai/dsh-tool-office', '@deepseek-ai/dsh-office-kit']) {
      const stored = {
        ...current,
        compiledDefinition: parseCompiledDefinition({
          ...compiled,
          plugins: compiled.plugins.map((row) => (row.id === 'preset-office' ? { ...row, name } : row)),
        }),
      }
      const migrated = validatePresetState({
        ...emptyPresetState(),
        versions: [{ ...stored, compiledHash: compiledDefinitionHash(stored.compiledDefinition) }],
      })
      const saved = migrated.versions[0]
      if (!saved?.compiledDefinition || !saved.compiledHash) throw new Error('Missing migrated rows')
      // The preset keeps its own rows; only the module name follows the current vocabulary, and
      // the recomputed hash still verifies so the rewritten version stays loadable.
      expect(leaf(saved.compiledDefinition.plugins, 'preset-office')?.name).toBe('@deepseek-ai/dsh-tool-document')
      expect(saved.compiledHash).toBe(compiledDefinitionHash(saved.compiledDefinition))
      expect(leaf(saved.compiledDefinition.plugins, 'preset-terminal')?.name).toBe(
        leaf(compiled.plugins, 'preset-terminal')?.name,
      )
    }
  })
  it('round-trips bound extra skills and rejects unsafe names', () => {
    const state = validatePresetState({
      ...emptyPresetState(),
      imports: [
        {
          runtimeId: 'preset-repo-aaaaaaaaaaaaaaaaaaaa-dev',
          repository: 'repo',
          repositoryId: 'dev',
          variants: { standard: true, ptc: false, opsPtc: false },
          extraSkills: ['sample-skill'],
        },
      ],
    })
    expect(state.imports[0]?.extraSkills).toEqual(['sample-skill'])
    expect(() =>
      validatePresetState({
        ...emptyPresetState(),
        imports: [
          {
            runtimeId: 'preset-repo-aaaaaaaaaaaaaaaaaaaa-dev',
            repository: 'repo',
            repositoryId: 'dev',
            variants: { standard: true, ptc: false, opsPtc: false },
            extraSkills: ['../escape'],
          },
        ],
      }),
    ).toThrow()
  })
  it('fails closed on corrupt or unsafe files and invalid schemas', async () => {
    const root = await directory()
    expect(() => new FilePresetStore('relative')).toThrow('absolute')
    await writeFile(join(root, 'presets.json'), '{broken')
    await expect(new FilePresetStore(root).read()).rejects.toThrow()
    const other = await directory()
    await writeFile(join(other, 'target'), JSON.stringify(emptyPresetState()))
    await symlink(join(other, 'target'), join(other, 'presets.json'))
    await expect(new FilePresetStore(other).read()).rejects.toThrow()
    for (const state of [
      null,
      { ...emptyPresetState(), revision: -1 },
      { ...emptyPresetState(), extra: true },
      { ...emptyPresetState(), selectedRepositoryIds: ['standard'] },
      {
        ...emptyPresetState(),
        localPresets: [{ id, enabled: 'yes', variants: { standard: true, ptc: false, opsPtc: false }, spec }],
      },
      { ...emptyPresetState(), versions: [{ ...publishedVersion(id, spec), hash: 'bad' }] },
      {
        ...emptyPresetState(),
        lastGood: { [id]: publishedVersion('preset-local-22222222-2222-4222-8222-222222222222', spec) },
      },
    ])
      expect(() => validatePresetState(state)).toThrow()
    expect(() =>
      validatePresetState({
        ...emptyPresetState(),
        localPresets: [
          { id, enabled: true, variants: { standard: true, ptc: false, opsPtc: false }, spec },
          { id, enabled: true, variants: { standard: true, ptc: false, opsPtc: false }, spec },
        ],
      }),
    ).toThrow('Duplicate')
  })
})
