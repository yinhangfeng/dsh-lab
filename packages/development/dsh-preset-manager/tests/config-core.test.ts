import assert from 'node:assert/strict'
import { onTestFinished, test } from 'vitest'
import { readFile, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  defaultCacheRoot,
  createConfigSchema,
  normalizeConfig,
  normalizeRepository,
  sourceKey,
  hostStatePath,
  EffectiveConfigStore,
  PresetSourceController,
} from '../src/config.js'
import { RepositoryCache } from '../src/repository-cache.js'
import type {
  CacheListener,
  CacheStatus,
  EffectiveStore,
  PresetSourceConfig,
  SkillsCache,
  SkillSnapshot,
  TimerHandle,
} from '../src/types.js'
import { cacheFixture } from './helpers/cache-fixture.js'

function snapshot(config: PresetSourceConfig): SkillSnapshot {
  return {
    schemaVersion: 1,
    id: `generation-${config.branch}`,
    repository: config.repository,
    branch: config.branch,
    commit: `commit-${config.branch}`,
    skills: [],
    available: [],
    skillRoot: '/fixture/skills',
    metadataPath: '/fixture/snapshot.json',
    engineHash: '',
    stateKey: '',
    manifestHash: '',
    createdAt: '',
  }
}
function fakeFactory({
  initial = false,
  fail = false,
  gate,
}: { initial?: boolean; fail?: boolean; gate?: (signal?: AbortSignal) => Promise<void> } = {}) {
  const caches: (SkillsCache & { calls: number; disposed: boolean; config: PresetSourceConfig })[] = []
  const create = (config: PresetSourceConfig) => {
    const listeners = new Set<CacheListener>()
    let current = initial ? snapshot(config) : null
    const status = (): CacheStatus => ({
      state: current ? 'ready' : 'unavailable',
      repository: config.repository,
      branch: config.branch,
      cacheRoot: config.cacheRoot,
      lastAttempt: null,
      lastSuccess: null,
      generation: current?.id ?? null,
      commit: current?.commit ?? null,
      error: null,
    })
    const cache: SkillsCache & { calls: number; disposed: boolean; config: PresetSourceConfig } = {
      config,
      calls: 0,
      disposed: false,
      initialize: async () => null,
      current: () => current,
      status,
      available: () => [],
      subscribe: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      sync: async ({ signal } = {}) => {
        cache.calls++
        await gate?.(signal)
        if (fail) throw new Error('fixture unavailable')
        signal?.throwIfAborted()
        current = snapshot(config)
        for (const listener of listeners) listener(current, status())
        return current
      },
      dispose: () => {
        cache.disposed = true
      },
    }
    caches.push(cache)
    return cache
  }
  return { create, caches }
}
function memoryStore(effective: PresetSourceConfig | null = null) {
  const store: EffectiveStore & { value: PresetSourceConfig | null } = {
    value: effective,
    historicalRoots: [],
    read: async () => store.value,
    write: async (value, roots = []) => {
      store.value = value
      store.historicalRoots = roots
    },
  }
  return store
}
test('legacy selection configuration loads without selecting a manifest default', () => {
  const input = { selectionMode: 'repository', selectedSkills: ['sample'] }
  const config = normalizeConfig(input)
  assert.deepEqual(createConfigSchema()(input as never), config)
  assert.equal(config.manifestPath, '')
  assert.ok(!('selectedSkills' in config))
  assert.ok(!('selectionMode' in config))
  assert.equal(normalizeConfig({ manifestPath: 'dsh/skills.json' }).manifestPath, 'dsh/skills.json')
})

