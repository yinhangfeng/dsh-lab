import assert from 'node:assert/strict'
import { chmod, readFile, rename, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { onTestFinished, test } from 'vitest'
import { normalizeConfig, PresetSourceController, sourceKey } from '../src/config.js'
import { PresetRuntime } from '../src/preset-runtime.js'
// Include the public Context augmentation for focused typechecking without loading a Host service.
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { parseCatalog, repositoryRuntimeId } from '../src/preset-definition.js'
import { prepareCatalog, RepositoryCache } from '../src/repository-cache.js'
import { DEFAULT_LIMITS, digest, jsonBytes } from '../src/skill-materializer.js'
import type { CatalogSnapshot, CommandRunner, GitEntry, SkillSnapshot } from '../src/types.js'
import { cacheFixture, skillText } from './helpers/cache-fixture.js'

const directory = 'dsh/presets'
const legacyPath = `${directory}/catalog.json`
const inline = ['name: Development', 'toolset: standard', 'skills: [sample]', 'instructions: inline prompt'].join('\n')
const external = ['name: Review', 'toolset: ptc', 'skills: [optional]', 'promptFile: dsh/prompts/review.md'].join('\n')
const jsonDefinition = { id: 'legacy', name: 'Legacy', toolset: 'standard', skills: ['sample'], prompt: 'JSON prompt' }

async function directoryFixture() {
  const f = await cacheFixture()
  await f.put(`${directory}/development.yaml`, inline)
  await f.put(`${directory}/review.yml`, external)
  await f.put('dsh/prompts/review.md', 'external prompt')
  await f.put('skills/optional/SKILL.md', skillText('optional', 'optional skill'))
  const commit = await f.commit('directory definitions')
  return { ...f, commitId: commit }
}
async function parsedCatalog(cache: RepositoryCache) {
  const catalog = cache.readCatalog()!
  return parseCatalog({
    sourceKey: 'fixture source',
    commit: catalog.commit,
    manifest: { schemaVersion: 1, presets: catalog.entries },
    availableSkills: cache
      .available()
      .filter(({ valid }) => valid)
      .map(({ name }) => name),
    readPrompt: async (relative) => catalog.prompts[relative]!,
    ...(catalog.error ? { error: catalog.error } : {}),
    entryErrors: catalog.errors,
  })
}
function assertDirectoryCatalog(catalog: CatalogSnapshot, commit: string) {
  assert.equal(catalog.manifestPath, directory)
  assert.equal(catalog.commit, commit)
  assert.equal(catalog.error, undefined)
  assert.deepEqual(catalog.errors, {})
  assert.deepEqual(
    catalog.entries.map((entry) => (entry as { id: string }).id),
    ['development', 'review'],
  )
  assert.equal(catalog.prompts['dsh/prompts/review.md'], 'external prompt')
}

test('fresh defaults discover two valid YAML candidates without selecting repository skills', async () => {
  const f = await directoryFixture()
  const config = normalizeConfig({ repository: f.remote, cacheRoot: f.cacheRoot }, { allowLocalRepository: true })
  const cache = new RepositoryCache({ ...f.options, ...config, selectedSkills: [] })
  assert.equal((await cache.sync()).skills.length, 0)
  assertDirectoryCatalog(cache.readCatalog()!, f.commitId)
  const parsed = await parsedCatalog(cache)
  assert.deepEqual(
    parsed.candidates.map(({ id, valid }) => [id, valid]),
    [
      ['development', true],
      ['review', true],
    ],
  )
  assert.deepEqual(
    parsed.candidates.map(({ spec }) => spec!.prompt),
    ['inline prompt', 'external prompt'],
  )
  const direct = new RepositoryCache({
    ...f.options,
    cacheRoot: path.join(f.root, 'direct-default'),
    selectedSkills: [],
  })
  await direct.sync()
  assertDirectoryCatalog(direct.readCatalog()!, f.commitId)
})

test('missing exact old default falls back to YAML without rewriting source or import identity', async () => {
  const f = await directoryFixture()
  const config = normalizeConfig(
    { repository: f.remote, cacheRoot: f.cacheRoot, presetManifestPath: legacyPath },
    { allowLocalRepository: true },
  )
  const key = sourceKey(config),
    runtimeId = repositoryRuntimeId(key, 'development')
  const cache = new RepositoryCache({ ...f.options, ...config, selectedSkills: [] })
  await cache.sync()
  assertDirectoryCatalog(cache.readCatalog()!, f.commitId)
  assert.equal(cache.presetManifestPath, legacyPath)
  assert.equal(config.presetManifestPath, legacyPath)
  assert.equal(sourceKey(config), key)
  assert.equal(repositoryRuntimeId(sourceKey(config), 'development'), runtimeId)
  // Legacy cache keys intentionally omit this old default field; new defaults must not repurpose them.
  assert.equal(
    cache.stateKey,
    digest(
      jsonBytes({
        repository: cache.repository,
        branch: cache.branch,
        manifestPath: '',
        selectionMode: 'repository',
        selectedSkills: [],
        coreSkillName: cache.coreSkillName,
      }),
    ),
  )
  assert.notEqual(
    sourceKey(normalizeConfig({ ...config, presetManifestPath: directory }, { allowLocalRepository: true })),
    key,
  )
})

test('an existing old default JSON wins over YAML, including an explicitly empty catalog', async () => {
  const f = await directoryFixture()
  await f.put(legacyPath, JSON.stringify({ schemaVersion: 1, presets: [jsonDefinition] }))
  await f.commit('JSON wins')
  const cache = new RepositoryCache({ ...f.options, presetManifestPath: legacyPath, selectedSkills: [] })
  await cache.sync()
  assert.equal(cache.readCatalog()!.manifestPath, legacyPath)
  assert.deepEqual(cache.readCatalog()!.entries, [jsonDefinition])
  assert.equal((await parsedCatalog(cache)).candidates[0]!.valid, true)
  await f.put(legacyPath, JSON.stringify({ schemaVersion: 1, presets: [] }))
  await f.commit('explicit empty JSON')
  await cache.sync()
  assert.ok(cache.readCatalog()!.manifestHash)
  assert.deepEqual(cache.readCatalog()!.entries, [])
  assert.equal(cache.isCurrentMaterialization(cache.current()!), true)
  const calls = f.calls.length
  await cache.sync()
  assert.ok(!f.calls.slice(calls).some(({ argv }) => argv[1] === 'ls-tree'))
})

test('custom JSON paths stay exact when present or absent even beside default YAML', async () => {
  const f = await directoryFixture(),
    customPath = `${directory}/custom.json`
  const config = normalizeConfig({ presetManifestPath: customPath })
  assert.equal(config.presetManifestPath, customPath)
  const cache = new RepositoryCache({ ...f.options, presetManifestPath: customPath, selectedSkills: [] })
  await cache.sync()
  assert.equal(cache.readCatalog()!.manifestPath, customPath)
  assert.equal(cache.readCatalog()!.manifestHash, null)
  assert.deepEqual(cache.readCatalog()!.entries, [])
  assert.equal(cache.isCurrentMaterialization(cache.current()!), true)
  await f.put(customPath, JSON.stringify({ schemaVersion: 1, presets: [jsonDefinition] }))
  await f.commit('custom catalog')
  await cache.sync()
  assert.equal(cache.readCatalog()!.manifestPath, customPath)
  assert.deepEqual(cache.readCatalog()!.entries, [jsonDefinition])
})

test('absent old default with no top-level YAML retains the missing-catalog semantics', async () => {
  const f = await cacheFixture()
  await f.put(`${directory}/nested/ignored.yaml`, inline)
  await f.put(`${directory}/README.md`, 'not a definition')
  await f.commit('no top-level YAML')
  const cache = new RepositoryCache({ ...f.options, presetManifestPath: legacyPath, selectedSkills: [] })
  await cache.sync()
  assert.equal(cache.readCatalog()!.manifestPath, legacyPath)
  assert.equal(cache.readCatalog()!.manifestHash, null)
  assert.deepEqual(cache.readCatalog()!.entries, [])
  assert.equal(cache.readCatalog()!.error, undefined)
})

for (const [label, bytes] of [
  ['broken JSON', '{bad'],
  ['invalid schema', '{"schemaVersion":2,"presets":[]}'],
] as const)
  test(`${label} at the old default remains a diagnostic, never a YAML fallback`, async () => {
    const f = await directoryFixture()
    await f.put(legacyPath, bytes)
    await f.commit(label)
    const cache = new RepositoryCache({ ...f.options, presetManifestPath: legacyPath, selectedSkills: [] })
    await cache.sync()
    assert.equal(cache.readCatalog()!.manifestPath, legacyPath)
    assert.ok(cache.readCatalog()!.error)
    assert.deepEqual(cache.readCatalog()!.entries, [])
  })

test('a real symlink at old default is rejected without reading the default YAML', async () => {
  const f = await directoryFixture()
  await symlink('development.yaml', path.join(f.source, legacyPath))
  await f.commit('symlink catalog')
  const cache = new RepositoryCache({ ...f.options, presetManifestPath: legacyPath, selectedSkills: [] })
  await cache.sync()
  assert.equal(cache.readCatalog()!.manifestPath, legacyPath)
  assert.match(cache.readCatalog()!.error!, /Symlink, submodule or special Git mode rejected/)
  assert.deepEqual(cache.readCatalog()!.entries, [])
})

for (const [label, blockedPath, mode, type] of [
  ['gitlink catalog', legacyPath, '160000', 'commit'],
  ['directory occupying JSON path', `${legacyPath}/child`, '100644', 'blob'],
  ['symlink ancestor', 'dsh', '120000', 'blob'],
  ['gitlink ancestor', directory, '160000', 'commit'],
  ['ordinary file ancestor', directory, '100644', 'blob'],
] as const)
  test(`${label} cannot masquerade as missing old JSON and enable fallback`, async () => {
    // A synthetic tree additionally proves blocked ancestors cannot be masked by descendants.
    const entries = new Map<string, GitEntry>([
      [`${directory}/development.yaml`, { mode: '100644', type: 'blob', bytes: Buffer.from(inline) }],
      [blockedPath, { mode, type, bytes: Buffer.from('blocked') }],
    ])
    const reads: string[] = []
    const catalog = await prepareCatalog(
      entries,
      async (entry, relative) => {
        reads.push(relative)
        return entry.bytes!
      },
      'a'.repeat(40),
      legacyPath,
      DEFAULT_LIMITS,
    )
    assert.equal(catalog.manifestPath, legacyPath)
    assert.match(catalog.error!, /Symlink, submodule or special Git mode rejected/)
    assert.deepEqual(catalog.entries, [])
    assert.deepEqual(reads, [])
  })

test('fallback YAML rejects invalid IDs, dual prompts and nonordinary prompt ancestors', async () => {
  const entries = new Map<string, GitEntry>()
  for (const [name, bytes] of [
    ['mismatch', `id: other\n${inline}`],
    ['both', `${inline}\npromptFile: dsh/prompts/review.md`],
    ['unsafe', external],
  ] as const)
    entries.set(`${directory}/${name}.yaml`, { mode: '100644', type: 'blob', bytes: Buffer.from(bytes) })
  entries.set('dsh/prompts', { mode: '120000', type: 'blob', bytes: Buffer.from('target') })
  entries.set('dsh/prompts/review.md', { mode: '100644', type: 'blob', bytes: Buffer.from('must not read') })
  const catalog = await prepareCatalog(
    entries,
    async (entry) => entry.bytes!,
    'a'.repeat(40),
    legacyPath,
    DEFAULT_LIMITS,
  )
  assert.equal(catalog.manifestPath, directory)
  assert.equal(catalog.entries.length, 3)
  assert.equal(Object.keys(catalog.errors).length, 3)
  assert.match(catalog.errors['0']!, /exactly one/)
  assert.match(catalog.errors['1']!, /match the file name/)
  assert.match(catalog.errors['2']!, /Symlink, submodule or special Git mode rejected/)
  assert.deepEqual(catalog.prompts, {})
})

async function replaceWithHistoricalEmpty(cache: RepositoryCache, snapshot: SkillSnapshot, manifestPath = legacyPath) {
  const historical = structuredClone(snapshot)
  historical.catalog = {
    commit: snapshot.commit,
    manifestPath,
    manifestHash: null,
    entries: [],
    prompts: {},
    errors: {},
  }
  historical.catalogHash = digest(jsonBytes(historical.catalog))
  // Keep the current raw engine hash to prove the missing-empty policy itself blocks the shortcut.
  historical.id = digest(
    jsonBytes({
      stateKey: historical.stateKey,
      engineHash: historical.engineHash,
      commit: historical.commit,
      manifestHash: historical.manifestHash,
      catalogHash: historical.catalogHash,
    }),
  )
  const oldRoot = path.dirname(snapshot.metadataPath),
    historicalRoot = path.join(cache.cacheRoot, 'snapshots', historical.id)
  if (oldRoot !== historicalRoot) {
    assert.equal(path.dirname(oldRoot), path.join(cache.cacheRoot, 'snapshots'))
    assert.equal(path.dirname(historicalRoot), path.dirname(oldRoot))
    await rename(oldRoot, historicalRoot)
  }
  historical.skillRoot = path.join(historicalRoot, 'skills')
  historical.metadataPath = path.join(historicalRoot, 'snapshot.json')
  assert.deepEqual(historical.skills, [])
  await chmod(historical.metadataPath, 0o644)
  await writeFile(historical.metadataPath, jsonBytes(historical))
  await chmod(historical.metadataPath, 0o444)
  const state = JSON.parse(await readFile(cache.statePath, 'utf8'))
  state.snapshotId = historical.id
  await writeFile(cache.statePath, jsonBytes(state))
  return historical
}

test('same-commit old-default empty cache is retained offline but reread on explicit sync', async () => {
  const f = await directoryFixture()
  const options = { ...f.options, presetManifestPath: legacyPath, selectedSkills: [] }
  const old = new RepositoryCache(options)
  const historical = await replaceWithHistoricalEmpty(old, await old.sync())
  const restored = new RepositoryCache(options),
    calls = f.calls.length
  assert.equal((await restored.initialize())!.id, historical.id)
  assert.equal(f.calls.length, calls)
  assert.equal(restored.status().state, 'stale')
  assert.equal(restored.isCurrentMaterialization(restored.current()!), false)
  const next = await restored.sync()
  assert.equal(next.commit, historical.commit)
  assert.notEqual(next.id, historical.id)
  assertDirectoryCatalog(restored.readCatalog()!, f.commitId)
  assert.equal(restored.status().state, 'ready')
  assert.deepEqual(restored.selectedSkills, [])
  const afterRefresh = f.calls.length
  assert.equal((await restored.sync()).id, next.id)
  assert.ok(!f.calls.slice(afterRefresh).some(({ argv }) => argv[1] === 'ls-tree'))
})

test('fallback candidates keep each preset exact and empty skill selections without full-repo defaults', async () => {
  const f = await directoryFixture()
  const source = new RepositoryCache({ ...f.options, presetManifestPath: legacyPath, selectedSkills: [] })
  await source.sync()
  const parsed = await parsedCatalog(source)
  assert.equal(parsed.candidates.length, 2)
  for (const candidate of parsed.candidates) {
    const selected = source.forSelection(candidate.spec!.skills)
    const snapshot = await selected.sync()
    assert.deepEqual(
      snapshot.skills.map(({ name }) => name),
      candidate.spec!.skills,
    )
    assert.equal(snapshot.commit, f.commitId)
    assertDirectoryCatalog(selected.readCatalog()!, f.commitId)
  }
  assert.equal((await source.forSelection([]).sync()).skills.length, 0)
  assert.equal(source.current()!.skills.length, 0)
})

async function jsonOnlyFixture() {
  const f = await cacheFixture()
  const definitions = [
    jsonDefinition,
    { id: 'json-file', name: 'JSON File', toolset: 'ptc', skills: ['sample'], promptFile: 'dsh/prompts/json.md' },
  ]
  await f.put(legacyPath, JSON.stringify({ schemaVersion: 1, presets: definitions }))
  await f.put('dsh/prompts/json.md', 'JSON external prompt')
  await f.put(`${directory}/nested/ignored.yaml`, inline)
  const commit = await f.commit('JSON-only definitions')
  return { ...f, definitions, commitId: commit }
}

test('fresh standard-directory default reads a JSON-only repository without rewriting config', async () => {
  const f = await jsonOnlyFixture()
  const config = normalizeConfig({ repository: f.remote, cacheRoot: f.cacheRoot }, { allowLocalRepository: true })
  const key = sourceKey(config)
  const cache = new RepositoryCache({ ...f.options, ...config, selectedSkills: [] })
  const snapshot = await cache.sync()
  assert.equal(snapshot.commit, f.commitId)
  assert.equal(snapshot.skills.length, 0)
  assert.equal(cache.readCatalog()!.manifestPath, legacyPath)
  assert.deepEqual(cache.readCatalog()!.entries, f.definitions)
  assert.equal(cache.readCatalog()!.prompts['dsh/prompts/json.md'], 'JSON external prompt')
  assert.deepEqual(
    (await parsedCatalog(cache)).candidates.map(({ valid }) => valid),
    [true, true],
  )
  assert.equal(config.presetManifestPath, directory)
  assert.equal(cache.presetManifestPath, directory)
  assert.equal(sourceKey(config), key)
  const direct = new RepositoryCache({
    ...f.options,
    cacheRoot: path.join(f.root, 'direct-default'),
    selectedSkills: [],
  })
  await direct.sync()
  assert.deepEqual(direct.readCatalog()!.entries, f.definitions)
})

test('standard directory prefers top-level YAML to coexisting JSON, even broken JSON', async () => {
  const f = await directoryFixture()
  await f.put(legacyPath, JSON.stringify({ schemaVersion: 1, presets: [jsonDefinition] }))
  const commit = await f.commit('both formats')
  const cache = new RepositoryCache({ ...f.options, selectedSkills: [] })
  await cache.sync()
  assertDirectoryCatalog(cache.readCatalog()!, commit)
  await f.put(legacyPath, '{bad')
  const brokenCommit = await f.commit('irrelevant broken JSON')
  await cache.sync()
  assertDirectoryCatalog(cache.readCatalog()!, brokenCommit)
  await f.put(legacyPath, JSON.stringify({ schemaVersion: 1, presets: [jsonDefinition] }))
  await f.put(`${directory}/development.yaml`, 'name: [unclosed')
  await f.commit('invalid YAML does not enable JSON fallback')
  await cache.sync()
  assert.equal(cache.readCatalog()!.manifestPath, directory)
  assert.equal(cache.readCatalog()!.entries.length, 2)
  assert.ok(cache.readCatalog()!.errors['0'])
  assert.deepEqual(
    (await parsedCatalog(cache)).candidates.map(({ valid }) => valid),
    [false, true],
  )
})

test('custom directory without YAML does not guess its catalog.json or the standard JSON', async () => {
  const f = await jsonOnlyFixture(),
    customDirectory = 'custom/presets'
  await f.put(`${customDirectory}/catalog.json`, JSON.stringify({ schemaVersion: 1, presets: [jsonDefinition] }))
  await f.commit('custom JSON beside directory')
  const cache = new RepositoryCache({ ...f.options, presetManifestPath: customDirectory, selectedSkills: [] })
  await cache.sync()
  assert.equal(cache.presetManifestPath, customDirectory)
  assert.equal(cache.readCatalog()!.manifestPath, customDirectory)
  assert.equal(cache.readCatalog()!.manifestHash, null)
  assert.deepEqual(cache.readCatalog()!.entries, [])
  assert.equal(cache.readCatalog()!.error, undefined)
  assert.equal(cache.isCurrentMaterialization(cache.current()!), true)
})

for (const format of ['YAML', 'JSON'] as const)
  test(`same-commit standard-directory empty cache must reread ${format} candidates`, async () => {
    const f = await (format === 'YAML' ? directoryFixture() : jsonOnlyFixture())
    const options = { ...f.options, presetManifestPath: directory, selectedSkills: [] }
    const old = new RepositoryCache(options)
    const historical = await replaceWithHistoricalEmpty(old, await old.sync(), directory)
    const restored = new RepositoryCache(options),
      calls = f.calls.length
    assert.equal((await restored.initialize())!.id, historical.id)
    assert.equal(f.calls.length, calls)
    assert.equal(restored.isCurrentMaterialization(restored.current()!), false)
    assert.equal(restored.status().state, 'stale')
    const next = await restored.sync()
    assert.equal(next.commit, historical.commit)
    assert.notEqual(next.id, historical.id)
    assert.equal(restored.readCatalog()!.entries.length, 2)
    assert.equal(restored.readCatalog()!.manifestPath, format === 'YAML' ? directory : legacyPath)
    assert.equal(restored.status().state, 'ready')
    assert.equal(restored.isCurrentMaterialization(next), true)
  })

for (const [label, bytes] of [
  ['broken legacy JSON', '{bad'],
  ['invalid legacy schema', '{"schemaVersion":2,"presets":[]}'],
] as const)
  test(`standard directory reports ${label} rather than a successful empty result`, async () => {
    const f = await cacheFixture()
    await f.put(legacyPath, bytes)
    await f.commit(label)
    const cache = new RepositoryCache({ ...f.options, selectedSkills: [] })
    await cache.sync()
    assert.equal(cache.readCatalog()!.manifestPath, legacyPath)
    assert.ok(cache.readCatalog()!.error)
    assert.deepEqual(cache.readCatalog()!.entries, [])
  })

for (const [label, blockedPath, mode, type] of [
  ['symlink legacy JSON', legacyPath, '120000', 'blob'],
  ['gitlink legacy JSON', legacyPath, '160000', 'commit'],
  ['directory occupying legacy JSON', `${legacyPath}/child`, '100644', 'blob'],
] as const)
  test(`standard-directory fallback rejects ${label} without blob reads`, async () => {
    const entries = new Map<string, GitEntry>([[blockedPath, { mode, type, bytes: Buffer.from('blocked') }]])
    const reads: string[] = []
    const catalog = await prepareCatalog(
      entries,
      async (entry, relative) => {
        reads.push(relative)
        return entry.bytes!
      },
      'a'.repeat(40),
      directory,
      DEFAULT_LIMITS,
    )
    assert.match(catalog.error!, /Symlink, submodule or special Git mode rejected/)
    assert.deepEqual(catalog.entries, [])
    assert.deepEqual(reads, [])
  })

test('standard-directory JSON fallback keeps a legitimate empty JSON current and reusable', async () => {
  const f = await cacheFixture()
  await f.put(legacyPath, JSON.stringify({ schemaVersion: 1, presets: [] }))
  await f.commit('empty JSON-only')
  const cache = new RepositoryCache({ ...f.options, selectedSkills: [] })
  await cache.sync()
  assert.equal(cache.readCatalog()!.manifestPath, legacyPath)
  assert.ok(cache.readCatalog()!.manifestHash)
  assert.equal(cache.isCurrentMaterialization(cache.current()!), true)
  const calls = f.calls.length
  await cache.sync()
  assert.ok(!f.calls.slice(calls).some(({ argv }) => argv[1] === 'ls-tree'))
})

async function emptySourceFixture(presetManifestPath: string) {
  const f = await cacheFixture()
  const options = { allowLocalRepository: true }
  const config = normalizeConfig({ repository: f.remote, cacheRoot: f.cacheRoot, presetManifestPath }, options)
  const source = new RepositoryCache({ ...config, run: f.run, allowLocalRepository: true })
  const base = await source.sync()
  const selected = await source.forSelection(['sample']).sync()
  const controller = new PresetSourceController({
    config,
    options,
    createCache: (value) => new RepositoryCache({ ...value, run: f.run, allowLocalRepository: true }),
  })
  await controller.initialize()
  const runtime = new PresetRuntime(controller)
  onTestFinished(async () => {
    await runtime.dispose()
    await controller.dispose()
  })
  return { ...f, config, source, base, selected, controller, runtime }
}

for (const presetManifestPath of [directory, legacyPath]) {
  test(`currently parsed empty ${presetManifestPath} stays ready across cold initialization`, async () => {
    const f = await emptySourceFixture(presetManifestPath)
    const calls = f.calls.length
    assert.deepEqual(f.source.readCatalog()!.entries, [])
    assert.equal(f.source.readCatalog()!.manifestHash, null)
    assert.equal(f.source.readCatalog()!.sourceResolutionVersion, 1)
    assert.equal(f.controller.cache!.status().state, 'ready')
    assert.equal((f.controller.cache as RepositoryCache).isCurrentMaterialization(f.controller.current()!), true)
    const cold = new RepositoryCache({ ...f.config, run: f.run, allowLocalRepository: true })
    assert.equal((await cold.initialize())!.id, f.base.id)
    assert.equal(cold.status().state, 'ready')
    assert.equal(f.calls.length, calls)
  })

  test(`empty ${presetManifestPath} validates cached exact resources twice without Git`, async () => {
    const f = await emptySourceFixture(presetManifestPath),
      calls = f.calls.length
    for (let attempt = 0; attempt < 2; attempt++) {
      await f.runtime.validateSource(f.controller.cache!, f.config, new AbortController().signal, ['sample'])
      assert.equal(f.calls.length, calls)
    }
  })

  test(`empty ${presetManifestPath} ensures a local preset exact selection twice without Git`, async () => {
    const f = await emptySourceFixture(presetManifestPath),
      calls = f.calls.length
    for (let attempt = 0; attempt < 2; attempt++) {
      const snapshot = await f.runtime.ensureForSkills(['sample'])
      assert.equal(snapshot!.id, f.selected.id)
      assert.deepEqual(
        snapshot!.skills.map(({ name }) => name),
        ['sample'],
      )
      assert.equal(f.controller.cache!.status().state, 'ready')
      assert.equal(f.calls.length, calls)
    }
    assert.equal(await f.runtime.ensureForSkills([]), null)
    assert.equal(f.calls.length, calls)
  })

  test(`legacy unmarked empty ${presetManifestPath} is reparsed only once even with no preset files`, async () => {
    const f = await cacheFixture()
    const options = { ...f.options, presetManifestPath, selectedSkills: [] }
    const source = new RepositoryCache(options)
    const old = await replaceWithHistoricalEmpty(source, await source.sync(), presetManifestPath)
    const restored = new RepositoryCache(options),
      before = f.calls.length
    assert.equal((await restored.initialize())!.id, old.id)
    assert.equal(old.catalog!.sourceResolutionVersion, undefined)
    assert.equal(restored.status().state, 'stale')
    assert.equal(f.calls.length, before)
    const checked = await restored.sync()
    assert.notEqual(checked.id, old.id)
    assert.deepEqual(checked.catalog!.entries, [])
    assert.equal(checked.catalog!.manifestHash, null)
    assert.equal(checked.catalog!.sourceResolutionVersion, 1)
    assert.equal(restored.isCurrentMaterialization(checked), true)
    const cold = new RepositoryCache(options),
      calls = f.calls.length
    assert.equal((await cold.initialize())!.id, checked.id)
    assert.equal(cold.status().state, 'ready')
    assert.equal(f.calls.length, calls)
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal((await cold.sync()).id, checked.id)
      assert.ok(!f.calls.slice(calls).some(({ argv }) => argv[1] === 'ls-tree'))
    }
  })
}

