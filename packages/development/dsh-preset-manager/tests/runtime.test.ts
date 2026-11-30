import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { normalizeConfig, PresetSourceController } from '../src/config.js'
import { PresetRuntime, presetStoreDirectory } from '../src/preset-runtime.js'
import { RepositoryCache } from '../src/repository-cache.js'
import { PresetManager } from '../src/preset-manager.js'
import { FilePresetStore } from '../src/preset-store.js'
import { cacheFixture, skillText } from './helpers/cache-fixture.js'
import { join } from 'node:path'

// Real git and tarball work: the 10s unit-test bound fails on a loaded CI runner where several
// Check runs share the machine, so this file declares its own budget.
vi.setConfig({ testTimeout: 120_000 })

async function runtimeFixture() {
  const f = await cacheFixture()
  await f.put('skills/review/SKILL.md', skillText('review', 'Review body'))
  await f.put('dsh/preset-definitions/dev/prompt.md', 'Development prompt')
  const manifest = {
    schemaVersion: 1,
    presets: [
      {
        id: 'development',
        name: 'Development',
        promptFile: 'dsh/preset-definitions/dev/prompt.md',
        toolset: 'standard',
        skills: ['sample'],
      },
      { id: 'review', name: 'Review', prompt: 'Review prompt', toolset: 'ptc', skills: ['review'] },
    ],
  }
  await f.put('dsh/presets/catalog.json', JSON.stringify(manifest))
  await f.commit('preset fixture')
  const controller = new PresetSourceController({
    config: normalizeConfig(
      { repository: f.remote, cacheRoot: f.cacheRoot, autoSync: false, presetManifestPath: 'dsh/presets/catalog.json' },
      { allowLocalRepository: true },
    ),
    options: { allowLocalRepository: true },
    createCache: (config) => new RepositoryCache({ ...config, allowLocalRepository: true, run: f.run }),
  })
  await controller.initialize()
  await controller.sync({})
  const runtime = new PresetRuntime(controller)
  onTestFinished(async () => {
    await controller.dispose()
    await runtime.dispose()
  })
  return { f, controller, runtime, manifest }
}
describe('per-preset cache and same-commit catalog integration', () => {
  it('cold restore keeps prior exact resources when the new DSH candidate is invalid', async () => {
    const { f, controller, runtime } = await runtimeFixture()
    const previous = await runtime.ensureSkills(['sample'])
    await f.put('dsh/skills/sample/SKILL.md', 'broken override')
    await f.commit('invalid override')
    await controller.sync({})
    const cold = new PresetRuntime(controller)
    onTestFinished(() => cold.dispose())
    await expect(cold.ensureForSkills(['sample'])).rejects.toThrow('Invalid repository skills')
    expect(cold.currentForSkills(['sample'])?.id).toBe(previous?.id)
  })
  it('reads offline catalog and independently materializes exact named subsets; [] performs no repository operation', async () => {
    const { f, runtime, controller } = await runtimeFixture()
    const calls = f.calls.length
    const catalog = await runtime.catalog()
    expect(catalog.commit).toBe(controller.current()?.commit)
    expect(await catalog.readPrompt('dsh/preset-definitions/dev/prompt.md')).toBe('Development prompt')
    await expect(catalog.readPrompt('missing')).rejects.toThrow('unavailable')
    expect(f.calls.length).toBe(calls)
    expect(await runtime.ensureSkills([])).toBeNull()
    expect(await runtime.ensureForSkills([])).toBeNull()
    expect(runtime.currentForSkills([])).toBeNull()
    expect(f.calls.length).toBe(calls)
    const sample = await runtime.ensureSkills(['sample'], catalog.commit)
    const review = await runtime.ensureSkills(['review'], catalog.commit)
    expect(sample?.skills.map((skill) => skill.name)).toEqual(['sample'])
    expect(review?.skills.map((skill) => skill.name)).toEqual(['review'])
    expect(sample?.id).not.toBe(review?.id)
    expect(sample?.commit).toBe(review?.commit)
    expect(runtime.currentForSkills(['sample'])?.id).toBe(sample?.id)
    await runtime.cancel()
    expect(runtime.currentForSkills(['sample'])?.id).toBe(sample?.id)
    await expect(runtime.ensureSkills(['sample'], 'wrong-commit')).rejects.toThrow('generation changed')
    const directory = sample?.skills[0]?.resourceBase.path
    expect(directory).toBeDefined()
    expect(await (controller.cache as RepositoryCache).describeResource(directory!)).toMatchObject({
      name: 'sample',
      commit: catalog.commit,
    })
  }, 30000)
  it('rejects branch movement between effective catalog and selection sync and retains last-good resources', async () => {
    const { f, runtime, controller } = await runtimeFixture()
    const original = await runtime.ensureSkills(['sample'], controller.current()!.commit)
    const oldCommit = controller.current()!.commit
    await f.put('skills/sample/SKILL.md', skillText('sample', 'Original changed'))
    await f.commit('source moved')
    await expect(runtime.ensureSkills(['review'], oldCommit)).rejects.toThrow('generation changed')
    expect(runtime.currentForSkills(['review'])).toBeNull()
    expect(runtime.currentForSkills(['sample'])?.id).toBe(original?.id)
    await controller.sync({})
    const newSample = await runtime.ensureSkills(['sample'], controller.current()!.commit)
    expect(newSample?.commit).not.toBe(oldCommit)
    expect(newSample?.skills[0]?.hash).not.toBe(original?.skills[0]?.hash)
  }, 30000)
  it('keeps a requested branch pending when durable or live preset dependencies are missing, then validates a successful retry', async () => {
    const { f, runtime, controller } = await runtimeFixture()
    const old = await runtime.ensureSkills(['sample'], controller.current()!.commit)
    const leaseOwner = {}
    const retiringRuntime = new PresetRuntime(controller, leaseOwner)
    const release = retiringRuntime.retainSelection(['sample'])
    await retiringRuntime.dispose()
    const restoredRuntime = new PresetRuntime(controller, leaseOwner)
    onTestFinished(() => restoredRuntime.dispose())
    await f.git(['checkout', '-b', 'feature'])
    await f.git(['rm', '-r', 'skills/sample'])
    f.manifest.skills = [{ name: 'review', source: 'skills/review' }]
    await f.put('dsh/skills.json', JSON.stringify(f.manifest))
    await f.commit('branch missing dependency', 'feature')
    const requested = normalizeConfig({ ...controller.config, branch: 'feature' }, { allowLocalRepository: true })
    controller.config = requested
    controller.candidate = controller.createCache(requested)
    await controller.candidate.initialize()
    controller.beforeActivate = (cache, config, signal) => restoredRuntime.validateSource(cache, config, signal)
    await expect(controller.sync({})).rejects.toThrow('remains pending')
    expect(controller.pending).toBe(true)
    expect(controller.effectiveConfig.branch).toBe('master')
    expect(runtime.currentForSkills(['sample'])?.id).toBe(old?.id)
    release()
    release()
    // A durable enabled record independently blocks the change even after a live scope releases.
    controller.beforeActivate = (cache, config, signal) => runtime.validateSource(cache, config, signal, ['sample'])
    await expect(controller.sync({})).rejects.toThrow('missing skills: sample')
    await f.put('skills/sample/SKILL.md', skillText('sample', 'Original feature body'))
    await f.commit('dependency restored', 'feature')
    await controller.sync({})
    expect(controller.pending).toBe(false)
    expect(controller.effectiveConfig.branch).toBe('feature')
    expect(runtime.currentForSkills(['sample'])).toBeNull()
    const next = await runtime.ensureSkills(['sample'], controller.current()!.commit)
    expect(next?.branch).toBe('feature')
    expect(runtime.matchesEffective(next!)).toBe(true)
    expect(runtime.matchesEffective(old!)).toBe(false)
  }, 30000)
  it('validates every captured publication name even when its final live lease releases before validation', async () => {
    const { f, runtime, controller } = await runtimeFixture()
    const releaseLease = runtime.retainSelection(['sample'])
    const releasePublication = runtime.beginSourcePublication()
    releaseLease()
    await f.git(['checkout', '-b', 'missing-sample'])
    await f.git(['rm', '-r', 'skills/sample'])
    f.manifest.skills = [{ name: 'review', source: 'skills/review' }]
    await f.put('dsh/skills.json', JSON.stringify(f.manifest))
    await f.commit('sample missing after capture', 'missing-sample')
    const config = normalizeConfig({ ...controller.config, branch: 'missing-sample' }, { allowLocalRepository: true })
    const candidate = controller.createCache(config)
    await candidate.initialize()
    await candidate.sync({})
    try {
      await expect(runtime.validateSource(candidate, config, new AbortController().signal)).rejects.toThrow(
        'missing skills: sample',
      )
      expect(controller.effectiveConfig.branch).toBe('master')
      expect(() => runtime.retainSelection(['review'])).toThrow('publication in progress')
    } finally {
      releasePublication()
      await candidate.dispose()
    }
    const after = runtime.retainSelection(['review'])
    after()
  }, 30000)
  it('never falls back to an old repository collection for a same-named skill after foreign-source activation', async () => {
    const { runtime, controller } = await runtimeFixture()
    const old = await runtime.ensureSkills(['sample'], controller.current()!.commit)
    const foreign = await cacheFixture()
    await foreign.put('skills/review/SKILL.md', skillText('review', 'Foreign review'))
    await foreign.put('skills/sample/package.json', JSON.stringify({ type: 'module' }))
    await foreign.put('skills/sample/scripts/unsupported.js', 'export default 42')
    foreign.manifest.skills = [{ name: 'review', source: 'skills/review' }]
    await foreign.put('dsh/skills.json', JSON.stringify(foreign.manifest))
    await foreign.commit('foreign source')
    const config = normalizeConfig(
      {
        repository: foreign.remote,
        cacheRoot: foreign.cacheRoot,
        autoSync: false,
      },
      { allowLocalRepository: true },
    )
    const cache = new RepositoryCache({
      ...config,
      allowLocalRepository: true,
      run: foreign.run,
    })
    await cache.sync()
    const previous = controller.cache
    controller.config = config
    controller.effectiveConfig = config
    controller.cache = cache
    await previous?.dispose()
    expect(runtime.currentForSkills(['sample'])).toBeNull()
    expect(runtime.matchesEffective(old!)).toBe(false)
    await expect(runtime.ensureSkills(['sample'], controller.current()!.commit)).rejects.toThrow()
    expect(runtime.currentForSkills(['sample'])).toBeNull()
  }, 30000)
  it('restores cache-only without fetch and keeps independently copied records on disk across cache-source changes', async () => {
    const { f, runtime, controller, manifest } = await runtimeFixture()
    const registrations = new Map<string, object>()
    const registry = {
      register: async (definition: object & { id: string }) => {
        registrations.set(definition.id, definition)
        return async () => {
          registrations.delete(definition.id)
        }
      },
      resolve: async (id: string) => ({ id }),
    }
    const store = new FilePresetStore(join(f.root, 'preset-state'))
    const manager = new PresetManager({ store, registry, source: runtime })
    onTestFinished(() => manager.dispose())
    let view = await manager.initialize()
    expect(view.selectedRepositoryIds).toEqual([])
    view = await manager.copyRepository({
      expectedRevision: view.revision,
      repositoryId: 'development',
      name: 'Independent',
    })
    expect(view.localPresets[0]?.spec.prompt).toBe('Development prompt')
    const originalId = view.localPresets[0]!.id
    await f.put('dsh/preset-definitions/dev/prompt.md', 'New template prompt')
    manifest.presets.push({
      id: 'new-template',
      name: 'New',
      prompt: 'New',
      toolset: 'standard',
      skills: ['sample'],
    } as (typeof manifest.presets)[number])
    await f.put('dsh/presets/catalog.json', JSON.stringify(manifest))
    await f.commit('template changed')
    await controller.sync({})
    view = await manager.sync()
    expect(view.selectedRepositoryIds).toEqual([])
    expect(view.localPresets[0]?.spec.prompt).toBe('Development prompt')
    expect(view.localPresets[0]?.id).toBe(originalId)
    await manager.dispose()
    const nextRuntime = new PresetRuntime(controller)
    nextRuntime.restoreOnly = true
    const calls = f.calls.length
    const restored = new PresetManager({
      store: new FilePresetStore(join(f.root, 'preset-state')),
      registry,
      source: nextRuntime,
    })
    const next = await restored.initialize()
    expect(next.localPresets[0]?.spec.name).toBe('Independent')
    expect(f.calls.length).toBe(calls)
    await restored.dispose()
    await nextRuntime.dispose()
    expect(await presetStoreDirectory('profile-a', join(f.root, 'data'))).not.toBe(
      await presetStoreDirectory('profile-b', join(f.root, 'data')),
    )
  }, 30000)
})