test('defaults include the preset directory and the source key covers it', () => {
  const config = normalizeConfig()
  assert.equal(config.branch, 'master')
  assert.equal(config.presetManifestPath, 'dsh/presets')
  assert.deepEqual(createConfigSchema()({} as never), config)
  const legacy = normalizeConfig({ presetManifestPath: 'dsh/presets/catalog.json' })
  assert.equal(legacy.presetManifestPath, 'dsh/presets/catalog.json')
  assert.notEqual(sourceKey(legacy), sourceKey(config))
  assert.equal(config.autoSync, true)
  assert.equal(config.checkIntervalMinutes, 240)
  assert.equal(defaultCacheRoot({ XDG_DATA_HOME: '/fixture/data' }, '/fixture/home'), '/fixture/data/preset-manager')
  assert.equal(defaultCacheRoot({}, '/fixture/home'), '/fixture/home/.local/share/preset-manager')
  assert.equal(sourceKey(config), sourceKey({ ...config, autoSync: false }))
  assert.notEqual(sourceKey(config), sourceKey({ ...config, presetManifestPath: 'other/catalog.json' }))
  assert.equal(config.repository, 'git@github.com:your-org/dsh-presets.git')
  assert.equal(createConfigSchema()({ repository: '' } as never).repository, '')
  assert.equal(normalizeRepository('git@GIT.EXAMPLE.COM:acme/presets.git'), 'git@git.example.com:acme/presets.git')
  assert.notEqual(hostStatePath('profile-a'), hostStatePath('profile-b'))
})
test('unconfigured source stays offline and rejects manual synchronization before running Git', async () => {
  const f = await cacheFixture()
  let calls = 0
  const timers: (() => void)[] = []
  const config = normalizeConfig({ repository: '', cacheRoot: f.cacheRoot })
  const controller = new PresetSourceController({
    config,
    createCache: (value) =>
      new RepositoryCache({
        ...value,
        run: async () => {
          calls++
          throw new Error('Unexpected repository command')
        },
      }),
    setTimer: (callback) => timers.push(callback),
  })
  onTestFinished(() => controller.dispose())
  await controller.initialize()
  assert.equal(await controller.ensure(), null)
  assert.equal(calls, 0)
  assert.equal(timers.length, 0)
  assert.equal((await controller.view()).config.repository, '')
  await assert.rejects(controller.sync({}), /repository.*required/i)
  assert.equal(calls, 0)
  assert.equal(timers.length, 0)
  assert.equal((await controller.view()).status.nextCheck, null)
  assert.equal(controller.current(), null)
})

test('a configured source can activate after an unconfigured startup', async () => {
  const f = await cacheFixture()
  const store = memoryStore()
  const createCache = (value: PresetSourceConfig) =>
    new RepositoryCache({ ...value, allowLocalRepository: true, run: f.run })
  let saved!: PresetSourceConfig
  const options = { allowLocalRepository: true }
  const controller = new PresetSourceController({
    config: { repository: '', cacheRoot: f.cacheRoot },
    createCache,
    store,
    options,
    saveConfig: async (value) => {
      saved = value
    },
  })
  onTestFinished(() => controller.dispose())
  await controller.initialize()
  await controller.save({ ...controller.config, repository: f.remote })
  const restarted = new PresetSourceController({ config: saved, createCache, store, options })
  onTestFinished(() => restarted.dispose())
  await restarted.initialize()
  assert.equal(restarted.pending, true)
  assert.equal(await restarted.ensure(), null)
  assert.equal(f.calls.length, 0)
  const view = await restarted.sync({})
  assert.equal(view.pending, false)
  assert.equal(view.effectiveConfig.repository, saved.repository)
  assert.equal(restarted.current()!.repository, saved.repository)
})

test('legacy example source inherits the default and keeps the effective source on sync failure', async () => {
  const config = normalizeConfig({ repository: 'git@github.com:your-org/dsh-presets.git' })
  assert.equal(config.repository, normalizeConfig().repository)
  assert.deepEqual(createConfigSchema()({ repository: 'git@github.com:your-org/dsh-presets.git' } as never), config)
  const effective = normalizeConfig({ repository: 'git@git.example.com:acme/presets.git', autoSync: false })
  const store = memoryStore(effective)
  const fake = fakeFactory({ initial: true })
  const controller = new PresetSourceController({ config, store, createCache: fake.create })
  onTestFinished(() => controller.dispose())
  await controller.initialize()
  assert.equal(controller.pending, true)
  assert.equal(fake.caches[1]!.config.repository, config.repository)
  fake.caches[1]!.sync = async () => {
    throw new Error('fixture unavailable')
  }
  await assert.rejects(controller.sync({}), /fixture unavailable/)
  assert.equal(controller.current()!.repository, effective.repository)
  assert.deepEqual(store.value, effective)
  assert.equal(fake.caches[0]!.disposed, false)
})

