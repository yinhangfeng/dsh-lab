import { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService, Remote, RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { SENSITIVE_ENV_PATTERN } from '@deepseek-ai/dsh-subprocess'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { createRequire } from 'node:module'
import type { Readable } from 'node:stream'
import {
  createConfigSchema,
  normalizeConfig,
  EffectiveConfigStore,
  hostStatePath,
  PresetSourceController,
  defaultCacheRoot,
} from './config.js'
import { RepositoryCache, describeResource } from './repository-cache.js'
import { PresetManager } from './preset-manager.js'
import { FilePresetStore, PresetConflictError } from './preset-store.js'
import { PresetRuntime, nativePresetRegistry, presetStoreDirectory } from './preset-runtime.js'
import { PACKAGE, remoteDescriptors, remoteSignature } from './remote.js'
import type { ManagerRequest } from './remote.js'
import type {
  CacheListener,
  CommandRunner,
  ControllerOptions,
  SkillSnapshot,
  SkillsView,
  PresetSourceConfig,
} from './types.js'
import { errorMessage } from './types.js'
import '@deepseek-ai/dsh-config-editor'
import '@deepseek-ai/dsh-typert-registry'
import '@deepseek-ai/dsh-subprocess'
import '@deepseek-ai/dsh-agent-preset-registry'

export const Config: import('@deepseek-ai/schemastery').default<PresetSourceConfig> = createConfigSchema()
export const inject = ['subprocess', 'typert', 'configEditor', 'agentPresets']
declare module '@deepseek-ai/cordis' {
  interface Context {
    presetSource: PresetSourceService
    presetManager: PresetRepositoryService
  }
}
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'preset/owner-required': { action: string }
    'preset/operation-failed': { operation: string }
    PRESET_CAS_CONFLICT: { currentRevision: number }
    'preset/user-confirmation-required': {}
  }
}
/** Raw bytes from the mounted native subprocess seam; never shell execution or Git text decoding. */
export function subprocessRun(subprocess: SubprocessRuntime): CommandRunner {
  return async (argv, cwd, { signal, env, maxBytes = 32 * 1024 * 1024 } = {}) => {
    signal?.throwIfAborted()
    const command = argv[0]
    if (!command) throw new TypeError('Repository command is empty')
    // The cache runner forwards its ambient environment. Never turn ambient credentials/DSH identity into explicit native opt-ins.
    const controlledGitKeys = new Set([
      'core.hooksPath',
      'core.fsmonitor',
      'init.templateDir',
      'protocol.file.allow',
      'protocol.ext.allow',
    ])
    const safeEnv = env
      ? Object.fromEntries(
          Object.entries(env).filter(
            ([name, value]) =>
              !/^DSH_/i.test(name) &&
              (!SENSITIVE_ENV_PATTERN.test(name) ||
                (/^GIT_CONFIG_KEY_\d+$/.test(name) && typeof value === 'string' && controlledGitKeys.has(value))),
          ),
        )
      : undefined
    const lookupEnv = safeEnv
      ? Object.fromEntries(Object.entries(safeEnv).filter((entry): entry is [string, string] => entry[1] !== undefined))
      : undefined
    const executable = await subprocess.resolveExecutable(command, lookupEnv, signal)
    signal?.throwIfAborted()
    const handle = subprocess.spawn({
      argv: [executable, ...argv.slice(1)],
      cwd,
      env: safeEnv,
      signal,
      graceMs: 250,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    })
    let total = 0
    async function collect(stream: Readable | undefined): Promise<Buffer> {
      const chunks: Buffer[] = []
      if (stream)
        for await (const raw of stream as AsyncIterable<unknown>) {
          if (!(raw instanceof Uint8Array) && typeof raw !== 'string') throw new Error('Invalid subprocess output')
          const bytes = typeof raw === 'string' ? Buffer.from(raw) : Buffer.from(raw)
          total += bytes.length
          if (total > maxBytes) {
            handle.terminate()
            throw new Error('Repository command output limit exceeded')
          }
          chunks.push(bytes)
        }
      return Buffer.concat(chunks)
    }
    const reads = [collect(handle.stdout), collect(handle.stderr)] as const
    try {
      const [outcome, stdout, stderr] = await Promise.all([handle.done, ...reads])
      signal?.throwIfAborted()
      return { stdout, stderr, exitCode: outcome.exitCode ?? 1 }
    } catch (error) {
      handle.terminate()
      let stopped = false
      let cleanupError: unknown
      try {
        stopped = await handle.waitForExit(AbortSignal.timeout(5000))
      } catch (failure) {
        cleanupError = failure
      }
      // Raw pipe endpoints belong to this caller, including inherited pipe survivors.
      handle.stdout?.destroy()
      handle.stderr?.destroy()
      void handle.done.catch(() => undefined)
      await Promise.allSettled(reads)
      if (!stopped)
        throw new Error('Repository subprocess did not stop within the shutdown bound', {
          cause: cleanupError
            ? new AggregateError([error, cleanupError], 'Repository command and shutdown both failed')
            : error,
        })
      await handle.done.catch(() => undefined)
      throw error
    }
  }
}
export function actualHostIdentity(ctx: Context): string {
  // profileContext has no public peer outlet in rc.1; read only its documented directory field.
  const profile: unknown = ctx.get('profileContext')
  const directory =
    profile && typeof profile === 'object' && 'dir' in profile && typeof profile.dir === 'string'
      ? profile.dir
      : (ctx.baseUrl ?? 'embedded')
  return `${directory}#${ctx.fiber.entry?.id ?? 'preset-source'}`
}
export function assertOwner(ctx: Context): void {
  const invocation = ctx.invocation
  if (invocation && invocation.peer.principal.kind !== 'owner')
    throw new RemoteError('preset/owner-required', 'Preset profile settings require the Host owner', {
      action: invocation.request.method,
    })
}
async function report<T>(ctx: Context, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (!ctx.invocation) throw error
    if (error instanceof PresetConflictError)
      throw new RemoteError('PRESET_CAS_CONFLICT', error.message, { currentRevision: error.currentRevision })
    throw new RemoteError(
      signal?.aborted ? 'gateway/cancelled' : 'preset/operation-failed',
      errorMessage(error),
      signal?.aborted ? {} : { operation: ctx.invocation.request.method },
    )
  }
}
/**
 * The application root Context. cordis 4.2 keys it by the static symbol
 * `ctx[Context.root]`; 4.1 exposed it as the instance property `ctx.root`.
 * Both shapes are resolved here so one build serves either Host line.
 */
