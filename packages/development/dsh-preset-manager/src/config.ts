import z from '@deepseek-ai/schemastery'
import type {
  CacheListener,
  ConfigOptions,
  ControllerOptions,
  EffectiveStore,
  PresetSourceConfig,
  SkillsCache,
  SkillsView,
  SkillSnapshot,
  TimerHandle,
} from './types.js'
import { errorCode, objectValue, hasControlCharacters } from './types.js'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, relative } from 'node:path'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { validateRepository, canonicalCacheRoot } from './repository-cache.js'
import { ordinaryDirectory, ordinaryFile } from './skill-materializer.js'

const LEGACY_DEFAULT_REPOSITORY = 'git@github.com:your-org/dsh-presets.git'
export const DEFAULT_REPOSITORY = 'git@github.com:your-org/dsh-presets.git'
export const DEFAULT_MANIFEST = ''
export const DEFAULT_PRESET_MANIFEST = 'dsh/presets'
export function defaultCacheRoot(env: NodeJS.ProcessEnv = process.env, home = homedir()) {
  return join(
    env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : join(home, '.local', 'share'),
    'preset-manager',
  )
}
const FIELDS = [
  'repository',
  'branch',
  'cacheRoot',
  'manifestPath',
  'presetManifestPath',
  'autoSync',
  'checkIntervalMinutes',
]
function invalid(message: string): never {
  throw new TypeError(message)
}
function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value || value !== value.trim() || hasControlCharacters(value, true))
    invalid(`${label} must be a non-empty value without whitespace or control characters`)
  return value
}
export function normalizeRepository(value: unknown, { allowLocalRepository = false }: ConfigOptions = {}) {
  return validateRepository(value, allowLocalRepository)
}
export function validateBranch(input: unknown) {
  const value = text(input, 'branch')
  if (
    value === '@' ||
    value.startsWith('-') ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.endsWith('.') ||
    /\.\.|@\{|[~^:?*[\\]/.test(value) ||
    value.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'))
  )
    invalid('branch must be a valid Git branch name')
  return value
}
export function normalizeConfig(input: unknown = {}, options: ConfigOptions = {}): PresetSourceConfig {
  if (input == null) input = {}
  if (typeof input !== 'object' || Array.isArray(input) || Object.getPrototypeOf(input) !== Object.prototype)
    invalid('configuration must be a plain object')
  const value = objectValue(input, 'configuration')
  // Old profile-wide selection fields are accepted as validated migration input, then discarded.
  if (value.selectionMode !== undefined && !['repository', 'custom'].includes(String(value.selectionMode)))
    invalid('Invalid legacy selectionMode')
  if (
    value.selectedSkills !== undefined &&
    (!Array.isArray(value.selectedSkills) ||
      value.selectedSkills.some((name) => typeof name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)))
  )
    invalid('Invalid legacy selectedSkills')
  for (const key of Object.keys(value))
    if (!FIELDS.includes(key) && !['selectionMode', 'selectedSkills'].includes(key))
      invalid(`Unknown configuration field: ${key}`)
  // Older profiles may contain the example default; inherit the current default instead.
  const requestedRepository =
    value.repository === LEGACY_DEFAULT_REPOSITORY ? DEFAULT_REPOSITORY : (value.repository ?? DEFAULT_REPOSITORY)
  const repository = requestedRepository === '' ? '' : normalizeRepository(requestedRepository, options)
  const branch = validateBranch(value.branch ?? 'master')
  const cacheRoot = value.cacheRoot ?? defaultCacheRoot(options.env, options.home)
  if (
    typeof cacheRoot !== 'string' ||
    !isAbsolute(cacheRoot) ||
    hasControlCharacters(cacheRoot) ||
    resolve(cacheRoot) === '/' ||
    cacheRoot !== resolve(cacheRoot)
  )
    invalid('cacheRoot must be a normalized absolute managed directory')
  const manifestPath = value.manifestPath ?? DEFAULT_MANIFEST
  if (
    typeof manifestPath !== 'string' ||
    (manifestPath !== '' &&
      (!manifestPath.endsWith('.json') ||
        !/^[A-Za-z0-9._/-]+$/.test(manifestPath) ||
        manifestPath.startsWith('/') ||
        manifestPath.split('/').some((part) => !part || part === '.' || part === '..')))
  )
    invalid('manifestPath must be a safe repository-relative JSON path')
  const autoSync = value.autoSync ?? true
  if (typeof autoSync !== 'boolean') invalid('autoSync must be boolean')
  const checkIntervalMinutes = value.checkIntervalMinutes ?? 240
  if (
    typeof checkIntervalMinutes !== 'number' ||
    !Number.isInteger(checkIntervalMinutes) ||
    checkIntervalMinutes < 1 ||
    checkIntervalMinutes > 1440
  )
    invalid('checkIntervalMinutes must be an integer from 1 to 1440')
  const requestedPresetManifestPath = value.presetManifestPath ?? DEFAULT_PRESET_MANIFEST
  if (typeof requestedPresetManifestPath !== 'string')
    invalid('presetManifestPath must be a safe repository-relative path')
  // A trailing slash marks the directory form explicitly; it is not part of the repository path.
  const presetManifestPath = requestedPresetManifestPath.replace(/\/+$/, '')
  if (
    !presetManifestPath ||
    !/^[A-Za-z0-9._/-]+$/.test(presetManifestPath) ||
    presetManifestPath.startsWith('/') ||
    presetManifestPath.split('/').some((part) => !part || part === '.' || part === '..')
  )
    invalid('presetManifestPath must be a safe repository-relative JSON file or directory path')
  return {
    repository,
    branch,
    cacheRoot,
    manifestPath,
    presetManifestPath,
    autoSync,
    checkIntervalMinutes,
  }
}
export function sourceKey(config: PresetSourceConfig) {
  const { repository, branch, cacheRoot, manifestPath, presetManifestPath } = config
  return JSON.stringify({
    repository,
    branch,
    cacheRoot,
    manifestPath,
    presetManifestPath,
  })
}
export function createConfigSchema(schema: typeof z = z): z<PresetSourceConfig> {
  return schema.transform(
    schema
      .object({
        repository: z.string().default(DEFAULT_REPOSITORY),
        branch: z.string().default('master'),
        cacheRoot: z.string().default(defaultCacheRoot()),
        manifestPath: z.string().default(DEFAULT_MANIFEST),
        presetManifestPath: z.string().default(DEFAULT_PRESET_MANIFEST),
        autoSync: z.boolean().default(true),
        checkIntervalMinutes: z.number().step(1).min(1).max(1440).default(240),
      })
      .default({}),
    (value) => normalizeConfig(value),
  )
}
export function hostStatePath(identity: string, root = defaultCacheRoot()) {
  return join(root, 'state', 'hosts', `${createHash('sha256').update(identity).digest('hex')}.json`)
}
function validatedRoots(roots: unknown) {
  if (!Array.isArray(roots) || roots.length > 256) throw new Error('Invalid historical cache root record')
  return [...new Set(roots.map((cacheRoot) => normalizeConfig({ cacheRoot }).cacheRoot))]
}
export class EffectiveConfigStore {
  path: string
  options: ConfigOptions
  anchor: string
  canonical: Promise<string> | null
  historicalRoots: string[]

  constructor(path: string, options: ConfigOptions = {}) {
    this.path = resolve(path)
    this.options = options
    this.anchor = options.anchor ?? dirname(dirname(dirname(this.path)))
    this.canonical = null
    this.historicalRoots = []
  }
  async resolvePath() {
    this.canonical ??= canonicalCacheRoot(this.anchor).then((anchor) => join(anchor, relative(this.anchor, this.path)))
    this.path = await this.canonical
  }
  async read() {
    await this.resolvePath()
    try {
      const info = await ordinaryFile(this.path)
      if (!info.isFile() || info.isSymbolicLink() || info.size > 65536)
        throw new Error('Preset effective configuration record is unsafe')
      const value = objectValue(JSON.parse(await readFile(this.path, 'utf8')), 'effective configuration')
      if (value.schemaVersion !== 1) throw new Error('Unsupported Preset effective configuration record')
      this.historicalRoots = validatedRoots(value.historicalRoots ?? [])
      return normalizeConfig(value.effectiveConfig, this.options)
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return null
      throw error
    }
  }
  async write(config: PresetSourceConfig, historicalRoots = this.historicalRoots) {
    historicalRoots = validatedRoots(historicalRoots)
    await this.resolvePath()
    const parent = dirname(this.path)
    await ordinaryDirectory(parent, { create: true })
    try {
      await ordinaryFile(this.path)
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error
    }
    const temp = join(parent, `.effective-${randomUUID()}.json`)
    await writeFile(temp, JSON.stringify({ schemaVersion: 1, effectiveConfig: config, historicalRoots }), {
      mode: 0o600,
      flag: 'wx',
    })
    // Both paths are fixed children of the verified managed state directory.
    await rename(temp, this.path)
    this.historicalRoots = historicalRoots
  }
}

/** Content/state owner. Construction and initialize never access the network. */
export class PresetSourceController {
  options: ConfigOptions
  config: PresetSourceConfig
  effectiveConfig: PresetSourceConfig
  createCache: (config: PresetSourceConfig) => SkillsCache
  store: EffectiveStore | undefined
  saveConfig: ((config: PresetSourceConfig) => Promise<void>) | undefined
  now: () => number
  beforeActivate: ControllerOptions['beforeActivate']
  setTimer: (callback: () => void, delay: number) => TimerHandle
  clearTimer: (handle: TimerHandle) => void
  listeners: Set<CacheListener>
  active: boolean
  disposed: boolean
  operation: { id: string; controller: AbortController; promise: Promise<SkillSnapshot | null> } | null
  lastAttempt: number | null
  timer: TimerHandle | null
  historicalRoots: Set<string>
  cache: SkillsCache | undefined
  candidate: SkillsCache | null | undefined
  cacheOff: (() => void) | undefined
  private requireCache(): SkillsCache {
    if (!this.cache) throw new Error('Preset skills service not initialized')
    return this.cache
  }

  constructor({
    config,
    createCache,
    store,
    saveConfig,
    beforeActivate,
    options = {},
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  }: ControllerOptions) {
    this.options = options
    this.config = normalizeConfig(config, options)
    this.effectiveConfig = this.config
    this.createCache = createCache
    this.store = store
    this.saveConfig = saveConfig
    this.beforeActivate = beforeActivate
    this.now = now
    this.setTimer = setTimer
    this.clearTimer = clearTimer
    this.listeners = new Set()
    this.active = false
    this.disposed = false
    this.operation = null
    this.lastAttempt = null
    this.timer = null
    this.historicalRoots = new Set()
  }
  async initialize() {
    const effective = await this.store?.read()
    if (effective)
      this.effectiveConfig = {
        ...effective,
        autoSync: this.config.autoSync,
        checkIntervalMinutes: this.config.checkIntervalMinutes,
      }
    this.historicalRoots = new Set(validatedRoots(this.store?.historicalRoots ?? []))
    this.cache = this.createCache(this.effectiveConfig)
    await this.cache.initialize()
    if (this.current()) {
      this.historicalRoots.add(await canonicalCacheRoot(this.effectiveConfig.cacheRoot))
      // A reused snapshot establishes this profile's effective source before a native Config reload can replace its requested source.
      if (!effective) await this.store?.write(this.effectiveConfig, [...this.historicalRoots])
    }
    this.cacheOff = this.cache.subscribe(() => this.emit())
    if (this.pending) {
      this.candidate = this.createCache(this.config)
      await this.candidate.initialize()
    }
    this.lastAttempt = Date.parse(this.requireCache().status().lastAttempt ?? '') || null
    return this
  }
  get pending() {
    return sourceKey(this.config) !== sourceKey(this.effectiveConfig)
  }
  current() {
    return this.cache?.current() ?? null
  }
  subscribe(fn: CacheListener) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  emit() {
    if (!this.disposed)
      for (const fn of this.listeners) {
        try {
          fn(this.current(), this.requireCache().status())
        } catch {
          /* Subscribers own their errors. */
        }
      }
  }
  async view(): Promise<SkillsView> {
    return {
      config: this.config,
      effectiveConfig: this.effectiveConfig,
      pending: this.pending,
      status: {
        ...this.requireCache().status(),
        nextCheck:
          this.active && this.effectiveConfig.repository && this.config.autoSync && this.lastAttempt
            ? new Date(this.lastAttempt + this.interval).toISOString()
            : null,
        operation: this.operation ? { id: this.operation.id, state: 'syncing' } : null,
      },
      pendingStatus: this.candidate?.status() ?? null,
      skills: this.current()?.skills ?? [],
      available: (this.candidate ?? this.requireCache()).available(),
    }
  }
  get interval() {
    return this.config.checkIntervalMinutes * 60000
  }
  due() {
    return !this.lastAttempt || this.now() - this.lastAttempt >= this.interval
  }
  arm() {
    if (this.timer !== null) this.clearTimer(this.timer)
    this.timer = null
    if (!this.active || !this.effectiveConfig.repository || !this.config.autoSync || this.disposed || this.operation)
      return
    this.timer = this.setTimer(
      () => {
        this.timer = null
        this.refreshEffective()
          .catch(() => {})
          .finally(() => this.arm())
      },
      Math.max(1, this.lastAttempt ? this.lastAttempt + this.interval - this.now() : this.interval),
    )
    if (this.timer && typeof this.timer !== 'number') this.timer.unref()
  }
  async ensure({ signal }: { signal?: AbortSignal | undefined } = {}) {
    if (this.disposed) return null
    signal?.throwIfAborted()
    this.active = true
    if (!this.current() && this.operation) {
      try {
        await this.operation.promise
      } catch (error) {
        if (signal?.aborted) throw error
      }
    }
    if (this.effectiveConfig.repository && this.config.autoSync && this.due()) {
      if (!this.current()) {
        try {
          await this.refreshEffective(signal)
        } catch (error) {
          if (signal?.aborted) throw error
        }
      } else this.refreshEffective().catch(() => {})
    }
    signal?.throwIfAborted()
    this.arm()
    return this.current()
  }
  refreshEffective(signal?: AbortSignal) {
    return this.start(this.requireCache(), false, signal)
  }
  async sync(request?: unknown, signal?: AbortSignal) {
    if (request != null && (typeof request !== 'object' || Array.isArray(request) || Object.keys(request).length))
      invalid('sync request must be an empty object')
    await this.start(this.candidate ?? this.requireCache(), this.pending, signal)
    return this.view()
  }
  start(cache: SkillsCache, activate: boolean, signal?: AbortSignal): Promise<SkillSnapshot | null> {
    if (this.disposed) return Promise.reject(new Error('Preset skills service is disposed'))
    signal?.throwIfAborted()
    if (this.operation)
      return this.operation.promise.then(() => {
        if (activate && this.pending) return this.start(cache, true, signal)
        return this.current()
      })
    if (this.timer !== null) this.clearTimer(this.timer)
    this.timer = null
    const controller = new AbortController()
    const abort = () => controller.abort(signal?.reason)
    signal?.addEventListener('abort', abort, { once: true })
    const operation: { id: string; controller: AbortController; promise: Promise<SkillSnapshot | null> } = {
      id: randomUUID(),
      controller,
      promise: Promise.resolve(null),
    }
    this.operation = operation
    this.lastAttempt = this.now()
    this.emit()
    let releaseActivation: void | (() => void)
    operation.promise = (async () => {
      const snapshot = await cache.sync({ signal: controller.signal, force: true })
      controller.signal.throwIfAborted()
      // The Host validates enabled presets and retained session selections before publishing a requested source.
      if (activate) releaseActivation = await this.beforeActivate?.(cache, this.config, controller.signal)
      controller.signal.throwIfAborted()
      const effective = activate ? this.config : this.effectiveConfig
      const roots = new Set([...this.historicalRoots, await canonicalCacheRoot(effective.cacheRoot)])
      await this.store?.write(effective, [...roots])
      this.historicalRoots = roots
      if (activate) {
        const previous = this.cache
        this.cacheOff?.()
        this.cache = cache
        this.candidate = null
        this.effectiveConfig = this.config
        this.cacheOff = cache.subscribe(() => this.emit())
        await previous?.dispose()
      }
      this.emit()
      return snapshot
    })().finally(() => {
      try {
        releaseActivation?.()
      } finally {
        signal?.removeEventListener('abort', abort)
        if (this.operation === operation) this.operation = null
        this.emit()
        this.arm()
      }
    })
    return operation.promise
  }
  async save(value: unknown, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (this.operation) throw new Error('Wait for synchronization or cancel it before saving configuration')
    const next = normalizeConfig(value, this.options)
    if (!this.saveConfig) throw new Error('Configuration cannot be saved in this profile')
    // Save the last effective source before ordinary Config reconciliation restarts the Host.
    await this.store?.write(this.effectiveConfig, [...this.historicalRoots])
    await this.saveConfig(next)
    const result = await this.view()
    return { ...result, config: next, pending: sourceKey(next) !== sourceKey(this.effectiveConfig) }
  }
  async cancel() {
    const operation = this.operation
    operation?.controller.abort(new Error('Synchronization cancelled'))
    if (operation) await operation.promise.catch(() => {})
    return this.view()
  }
  async dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this.timer !== null) this.clearTimer(this.timer)
    this.timer = null
    this.operation?.controller.abort(new Error('Preset skills service disposed'))
    await this.operation?.promise.catch(() => {})
    this.cacheOff?.()
    this.listeners.clear()
    await Promise.all([this.cache?.dispose(), this.candidate?.dispose()])
  }
}