test('config rejects unsafe URL, branch, manifest, preset path and untyped settings', () => {
  for (const repository of [
    'https://user:secret@host/repo.git',
    'https://user@host/repo.git',
    'ssh://other@host/repo.git',
    '-option',
    '/local/repo',
    'file:///repo',
    'ext::sh',
    'https://host/repo.git?secret=x',
    'git@host:../repo',
    'ssh://git@host/a%2f../repo',
  ])
    assert.throws(() => normalizeConfig({ repository }))
  for (const branch of ['-foo', 'a..b', 'a.lock', 'a//b', 'a@{b', '@', 'a b', '.hidden', 'a\\b'])
    assert.throws(() => normalizeConfig({ branch }))
  for (const manifestPath of ['../data.json', '/data.json', 'a\\b.json', 'a/./b.json', 'a.yml']) {
    assert.throws(() => normalizeConfig({ manifestPath }))
  }
  // The preset path names one JSON catalog or a directory of YAML definitions, so only the
  // unsafe shapes are rejected; `a.yml` stays valid here while it is still invalid for skills.
  for (const presetManifestPath of ['../data.json', '/data.json', 'a\\b.json', 'a/./b.json'])
    assert.throws(() => normalizeConfig({ presetManifestPath }))
  assert.equal(normalizeConfig({ presetManifestPath: 'a.yml' }).presetManifestPath, 'a.yml')
  assert.equal(normalizeConfig({ presetManifestPath: 'dsh/presets' }).presetManifestPath, 'dsh/presets')
  // A trailing slash is the explicit directory form and never reaches the repository path.
  assert.equal(normalizeConfig({ presetManifestPath: 'dsh/presets/' }).presetManifestPath, 'dsh/presets')
  for (const input of [
    { cacheRoot: '/' },
    { cacheRoot: 'relative' },
    { autoSync: 'yes' },
    { checkIntervalMinutes: 0 },
    { checkIntervalMinutes: 1.5 },
    { selectedSkills: ['../skill'] },
    { unknown: true },
    [],
  ])
    assert.throws(() => normalizeConfig(input))
})
test('browse and autoSync-off ensure remain offline', async () => {
  const fake = fakeFactory()
  const timers: (() => void)[] = []
  const controller = new PresetSourceController({
    config: { autoSync: false },
    createCache: fake.create,
    setTimer: (callback) => timers.push(callback),
  })
  onTestFinished(() => controller.dispose())
  await controller.initialize()
  await controller.view()
  await controller.ensure()
  assert.equal(fake.caches[0]!.calls, 0)
  assert.equal(timers.length, 0)
  await controller.sync({})
  assert.equal(fake.caches[0]!.calls, 1)
  assert.equal(timers.length, 0)
})
test('first use coalesces work, arms disposable timer, failed attempts cool down', async () => {
  let release!: () => void
  const fake = fakeFactory({
    gate: async () =>
      new Promise<void>((resolve) => {
        release = resolve
      }),
  })
  const timers = new Map<TimerHandle, () => void>()
  let id = 0
  const controller = new PresetSourceController({
    config: { repository: 'git@git.example.com:acme/presets.git' },
    createCache: fake.create,
    now: () => 100000,
    setTimer: (callback) => {
      timers.set(++id, callback)
      return id
    },
    clearTimer: (timer) => {
      timers.delete(timer)
    },
  })
  onTestFinished(() => controller.dispose())
  await controller.initialize()
  const first = controller.ensure(),
    second = controller.ensure()
  await Promise.resolve()
  release()
  assert.equal((await first)!.id, (await second)!.id)
  assert.equal(fake.caches[0]!.calls, 1)
  assert.equal(timers.size, 1)
  await controller.ensure()
  assert.equal(fake.caches[0]!.calls, 1)
  await controller.dispose()
  assert.equal(timers.size, 0)
  const failure = fakeFactory({ fail: true })
  const failed = new PresetSourceController({
    config: { repository: 'git@git.example.com:acme/presets.git' },
    createCache: failure.create,
    now: () => 100000,
  })
  onTestFinished(() => failed.dispose())
  await failed.initialize()
  assert.equal(await failed.ensure(), null)
  await failed.ensure()
  assert.equal(failure.caches[0]!.calls, 1)
})
test('requested source is pending through failure and activated only after effective persistence', async () => {
  const old = normalizeConfig(),
    next = normalizeConfig({ branch: 'feature' })
  const store = memoryStore(old),
    fake = fakeFactory({ initial: true })
  const controller = new PresetSourceController({ config: next, createCache: fake.create, store })
  onTestFinished(() => controller.dispose())
  await controller.initialize()
  assert.equal(controller.pending, true)
  assert.equal(controller.current()!.branch, 'master')
  fake.caches[1]!.sync = async () => {
    throw new Error('branch unavailable')
  }
  await assert.rejects(controller.sync({}), /branch unavailable/)
  assert.equal(store.value!.branch, 'master')
  fake.caches[1]!.sync = async () => snapshot(next)
  await controller.sync({})
  assert.equal(controller.pending, false)
  assert.equal(store.value!.branch, 'feature')
  assert.equal(fake.caches[0]!.disposed, true)
})
test('source activation guard rejects missing demands before publishing effective state and supports retry', async () => {
  const old = normalizeConfig(),
    next = normalizeConfig({ branch: 'candidate', cacheRoot: '/candidate-root' })
  const store = memoryStore(old),
    fake = fakeFactory({ initial: true })
  let allowed = false,
    validations = 0
  const controller: PresetSourceController = new PresetSourceController({
    config: next,
    createCache: fake.create,
    store,
    beforeActivate: async (cache, config, signal): Promise<void> => {
      validations++
      signal.throwIfAborted()
      assert.equal(cache, fake.caches[1])
      assert.equal(config.branch, 'candidate')
      assert.equal(cache.current()!.branch, 'candidate')
      assert.equal(controller.current()!.branch, 'master')
      assert.equal(store.value!.branch, 'master')
      if (!allowed) throw new Error('Missing enabled preset skills: required')
    },
  })
  onTestFinished(() => controller.dispose())
  await controller.initialize()
  await assert.rejects(controller.sync({}), /Missing enabled preset/)
  assert.equal(controller.pending, true)
  assert.equal(controller.effectiveConfig.branch, 'master')
  assert.equal(store.value!.branch, 'master')
  assert.equal(fake.caches[0]!.disposed, false)
  assert.equal(controller.candidate, fake.caches[1])
  assert.equal(controller.historicalRoots.has(next.cacheRoot), false)
  await controller.refreshEffective()
  assert.equal(validations, 1)
  allowed = true
  await controller.sync({})
  assert.equal(validations, 2)
  assert.equal(controller.pending, false)
  assert.equal(store.value!.branch, 'candidate')
  assert.equal(fake.caches[0]!.disposed, true)
})
test('cancellation after an activation guard settles retains the previous source and pointer', async () => {
  const old = normalizeConfig(),
    next = normalizeConfig({ branch: 'candidate' }),
    store = memoryStore(old),
    fake = fakeFactory({ initial: true })
  const abort = new AbortController()
  let observed!: AbortSignal
  const controller = new PresetSourceController({
    config: next,
    createCache: fake.create,
    store,
    beforeActivate: async (_cache, _config, signal) => {
      observed = signal
      abort.abort(new Error('Guard cancelled'))
    },
  })
  onTestFinished(() => controller.dispose())
  await controller.initialize()
  await assert.rejects(controller.sync({}, abort.signal), /Guard cancelled/)
  assert.equal(observed.aborted, true)
  assert.equal(controller.pending, true)
  assert.equal(controller.current()!.branch, 'master')
  assert.equal(store.value!.branch, 'master')
  assert.equal(fake.caches[0]!.disposed, false)
})
test('activation publication lease remains held through persistence and old cache disposal, then releases once', async () => {
  const old = normalizeConfig(),
    next = normalizeConfig({ branch: 'candidate' }),
    store = memoryStore(old),
    fake = fakeFactory({ initial: true })
  let locked = false,
    released = 0,
    finishStore!: () => void,
    enteredStore!: () => void,
    finishDispose!: () => void,
    enteredDispose!: () => void
  const atStore = new Promise<void>((resolve) => {
      enteredStore = resolve
    }),
    atDispose = new Promise<void>((resolve) => {
      enteredDispose = resolve
    })
  store.write = async (value) => {
    assert.equal(locked, true)
    enteredStore()
    await new Promise<void>((resolve) => {
      finishStore = resolve
    })
    store.value = value
  }
  const controller = new PresetSourceController({
    config: next,
    createCache: fake.create,
    store,
    beforeActivate: async () => {
      locked = true
      return () => {
        locked = false
        released++
      }
    },
  })
  onTestFinished(() => controller.dispose())
  await controller.initialize()
  fake.caches[0]!.dispose = async () => {
    assert.equal(locked, true)
    enteredDispose()
    await new Promise<void>((resolve) => {
      finishDispose = resolve
    })
    fake.caches[0]!.disposed = true
  }
  const pending = controller.sync({})
  await atStore
  assert.equal(controller.pending, true)
  assert.equal(locked, true)
  assert.equal(released, 0)
  finishStore()
  await atDispose
  assert.equal(controller.pending, false)
  assert.equal(locked, true)
  assert.equal(released, 0)
  finishDispose()
  await pending
  assert.equal(locked, false)
  assert.equal(released, 1)
  assert.equal(controller.operation, null)
})
test('activation publication lease releases exactly once on persistence failure and guard cancellation', async () => {
  for (const failure of ['persistence', 'cancel'] as const) {
    const old = normalizeConfig(),
      next = normalizeConfig({ branch: 'candidate' }),
      store = memoryStore(old),
      fake = fakeFactory({ initial: true })
    let released = 0
    const abort = new AbortController()
    if (failure === 'persistence')
      store.write = async () => {
        throw new Error('Persistence refused')
      }
    const controller = new PresetSourceController({
      config: next,
      createCache: fake.create,
      store,
      beforeActivate: async () => {
        if (failure === 'cancel') abort.abort(new Error('Lease cancelled'))
        return () => {
          released++
        }
      },
    })
    onTestFinished(() => controller.dispose())
    await controller.initialize()
    await assert.rejects(controller.sync({}, abort.signal), /Persistence refused|Lease cancelled/)
    assert.equal(released, 1)
    assert.equal(controller.operation, null)
    assert.equal(controller.pending, true)
    assert.equal(store.value!.branch, 'master')
    assert.equal(fake.caches[0]!.disposed, false)
  }
})
test('activation lease cleanup failure still clears owned operation state', async () => {
  const old = normalizeConfig(),
    next = normalizeConfig({ branch: 'candidate' }),
    store = memoryStore(old),
    fake = fakeFactory({ initial: true })
  const controller = new PresetSourceController({
    config: next,
    createCache: fake.create,
    store,
    beforeActivate: async () => () => {
      throw new Error('Lease cleanup failed')
    },
  })
  onTestFinished(() => controller.dispose())
  await controller.initialize()
  await assert.rejects(controller.sync({}), /Lease cleanup failed/)
  assert.equal(controller.operation, null)
  assert.equal(controller.pending, false)
})
test('reused cache persists effective identity before native config reload; save owner failures preserve it', async () => {
  const fake = fakeFactory({ initial: true }),
    store = memoryStore()
  const controller = new PresetSourceController({
    createCache: fake.create,
    store,
    saveConfig: async () => {
      assert.equal(store.value!.branch, 'master')
    },
  })
  onTestFinished(() => controller.dispose())
  await controller.initialize()
  assert.equal(store.value!.branch, 'master')
  assert.equal(store.historicalRoots.length, 1)
  const saved = await controller.save({ branch: 'next' })
  assert.equal(saved.pending, true)
  controller.saveConfig = async () => {
    throw new Error('higher layer override')
  }
  await assert.rejects(controller.save({ branch: 'blocked' }), /higher layer/)
  const restarted = new PresetSourceController({ config: { branch: 'next' }, createCache: fake.create, store })
  onTestFinished(() => restarted.dispose())
  await restarted.initialize()
  assert.equal(restarted.pending, true)
  assert.equal(restarted.effectiveConfig.branch, 'master')
})
test('cancel and disposal await work and remove timer', async () => {
  const fake = fakeFactory({
    gate: (signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      }),
  })
  const controller = new PresetSourceController({ createCache: fake.create })
  onTestFinished(() => controller.dispose())
  await controller.initialize()
  const running = controller.sync({})
  const rejection = assert.rejects(running, /cancelled/)
  await controller.cancel()
  await rejection
  assert.equal((await controller.view()).status.operation, null)
  await assert.rejects(controller.sync({ injected: true }), /empty object/)
  await controller.dispose()
  assert.equal(await controller.ensure(), null)
})
test('real Git/controller browse stays offline and historical roots survive source root switch', async () => {
  const f = await cacheFixture(),
    state = path.join(f.root, 'host-state/state/hosts/effective.json')
  const options = { allowLocalRepository: true }
  const config = normalizeConfig({ repository: f.remote, cacheRoot: f.cacheRoot, autoSync: false }, options)
  const createCache = (value: PresetSourceConfig) =>
    new RepositoryCache({ ...value, run: f.run, allowLocalRepository: true })
  const store = new EffectiveConfigStore(state, options),
    first = new PresetSourceController({ config, createCache, options, store })
  onTestFinished(() => first.dispose())
  await first.initialize()
  await first.view()
  assert.equal(f.calls.length, 0)
  await first.sync({})
  assert.equal(first.current()!.skills.length, 0)
  assert.equal(first.current()!.available[0]!.name, 'sample')
  await first.dispose()
  const next = { ...config, cacheRoot: path.join(f.root, 'next-cache') },
    second = new PresetSourceController({
      config: next,
      createCache,
      options,
      store: new EffectiveConfigStore(state, options),
    })
  onTestFinished(() => second.dispose())
  await second.initialize()
  assert.equal(second.pending, true)
  await second.sync({})
  const restored = new EffectiveConfigStore(state, options)
  await restored.read()
  assert.deepEqual(new Set(restored.historicalRoots), new Set([config.cacheRoot, next.cacheRoot]))
  assert.match(await readFile(state, 'utf8'), /next-cache/)
  await writeFile(state, JSON.stringify({ schemaVersion: 1, effectiveConfig: next, historicalRoots: ['relative'] }))
  await assert.rejects(restored.read(), /cacheRoot/)
})
test('effective store canonicalizes the anchor but rejects links below it', async () => {
  const f = await cacheFixture(),
    target = path.join(f.root, 'state/hosts/effective.json'),
    store = new EffectiveConfigStore(target)
  assert.equal(await store.read(), null)
  await store.write(normalizeConfig())
  assert.deepEqual(await new EffectiveConfigStore(target).read(), normalizeConfig())
  const link = path.join(f.root, 'escape')
  await symlink(path.join(f.root, 'state'), link)
  await assert.rejects(
    new EffectiveConfigStore(path.join(link, 'hosts/effective.json'), { anchor: f.root }).write(normalizeConfig()),
    /ordinary directory/,
  )
})