test('unknown catalog resolution versions are rejected during offline snapshot validation', async () => {
  const f = await cacheFixture(),
    options = { ...f.options, selectedSkills: [] }
  const cache = new RepositoryCache(options),
    snapshot = await cache.sync()
  const saved = JSON.parse(await readFile(snapshot.metadataPath, 'utf8'))
  saved.catalog.sourceResolutionVersion = 2
  saved.catalogHash = digest(jsonBytes(saved.catalog))
  await chmod(snapshot.metadataPath, 0o644)
  await writeFile(snapshot.metadataPath, jsonBytes(saved))
  await chmod(snapshot.metadataPath, 0o444)
  const cold = new RepositoryCache(options),
    calls = f.calls.length
  assert.equal(await cold.initialize(), null)
  assert.match(cold.status().error!.message, /Invalid snapshot catalog/)
  assert.equal(f.calls.length, calls)
})

test('fallback definitions, external prompts and selected skills all use one fetched commit', async () => {
  const f = await directoryFixture()
  let advanced = false
  const run: CommandRunner = async (argv, cwd, options) => {
    if (argv[1] === 'ls-tree' && !advanced) {
      advanced = true
      await f.put(`${directory}/development.yaml`, inline.replace('inline prompt', 'new inline prompt'))
      await f.put('dsh/prompts/review.md', 'new external prompt')
      await f.put('skills/optional/SKILL.md', skillText('optional', 'new optional skill'))
      await f.commit('advance during catalog read')
    }
    return f.run(argv, cwd, options)
  }
  const cache = new RepositoryCache({ ...f.options, presetManifestPath: legacyPath, selectedSkills: ['optional'], run })
  const first = await cache.sync()
  assert.equal(first.commit, f.commitId)
  assertDirectoryCatalog(cache.readCatalog()!, f.commitId)
  assert.equal((await parsedCatalog(cache)).candidates[0]!.spec!.prompt, 'inline prompt')
  assert.match(await readFile(first.skills[0]!.path, 'utf8'), /optional skill/)
  assert.doesNotMatch(await readFile(first.skills[0]!.path, 'utf8'), /new optional skill/)
  await cache.sync()
  assert.equal(cache.readCatalog()!.prompts['dsh/prompts/review.md'], 'new external prompt')
  assert.match(await readFile(cache.current()!.skills[0]!.path, 'utf8'), /new optional skill/)
})
