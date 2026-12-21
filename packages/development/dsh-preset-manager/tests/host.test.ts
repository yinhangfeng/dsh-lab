import { describe, expect, it, vi, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import type { PeerId, PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { PresetConflictError } from '../src/preset-store.js'
import { Readable } from 'node:stream'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { SubprocessHandle, SubprocessRuntime, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import * as hostPlugin from '../src/index.js'
import { PresetSourceService, PresetRepositoryService, actualHostIdentity, subprocessRun } from '../src/index.js'
import { normalizeConfig } from '../src/config.js'
import { PresetManager } from '../src/preset-manager.js'
import { emptyPresetState } from '../src/preset-store.js'
import { remoteDescriptors, parseManagerRequest, parseSyncRequest } from '../src/remote.js'
import type { CacheStatus, SkillsCache } from '../src/types.js'
import { cacheFixture } from './helpers/cache-fixture.js'
import { RepositoryCache } from '../src/repository-cache.js'
import { join } from 'node:path'
import * as AgentPlugin from '@deepseek-ai/dsh-agent'
import Loader from '@deepseek-ai/cordis-plugin-loader'

function cache(): SkillsCache {
  const status: CacheStatus = {
    state: 'unavailable',
    repository: 'git@github.com:example/dsh-presets.git',
    branch: 'master',
    cacheRoot: '/tmp/preset-host-test-not-created',
    commit: null,
    generation: null,
    lastAttempt: null,
    lastSuccess: null,
    error: null,
  }
  return {
    initialize: async () => null,
    current: () => null,
    available: () => [],
    status: () => status,
    subscribe: () => () => {},
    sync: async () => {
      throw new Error('offline fixture')
    },
    dispose: vi.fn(),
  }
}
describe('Host services and exact Remote contracts', () => {
  it('native static services publish only intended marked methods, with strict inputs and src-json outputs', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    let skills: PresetSourceService | undefined
    let presets: PresetRepositoryService | undefined
    const manager = new PresetManager({
      store: {
        read: async () => emptyPresetState(),
        transact: async () => {
          throw new Error('not used')
        },
      },
      registry: { register: async () => async () => {}, resolve: async (id) => ({ id }) },
      source: {
        catalog: async () => ({
          sourceKey: 'fixture',
          commit: '',
          manifest: null,
          availableSkills: [],
          readPrompt: async () => '',
        }),
        available: async () => [],
        ensureSkills: async () => null,
      },
    })
    await ctx.plugin({
      apply(owner: Context) {
        skills = new PresetSourceService(owner, normalizeConfig({ autoSync: false }), { createCache: cache })
        presets = new PresetRepositoryService(owner, manager)
      },
    })
    expect(skills).toBeDefined()
    expect(presets).toBeDefined()
    await skills!.controller.initialize()
    expect(remoteMethods(skills! as object).map((item) => item.method)).toEqual(['view', 'save', 'sync', 'cancel'])
    expect(remoteMethods(presets! as object).map((item) => item.method)).toEqual([
      'list',
      'setRepositorySelection',
      'createBlank',
      'copyRepository',
      'updateLocal',
      'setLocalEnabled',
      'removeLocal',
      'confirmRepositoryUpdate',
      'setExtraSkills',
      'setVariants',
    ])
    expect(await presets!.list()).toMatchObject({ revision: 0, candidates: [], localPresets: [] })
    await expect(
      presets!.confirmRepositoryUpdate({ expectedRevision: 0, repositoryId: 'sample', confirmed: true }),
    ).rejects.toMatchObject({ code: 'preset/user-confirmation-required' })
    expect((await skills!.view()).status.state).toBe('unavailable')
    expect(skills!.currentForSkills([])).toBeNull()
    await expect(skills!.ensureForSkills([])).resolves.toBeNull()
    expect(skills!.effectiveAvailable()).toEqual([])
    await skills!.dispose()
    await manager.dispose()
    expect(remoteDescriptors.map((item) => `${item.namespace}/${item.method}`)).toHaveLength(14)
    for (const descriptor of remoteDescriptors) {
      expect(descriptor.result.mode).toBe('src-json')
      for (const parameter of descriptor.parameters) expect(parameter.codec.mode).toBe('strict')
      expect(descriptor.cancellation !== undefined).toBe(descriptor.method === 'save' || descriptor.method === 'sync')
    }
  })
  it('keeps a synchronization running after the request that started it is cancelled', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    let skills: PresetSourceService | undefined
    const observed: Array<AbortSignal | undefined> = []
    await ctx.plugin({
      apply(owner: Context) {
        skills = new PresetSourceService(owner, normalizeConfig({ autoSync: false }), {
          createCache: () =>
            ({
              ...cache(),
              sync: async (options?: { signal?: AbortSignal }) => {
                observed.push(options?.signal)
                return null
              },
            }) as unknown as SkillsCache,
        })
      },
    })
    await skills!.controller.initialize()
    const request = new AbortController()
    request.abort()
    // Closing the settings panel aborts its request; the operation it started keeps going and the
    // cache is handed an internal signal that nobody cancelled.
    await expect(skills!.sync({} as Record<string, never>, request.signal)).resolves.toBeDefined()
    expect(observed).toHaveLength(1)
    expect(observed[0]?.aborted).toBe(false)
  })
  it('dispatches exact strict codecs through the real Gateway, preserving owner-only checks and CAS failures', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(TypertRegistry)
    await ctx.plugin({
      apply(owner: Context) {
        owner.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) })
      },
    })
    await ctx.plugin(TypertGatewayService, {})
    const manager = new PresetManager({
      store: {
        read: async () => emptyPresetState(),
        transact: async () => {
          throw new PresetConflictError(7)
        },
      },
      registry: { register: async () => async () => {}, resolve: async (id) => ({ id }) },
      source: {
        catalog: async () => ({
          sourceKey: 'fixture',
          commit: '',
          manifest: null,
          availableSkills: [],
          readPrompt: async () => '',
        }),
        available: async () => [],
        ensureSkills: async () => null,
      },
    })
    await ctx.plugin({
      inject: ['typert'],
      apply(owner: Context) {
        new PresetSourceService(owner, normalizeConfig({ autoSync: false }), { createCache: cache })
        new PresetRepositoryService(owner, manager)
        owner.typert.register({
          package: '@vuact/dsh-preset-manager',
          face: 'host',
          schemas: [],
          model: { services: [], events: [], objects: [] },
          invocations: remoteDescriptors,
        })
      },
    })
    await ctx.presetSource.controller.initialize()
    const signal = new AbortController().signal
    const peer: PeerScope = {
      id: 'fixture-owner' as PeerId,
      ctx,
      principal: { kind: 'owner' },
      signal,
      interactions: 'none',
      dispose: async () => {},
    }
    const invoke = (method: string, args: Record<string, unknown>, caller = peer) =>
      ctx.typertGateway.invoke({ namespace: 'presetManager', method, args, peer: caller, signal })
    await expect(invoke('list', {})).resolves.toMatchObject({ revision: 0, candidates: [] })
    await expect(invoke('createBlank', { request: { expectedRevision: 0, name: 'blank' } })).rejects.toMatchObject({
      code: 'PRESET_CAS_CONFLICT',
      details: { currentRevision: 7 },
    })
    await expect(
      invoke('createBlank', { request: { expectedRevision: 0, name: 'blank', trustAgent: true } }),
    ).rejects.toMatchObject({ code: 'gateway/input-invalid' })
    await expect(invoke('list', { extra: true })).rejects.toMatchObject({ code: 'gateway/arguments-invalid' })
    // An intentionally foreign admission with an allow policy still cannot write this owner-only namespace.
    const foreign = { ...peer, principal: { kind: 'fixture-foreign' } } as unknown as PeerScope
    await expect(invoke('list', {}, foreign)).rejects.toMatchObject({ code: 'preset/owner-required' })
    await ctx.presetSource.dispose()
    await manager.dispose()
  })
  it('executes every owner management endpoint once through the actual Gateway and keeps trust confirmation user-only', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(TypertRegistry)
    await ctx.plugin(AgentPlugin.default)
    await ctx.plugin({
      apply(owner: Context) {
        owner.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) })
      },
    })
    await ctx.plugin(TypertGatewayService, {})
    let state = emptyPresetState()
    const manager = new PresetManager({
      store: {
        read: async () => structuredClone(state),
        transact: async (revision, change) => {
          if (revision !== state.revision) throw new PresetConflictError(state.revision)
          const next = structuredClone(state)
          await change(next)
          next.revision++
          state = next
          return structuredClone(state)
        },
      },
      registry: { register: async () => async () => {}, resolve: async (id) => ({ id }) },
      source: {
        catalog: async () => ({
          sourceKey: 'fixture',
          commit: 'fixture-commit',
          manifest: {
            schemaVersion: 1,
            presets: [{ id: 'development', name: 'Dev', toolset: 'standard', prompt: 'template', skills: [] }],
          },
          availableSkills: [],
          readPrompt: async () => '',
        }),
        available: async () => [],
        ensureSkills: async () => null,
      },
    })
    await ctx.plugin({
      inject: ['typert'],
      apply(owner: Context) {
        new PresetSourceService(owner, normalizeConfig({ autoSync: false }), {
          createCache: cache,
          saveConfig: async () => {},
        })
        new PresetRepositoryService(owner, manager)
        owner.typert.register({
          package: '@vuact/dsh-preset-manager',
          face: 'host',
          schemas: [],
          model: { services: [], events: [], objects: [] },
          invocations: remoteDescriptors,
        })
      },
    })
    await ctx.presetSource.controller.initialize()
    const signal = new AbortController().signal
    const peer: PeerScope = {
      id: 'fixture-owner' as PeerId,
      ctx,
      principal: { kind: 'owner' },
      signal,
      interactions: 'none',
      dispose: async () => {},
    }
    const invoke = (method: string, request?: Record<string, unknown>) =>
      ctx.typertGateway.invoke({ namespace: 'presetManager', method, args: request ? { request } : {}, peer, signal })
    await invoke('setRepositorySelection', { expectedRevision: state.revision, ids: ['development'], confirmed: true })
    await invoke('copyRepository', { expectedRevision: state.revision, repositoryId: 'development', name: 'Copy' })
    await invoke('createBlank', { expectedRevision: state.revision, name: 'Blank' })
    const localId = state.localPresets[0]!.id
    await invoke('updateLocal', {
      expectedRevision: state.revision,
      id: localId,
      name: 'Edited',
      prompt: 'local',
      skills: [],
    })
    await invoke('setLocalEnabled', { expectedRevision: state.revision, id: localId, enabled: false, confirmed: true })
    await invoke('setLocalEnabled', { expectedRevision: state.revision, id: localId, enabled: true, confirmed: true })
    await invoke('confirmRepositoryUpdate', {
      expectedRevision: state.revision,
      repositoryId: 'development',
      confirmed: true,
    })
    await invoke('removeLocal', { expectedRevision: state.revision, id: localId, confirmed: true })
    expect(state.localPresets).toHaveLength(1)
    expect(state.versions.some((version) => version.spec.prompt === 'local')).toBe(true)
    const skillsInvoke = (method: string, args: Record<string, unknown> = {}) =>
      ctx.typertGateway.invoke({ namespace: 'presetSource', method, args, peer, signal })
    await expect(skillsInvoke('save', { config: normalizeConfig({ autoSync: false }) })).resolves.toMatchObject({
      pending: false,
    })
    await expect(skillsInvoke('cancel')).resolves.toMatchObject({ pending: false })
    await expect(skillsInvoke('sync', { request: {} })).rejects.toMatchObject({ code: 'preset/operation-failed' })
    await expect(ctx.presetSource.sync({}, AbortSignal.abort())).rejects.toThrow()
    await ctx.presetSource.dispose()
    await manager.dispose()
  })
  it('mounts the actual Host plugin, initializes offline after activation and releases its owned contributions', async () => {
    const f = await cacheFixture()
    const ctx = new Context()
    const previousData = process.env.XDG_DATA_HOME
    process.env.XDG_DATA_HOME = join(f.root, 'user-data')
    onTestFinished(async () => {
      if (previousData === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = previousData
      await ctx.fiber.dispose()
    })
    await ctx.plugin(Loader)
    await ctx.plugin(TypertRegistry)
    const fSubprocess = subprocessFixture()
    await ctx.plugin({
      apply(owner: Context) {
        owner.provide('subprocess', { resolveExecutable: fSubprocess.resolveExecutable, spawn: fSubprocess.spawn })
        owner.provide('configEditor', { edit: async () => {} })
        owner.provide('agentPresets', { register: async () => async () => {}, resolve: async (id: string) => ({ id }) })
        owner.provide('profileContext', { dir: join(f.root, 'actual-profile') })
      },
    })
    const fiber = await ctx.plugin(
      hostPlugin,
      normalizeConfig({ autoSync: false, cacheRoot: join(f.root, 'host-cache') }),
    )
    await ctx.presetManager.settled()
    expect((await ctx.presetManager.list()).selectedRepositoryIds).toEqual([])
    expect(fSubprocess.spawn).not.toHaveBeenCalled()
    expect(ctx.typert.getPackage('@vuact/dsh-preset-manager')?.model.services).toHaveLength(2)
    const cacheInstance = ctx.presetSource.controller.cache
    expect(cacheInstance).toBeInstanceOf(RepositoryCache)
    const old = cacheInstance!.current()
    expect(old).toBeNull()
    const sync = vi.spyOn(ctx.presetManager.manager, 'sync')
    const fake = {
      ...f.options,
      schemaVersion: 1,
      id: 'new-fixture-id',
      commit: 'new-fixture-commit',
      catalog: undefined,
      skills: [],
      available: [],
    }
    vi.spyOn(cacheInstance!, 'current').mockReturnValue(fake as unknown as import('../src/types.js').SkillSnapshot)
    ctx.presetSource.controller.emit()
    await ctx.presetManager.settled()
    expect(sync).toHaveBeenCalled()
    await fiber.dispose()
    expect(ctx.get('presetManager')).toBeUndefined()
    expect(ctx.typert.getPackage('@vuact/dsh-preset-manager')).toBeUndefined()
  })
  it('holds the publication gate during validation and durable source writes, without rejecting existing skill leases', async () => {
    const f = await cacheFixture(),
      ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await f.put('skills/review/SKILL.md', '---\nname: review\ndescription: Review\n---\nReview body\n')
    await f.commit('publication fixture')
    let resumeValidation!: () => void,
      validationEntered!: () => void,
      resumeWrite!: () => void,
      writeEntered!: () => void
    const validationPaused = new Promise<void>((resolve) => {
        resumeValidation = resolve
      }),
      enteredValidation = new Promise<void>((resolve) => {
        validationEntered = resolve
      })
    const writePaused = new Promise<void>((resolve) => {
        resumeWrite = resolve
      }),
      enteredWrite = new Promise<void>((resolve) => {
        writeEntered = resolve
      })
    let held = false
    const manager = new PresetManager({
      store: {
        read: async () => emptyPresetState(),
        transact: async () => {
          throw new Error('not needed')
        },
      },
      registry: { register: async () => async () => {}, resolve: async (id) => ({ id }) },
      source: {
        catalog: async () => ({
          sourceKey: 'fixture',
          commit: '',
          manifest: null,
          availableSkills: [],
          readPrompt: async () => '',
        }),
        available: async () => [],
        ensureSkills: async () => null,
      },
    })
    let skills!: PresetSourceService, presets!: PresetRepositoryService
    await ctx.plugin({
      apply(owner: Context) {
        skills = new PresetSourceService(
          owner,
          normalizeConfig(
            { repository: f.remote, cacheRoot: f.cacheRoot, autoSync: false },
            { allowLocalRepository: true },
          ),
          {
            options: { allowLocalRepository: true },
            createCache: (config) => new RepositoryCache({ ...config, allowLocalRepository: true, run: f.run }),
            store: {
              historicalRoots: [],
              read: async () => null,
              write: async () => {
                if (held) {
                  writeEntered()
                  await writePaused
                }
              },
            },
            beforeActivate: async (cache, config, signal) => {
              validationEntered()
              await validationPaused
              await skills.runtime.validateSource(cache, config, signal)
            },
          },
        )
        presets = new PresetRepositoryService(owner, manager)
      },
    })
    await skills.controller.initialize()
    await skills.controller.sync({})
    const original = skills.controller.current()!,
      releaseSample = skills.runtime.retainSelection(['sample'])
    // A different catalog path is the remaining way to request a distinct source identity, so the
    // candidate cannot reuse the current snapshot and the validation gate actually runs.
    const requested = normalizeConfig(
      { ...skills.controller.config, presetManifestPath: 'dsh/presets/catalog.json' },
      { allowLocalRepository: true },
    )
    skills.controller.config = requested
    skills.controller.candidate = skills.controller.createCache(requested)
    await skills.controller.candidate.initialize()
    held = true
    const switching = skills.controller.sync({})
    await enteredValidation
    expect(() => skills.runtime.retainSelection(['review'])).toThrow('publication in progress')
    releaseSample()
    await expect(presets.createBlank({ expectedRevision: 0, name: 'Race' })).rejects.toThrow('publication in progress')
    resumeValidation()
    await enteredWrite
    expect(skills.controller.current()?.id).toBe(original.id)
    const anotherSample = skills.runtime.retainSelection(['sample'])
    expect(() => skills.runtime.retainSelection(['review'])).toThrow('publication in progress')
    await expect(
      presets.setLocalEnabled({
        expectedRevision: 0,
        id: 'preset-local-11111111-1111-4111-8111-111111111111',
        enabled: true,
        confirmed: true,
      }),
    ).rejects.toThrow('publication in progress')
    await expect(skills.runtime.ensureSkills(['sample'])).rejects.toThrow('publication in progress')
    resumeWrite()
    await switching
    expect(skills.controller.pending).toBe(false)
    const reviewLease = skills.runtime.retainSelection(['review'])
    reviewLease()
    anotherSample()
    releaseSample()
    // A mutation admitted before validation prevents publication instead of racing a stale durable read.
    const releaseMutation = skills.runtime.beginMutation()
    await expect(skills.controller.start(skills.controller.cache!, true)).rejects.toThrow('Preset changes')
    releaseMutation()
    releaseMutation()
    await skills.dispose()
    await manager.dispose()
  }, 30000)
  it('validates all mutation shapes without hidden trust, plugins or profile overrides', () => {
    const id = 'preset-local-11111111-1111-4111-8111-111111111111'
    const requests = {
      setRepositorySelection: { expectedRevision: 1, ids: ['development'], confirmed: true },
      createBlank: {
        expectedRevision: 1,
        name: 'Blank',
        skills: [],
        variants: { standard: true, ptc: false, opsPtc: false },
      },
      copyRepository: {
        expectedRevision: 1,
        repositoryId: 'development',
        name: 'Copy',
        description: '',
        prompt: '',
        skills: [],
        variants: { standard: true, ptc: false, opsPtc: false },
      },
      updateLocal: {
        expectedRevision: 1,
        id,
        name: 'Changed',
        description: '',
        prompt: '',
        skills: ['sample'],
        variants: { standard: true, ptc: false, opsPtc: false },
      },
      setLocalEnabled: { expectedRevision: 1, id, enabled: false, confirmed: true },
      removeLocal: { expectedRevision: 1, id, confirmed: true },
      confirmRepositoryUpdate: { expectedRevision: 1, repositoryId: 'development', confirmed: true },
    }
    for (const [method, request] of Object.entries(requests)) {
      const name = method as keyof typeof requests
      expect(parseManagerRequest(name, request)).toEqual(request)
      expect(() => parseManagerRequest(name, { ...request, trustAgent: true })).toThrow()
      expect(() => parseManagerRequest(name, { ...request, expectedRevision: -1 })).toThrow()
    }
    expect(() => parseManagerRequest('createBlank', { expectedRevision: 0, name: 'A', plugins: [] })).toThrow()
    expect(
      parseManagerRequest('createBlank', {
        expectedRevision: 0,
        name: 'A',
        variants: { standard: true, ptc: false },
      }),
    ).toEqual({ expectedRevision: 0, name: 'A', variants: { standard: true, ptc: false, opsPtc: false } })
    expect(() =>
      parseManagerRequest('createBlank', {
        expectedRevision: 0,
        name: 'A',
        variants: { standard: false, ptc: false, opsPtc: false },
      }),
    ).toThrow()
    expect(() =>
      parseManagerRequest('updateLocal', {
        expectedRevision: 0,
        id,
        name: 'A',
        variants: { standard: true, ptc: false, extra: true },
      }),
    ).toThrow()
    expect(() =>
      parseManagerRequest('setRepositorySelection', { expectedRevision: 0, ids: ['a', 'a'], confirmed: true }),
    ).toThrow()
    expect(() =>
      parseManagerRequest('removeLocal', { expectedRevision: 0, id: '../profile', confirmed: true }),
    ).toThrow()
    expect(() =>
      parseManagerRequest('setLocalEnabled', { expectedRevision: 0, id, enabled: 'false', confirmed: true }),
    ).toThrow()
    expect(() => parseManagerRequest('createBlank', { expectedRevision: 0, name: 'A', prompt: 42 })).toThrow()
    expect(parseSyncRequest({})).toEqual({})
    expect(() => parseSyncRequest({ force: true })).toThrow()
    expect(() => parseSyncRequest(null)).toThrow()
  })
  it('uses actual profileContext over inherited environment without loading a real profile', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin({
      apply(owner: Context) {
        owner.provide('profileContext', { dir: '/fixture/actual-profile' })
      },
    })
    await ctx.plugin({
      inject: ['profileContext'],
      apply(owner: Context) {
        expect(actualHostIdentity(owner)).toBe('/fixture/actual-profile#preset-source')
      },
    })
  })
})
function subprocessFixture(output = Buffer.from([0xff, 0x00, 0x61]), failure?: Error) {
  const terminate = vi.fn()
  const waitForExit = vi.fn(async () => true)
  const handle: SubprocessHandle = {
    stdin: undefined,
    stdout: Readable.from([output]),
    stderr: Readable.from([Buffer.from('safe')]),
    control: undefined,
    collected: {},
    done: failure ? Promise.reject(failure) : Promise.resolve({ exitCode: 0, signal: null }),
    terminate,
    waitForExit,
  }
  const spawn = vi.fn((_spec: SubprocessSpawnSpec) => handle)
  const resolveExecutable = vi.fn(async () => '/fixture/git')
  const subprocess: Pick<SubprocessRuntime, 'spawn' | 'resolveExecutable'> = { spawn, resolveExecutable }
  return { run: subprocessRun(subprocess as SubprocessRuntime), spawn, resolveExecutable, terminate, waitForExit }
}
describe('native subprocess byte adapter', () => {
  it('preserves non-UTF8 Git blob bytes and explicit no-shell args', async () => {
    const f = subprocessFixture()
    const result = await f.run(['git', 'show', 'commit:path'], '/fixture/cwd', {
      env: { SAFE: 'value', OMIT: undefined, SECRET_TOKEN: 'never-forward', DSH_HOME: 'inherited-wrong' },
    })
    expect(result).toMatchObject({ stdout: Buffer.from([0xff, 0x00, 0x61]), stderr: Buffer.from('safe'), exitCode: 0 })
    expect(f.resolveExecutable).toHaveBeenCalledWith('git', { SAFE: 'value' }, undefined)
    expect(f.spawn.mock.calls[0]?.[0]?.env).toEqual({ SAFE: 'value', OMIT: undefined })
    expect(f.spawn.mock.calls[0]?.[0]).toMatchObject({
      argv: ['/fixture/git', 'show', 'commit:path'],
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    })
  })
  it('preserves only controlled Git config key entries through the native runtime credential scrub', async () => {
    const f = await cacheFixture(),
      ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(LocalSubprocessRuntime)
    const result = await subprocessRun(ctx.subprocess)(['git', 'rev-parse', '--is-inside-work-tree'], f.source, {
      env: {
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'core.hooksPath',
        GIT_CONFIG_VALUE_0: '/dev/null',
        GIT_CONFIG_KEY_1: 'protocol.ext.allow',
        GIT_CONFIG_VALUE_1: 'never',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      },
    })
    expect(result).toMatchObject({ exitCode: 0, stdout: Buffer.from('true\n') })
    const mock = subprocessFixture()
    await mock.run(['git'], f.source, {
      env: { GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_KEY_1: 'credential.helper', API_KEY: 'not-forwarded' },
    })
    expect(mock.spawn.mock.calls[0]?.[0]?.env).toEqual({ GIT_CONFIG_KEY_0: 'core.hooksPath' })
  }, 30000)
  it('terminates and observes quiescence on output overflow or process failure', async () => {
    const overflow = subprocessFixture(Buffer.from('0123456789'))
    await expect(overflow.run(['git'], '/fixture', { maxBytes: 2 })).rejects.toThrow('output limit')
    expect(overflow.terminate).toHaveBeenCalled()
    expect(overflow.waitForExit).toHaveBeenCalled()
    const failed = subprocessFixture(Buffer.from('a'), new Error('fixture spawn failed'))
    await expect(failed.run(['git'], '/fixture')).rejects.toThrow('fixture spawn failed')
    expect(failed.waitForExit).toHaveBeenCalled()
    const unobserved = subprocessFixture(Buffer.from('a'), new Error('command failure'))
    unobserved.waitForExit.mockResolvedValueOnce(false)
    await expect(unobserved.run(['git'], '/fixture')).rejects.toThrow('shutdown bound')
    const observationFailure = subprocessFixture(Buffer.from('a'), new Error('command failure'))
    observationFailure.waitForExit.mockRejectedValueOnce(new Error('observation failure'))
    await expect(observationFailure.run(['git'], '/fixture')).rejects.toThrow('shutdown bound')
  })
  it('refuses empty commands and pre-aborted work before executable lookup', async () => {
    const f = subprocessFixture()
    await expect(f.run([], '/fixture')).rejects.toThrow('empty')
    const controller = new AbortController()
    controller.abort()
    await expect(f.run(['git'], '/fixture', { signal: controller.signal })).rejects.toThrow()
    expect(f.resolveExecutable).not.toHaveBeenCalled()
  })
})