function rootContextOf(ctx: Context): Context {
  const symbol = (Context as unknown as { root?: symbol }).root
  if (symbol !== undefined) {
    const root = (ctx as unknown as Record<symbol, Context | undefined>)[symbol]
    if (root !== undefined) return root
  }
  return (ctx as unknown as { root: Context }).root
}

export class PresetSourceService extends TypertRemoteService {
  readonly controller: PresetSourceController
  readonly runtime: PresetRuntime
  afterSync: (() => Promise<unknown>) | undefined
  constructor(ctx: Context, config: PresetSourceConfig, dependencies: Omit<ControllerOptions, 'config'>) {
    super(ctx, 'presetSource')
    for (const initialize of skillsInitializers) initialize.call(this)
    this.controller = new PresetSourceController({ ...dependencies, config })
    this.runtime = new PresetRuntime(this.controller, rootContextOf(ctx))
    const beforeActivate = dependencies.beforeActivate
    this.controller.beforeActivate = async (cache, next, signal) => {
      const release = this.runtime.beginSourcePublication()
      try {
        const callbackRelease = beforeActivate
          ? await beforeActivate(cache, next, signal)
          : await this.runtime.validateSource(cache, next, signal)
        return () => {
          try {
            callbackRelease?.()
          } finally {
            release()
          }
        }
      } catch (error) {
        release()
        throw error
      }
    }
  }
  matchesEffectiveSnapshot(snapshot: SkillSnapshot): boolean {
    return this.runtime.matchesEffective(snapshot)
  }
  effectiveAvailable(): readonly string[] {
    return (
      this.controller
        .current()
        ?.available.filter((item) => item.valid)
        .map((item) => item.name) ?? []
    )
  }
  current(): SkillSnapshot | null {
    return this.controller.current()
  }
  ensure(request: { signal?: AbortSignal | undefined } = {}): Promise<SkillSnapshot | null> {
    return this.controller.ensure(request)
  }
  currentForSkills(names: readonly string[]): SkillSnapshot | null {
    return this.runtime.currentForSkills(names)
  }
  ensureForSkills(
    names: readonly string[],
    request: { signal?: AbortSignal | undefined } = {},
  ): Promise<SkillSnapshot | null> {
    return this.runtime.ensureForSkills(names, request)
  }
  subscribe(listener: CacheListener): () => void {
    const offController = this.controller.subscribe(listener)
    const offRuntime = this.runtime.subscribe(listener)
    return () => {
      offController()
      offRuntime()
    }
  }
  async view(): Promise<SkillsView & { effectiveAvailable: import('./types.js').AvailableSkill[] }> {
    assertOwner(this.ctx)
    return { ...(await this.controller.view()), effectiveAvailable: this.controller.current()?.available ?? [] }
  }
  async save(config: PresetSourceConfig, signal: AbortSignal): Promise<SkillsView> {
    assertOwner(this.ctx)
    return report(this.ctx, () => this.controller.save(config, signal), signal)
  }
  async sync(request: Record<string, never>, signal: AbortSignal): Promise<SkillsView> {
    assertOwner(this.ctx)
    return report(
      this.ctx,
      async () => {
        // The operation outlives the request that started it: closing the settings panel must not
        // cancel a running synchronization, and the panel already polls the operation it left
        // behind. An explicit `cancel` remains the only way to stop it early.
        const result = await this.controller.sync(request)
        await this.afterSync?.()
        return result
      },
      signal,
    )
  }
  async cancel(): Promise<SkillsView> {
    assertOwner(this.ctx)
    return report(this.ctx, async () => {
      const [view] = await Promise.all([this.controller.cancel(), this.runtime.cancel()])
      return view
    })
  }
  async describeResource(basePath: string) {
    for (const root of this.controller.historicalRoots) {
      const value = await describeResource(basePath, root)
      if (value) return value
    }
    return null
  }
  async dispose(): Promise<void> {
    await this.controller.dispose()
    await this.runtime.dispose()
  }
}
export class PresetRepositoryService extends TypertRemoteService {
  private ready: Promise<unknown> = Promise.resolve()
  constructor(
    ctx: Context,
    readonly manager: PresetManager,
  ) {
    super(ctx, 'presetManager')
    for (const initialize of presetsInitializers) initialize.call(this)
  }
  initializing(promise: Promise<unknown>): void {
    this.ready = promise
  }
  settled(): Promise<unknown> {
    return this.ready
  }
  private async run<T>(operation: () => Promise<T>, userOnly = false, mutation = true): Promise<T> {
    assertOwner(this.ctx)
    if (
      userOnly &&
      (!this.ctx.invocation ||
        this.ctx.invocation.peer.principal.kind !== 'owner' ||
        this.ctx.get('agents')?.currentInitiator())
    )
      throw new RemoteError(
        'preset/user-confirmation-required',
        'Only the user settings action can confirm expanded capabilities',
        {},
      )
    return report(this.ctx, async () => {
      await this.ready
      const release = mutation ? this.ctx.get('presetSource')?.runtime.beginMutation() : undefined
      try {
        return await operation()
      } finally {
        release?.()
      }
    })
  }
  list() {
    return this.run(() => this.manager.list(), false, false)
  }
  setRepositorySelection(request: ManagerRequest<'setRepositorySelection'>) {
    return this.run(() => this.manager.setRepositorySelection(request))
  }
  createBlank(request: ManagerRequest<'createBlank'>) {
    return this.run(() => this.manager.createBlank(request))
  }
  copyRepository(request: ManagerRequest<'copyRepository'>) {
    return this.run(() => this.manager.copyRepository(request))
  }
  updateLocal(request: ManagerRequest<'updateLocal'>) {
    return this.run(() => this.manager.updateLocal(request))
  }
  setLocalEnabled(request: ManagerRequest<'setLocalEnabled'>) {
    return this.run(() => this.manager.setLocalEnabled(request))
  }
  removeLocal(request: ManagerRequest<'removeLocal'>) {
    return this.run(() => this.manager.removeLocal(request))
  }
  confirmRepositoryUpdate(request: ManagerRequest<'confirmRepositoryUpdate'>) {
    return this.run(() => this.manager.confirmRepositoryUpdate(request), true)
  }
  setVariants(request: ManagerRequest<'setVariants'>) {
    return this.run(() => this.manager.setVariants(request), true)
  }
  setExtraSkills(request: ManagerRequest<'setExtraSkills'>) {
    return this.run(() => this.manager.setExtraSkills(request), true)
  }
}
function markRemote<This extends object, Args extends unknown[], Result>(
  method: (this: This, ...args: Args) => Result,
  name: string,
  initializers: ((this: This) => void)[],
): void {
  // Native standard decorator API, applied statically so plain Vitest/esbuild need no decorator transform.
  Remote(method, {
    kind: 'method',
    name,
    static: false,
    private: false,
    access: {
      has: (object) => name in object,
      get: (object) => Reflect.get(object, name) as (this: This, ...args: Args) => Result,
    },
    addInitializer: (initialize) => {
      initializers.push(initialize)
    },
    metadata: undefined,
  })
}
const skillsInitializers: ((this: PresetSourceService) => void)[] = []
markRemote(PresetSourceService.prototype.view, 'view', skillsInitializers)
markRemote(PresetSourceService.prototype.save, 'save', skillsInitializers)
markRemote(PresetSourceService.prototype.sync, 'sync', skillsInitializers)
markRemote(PresetSourceService.prototype.cancel, 'cancel', skillsInitializers)
const presetsInitializers: ((this: PresetRepositoryService) => void)[] = []
markRemote(PresetRepositoryService.prototype.list, 'list', presetsInitializers)
markRemote(PresetRepositoryService.prototype.setRepositorySelection, 'setRepositorySelection', presetsInitializers)
markRemote(PresetRepositoryService.prototype.createBlank, 'createBlank', presetsInitializers)
markRemote(PresetRepositoryService.prototype.copyRepository, 'copyRepository', presetsInitializers)
markRemote(PresetRepositoryService.prototype.updateLocal, 'updateLocal', presetsInitializers)
markRemote(PresetRepositoryService.prototype.setLocalEnabled, 'setLocalEnabled', presetsInitializers)
markRemote(PresetRepositoryService.prototype.removeLocal, 'removeLocal', presetsInitializers)
markRemote(PresetRepositoryService.prototype.confirmRepositoryUpdate, 'confirmRepositoryUpdate', presetsInitializers)
markRemote(PresetRepositoryService.prototype.setExtraSkills, 'setExtraSkills', presetsInitializers)
markRemote(PresetRepositoryService.prototype.setVariants, 'setVariants', presetsInitializers)
/** Whether this Host can execute the PTC toolset; the settings page warns instead of failing silently. */
export function ptcRuntimeAvailable(ctx: Context): boolean {
  try {
    createRequire(ctx.baseUrl ?? import.meta.url).resolve('@deepseek-ai/dsh-ptc-runtime-node/process')
    return true
  } catch {
    return false
  }
}
/** Whether this profile can mount the OPS consumer row; the OPS PTC variant is skipped otherwise. */
export function opsIntegrationAvailable(ctx: Context): boolean {
  try {
    createRequire(ctx.baseUrl ?? import.meta.url).resolve('dsh-ops/integration')
    return true
  } catch {
    return false
  }
}
export async function apply(ctx: Context, rawConfig: unknown): Promise<void> {
  const config = normalizeConfig(rawConfig)
  const identity = actualHostIdentity(ctx)
  const entry = ctx.fiber.entry
  const presetStore = new FilePresetStore(await presetStoreDirectory(identity, defaultCacheRoot()))
  const service = new PresetSourceService(ctx, config, {
    beforeActivate: async (cache, next, signal) => {
      const state = await presetStore.read()
      const active = new Set([
        ...state.selectedRepositoryIds,
        ...state.localPresets.filter((item) => item.enabled).map((item) => item.id),
      ])
      const names = [...new Set([...active].flatMap((id) => state.lastGood[id]?.spec.skills ?? []))]
      await service.runtime.validateSource(cache, next, signal, names)
    },
    store: new EffectiveConfigStore(hostStatePath(identity)),
    ...(entry
      ? {
          saveConfig: (next: PresetSourceConfig) =>
            ctx.configEditor.edit(entry, (current) => ({ ...current, ...next })),
        }
      : {}),
    createCache: (next) =>
      new RepositoryCache({
        ...next,
        run: subprocessRun(ctx.subprocess),
        selectedSkills: [],
      }),
  })
  await service.controller.initialize()
  const manager = new PresetManager({
    store: presetStore,
    registry: nativePresetRegistry(ctx),
    source: service.runtime,
    ptcAvailable: ptcRuntimeAvailable(ctx),
    opsAvailable: opsIntegrationAvailable(ctx),
    // Slow user-visible operations report one line with a phase breakdown, so a long import can be
    // attributed after the fact instead of guessed at.
    warn: (message) => ctx.logger.warn(message),
  })
  const presets = new PresetRepositoryService(ctx, manager)
  ctx.typert.register({
    package: PACKAGE,
    face: 'host',
    schemas: [],
    model: {
      services: ['presetSource', 'presetManager'].map((key) => ({
        key,
        exportName: key === 'presetSource' ? 'PresetSourceService' : 'PresetRepositoryService',
        description: 'Profile-owned Preset settings.',
        tags: [],
        types: [],
        members: remoteDescriptors
          .filter((item) => item.namespace === key)
          .map((item) => ({
            kind: 'method' as const,
            name: item.method,
            signature: remoteSignature(item),
            summary: item.description ?? '',
          })),
      })),
      events: [],
      objects: [],
    },
    invocations: remoteDescriptors,
  })
  const manage = async <T>(operation: () => Promise<T>): Promise<T> => {
    const release = service.runtime.beginMutation()
    try {
      return await operation()
    } finally {
      release()
    }
  }
  let initialized: Promise<unknown> | undefined
  let lastCommit = service.current()?.id
  const initialize = () => {
    if (initialized) return initialized
    initialized = (async () => {
      service.runtime.restoreOnly = true
      try {
        await manage(() => manager.initialize())
      } finally {
        service.runtime.restoreOnly = false
      }
      if (service.current()) await manage(() => manager.sync())
    })()
    presets.initializing(initialized)
    void initialized.catch((error) => ctx.logger.warn(`Preset preset initialization failed: ${errorMessage(error)}`))
    return initialized
  }
  // Do not await registry diagnostics inside this Host row's activation: they await Loader settlement.
  ctx.on('internal/status', (fiber) => {
    if (
      fiber === ctx.fiber &&
      fiber.state === 2 /* Cordis 4.1 FiberState.ACTIVE; ambient const enum has no runtime export. */
    )
      void initialize()
  })
  const off = service.controller.subscribe((snapshot) => {
    if (snapshot?.id && snapshot.id !== lastCommit) {
      lastCommit = snapshot.id
      const synchronization = (service.controller.operation?.promise ?? Promise.resolve())
        .then(() => initialize())
        .then(() => manage(() => manager.sync()))
      presets.initializing(synchronization)
      void synchronization.catch((error) =>
        ctx.logger.warn(`Preset preset synchronization failed: ${errorMessage(error)}`),
      )
    }
  })
  service.afterSync = () => presets.settled()
  ctx.effect(() => async () => {
    off()
    service.afterSync = undefined
    await service.dispose()
    await initialized?.catch(() => undefined)
    await manager.dispose()
  })
}
