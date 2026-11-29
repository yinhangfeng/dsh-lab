import type { SkillInvocationPolicy } from '@deepseek-ai/dsh-skill'

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
export type JsonObject = { [key: string]: JsonValue }
export type SelectionMode = 'repository' | 'custom'
export interface PresetSourceConfig {
  repository: string
  branch: string
  cacheRoot: string
  manifestPath: string
  presetManifestPath: string
  autoSync: boolean
  checkIntervalMinutes: number
}
export interface ConfigOptions {
  allowLocalRepository?: boolean
  env?: NodeJS.ProcessEnv
  home?: string
  anchor?: string
}
export interface MaterializerLimits {
  treeEntries: number
  files: number
  depth: number
  fileBytes: number
  totalBytes: number
  manifestBytes: number
  skillBytes: number
  candidateBytes: number
  candidateTotalBytes: number
}
export interface GitEntry {
  mode: string
  type?: string
  oid?: string
  bytes?: Buffer
}
export type ReadBlob = (entry: GitEntry, relative: string, maximum: number) => Promise<Buffer | string>
export interface SkillRoute {
  name: string
  core?: boolean
  source?: string
}
export interface SkillMetadata {
  name: string
  description: string
  invocation: SkillInvocationPolicy
}
export interface AvailableSkill {
  name: string
  description: string
  source?: string
  core?: boolean
  valid: boolean
  selected: boolean
  invocation?: SkillInvocationPolicy
  error?: string
}
export interface SourceFileRecord {
  path: string
  sha256: string
  mode: string
}
export interface RuntimeFileRecord {
  path: string
  sha256: string
  mode: number
}
export interface MaterializedSkill extends SkillMetadata {
  source: string
  hash: string
  sourceHash: string
  sourceFiles: SourceFileRecord[]
  runtimeFiles: RuntimeFileRecord[]
}
export interface SnapshotSkill extends MaterializedSkill {
  path: string
  resourceBase: { kind: 'directory'; path: string }
}
export interface PreparedSkills {
  manifestHash: string
  skills: MaterializedSkill[]
  available: AvailableSkill[]
  files: Map<string, { bytes: Buffer; mode: number }>
}
export interface CatalogSnapshot {
  commit: string
  manifestPath: string
  manifestHash: string | null
  /** Completed standard-entry resolution; absent on catalogs produced before that policy. */
  sourceResolutionVersion?: 1
  entries: JsonValue[]
  prompts: Record<string, string>
  errors: Record<string, string>
  error?: string
}
export interface SkillSnapshot {
  /** Version 1 is readable historical data only; all new publications use version 2. */
  schemaVersion: 1 | 2
  id: string
  repository: string
  branch: string
  commit: string
  skillRoot: string
  metadataPath: string
  engineHash: string
  stateKey: string
  manifestHash: string
  createdAt: string
  available: AvailableSkill[]
  skills: SnapshotSkill[]
  catalog?: CatalogSnapshot
  catalogHash?: string
}
export interface SafeError {
  message: string
  code?: string
  persistence?: string
}
export interface CacheStatus {
  state: 'unavailable' | 'syncing' | 'stale' | 'ready'
  repository: string
  branch: string
  cacheRoot: string
  commit: string | null
  generation: string | null
  lastAttempt: string | null
  lastSuccess: string | null
  error: SafeError | null
}
export interface CommandOptions {
  signal?: AbortSignal | undefined
  env?: NodeJS.ProcessEnv | undefined
  maxBytes?: number
}
export interface CommandResult {
  stdout: Buffer | string
  stderr?: Buffer | string
  exitCode?: number | null
  code?: number
}
export type CommandRunner = (
  argv: string[],
  cwd: string,
  options?: CommandOptions,
) => Promise<CommandResult | string | Buffer>
export interface RepositoryCacheOptions {
  cacheRoot: string
  repository: string
  branch?: string
  manifestPath?: string
  presetManifestPath?: string
  selectionMode?: SelectionMode
  selectedSkills?: string[]
  coreSkillName?: string
  allowLocalRepository?: boolean
  run?: CommandRunner
  timeoutMs?: number
  operationTimeoutMs?: number
  limits?: Partial<MaterializerLimits>
}
export interface SyncOptions {
  signal?: AbortSignal | undefined
  force?: boolean
}
export type CacheListener = (snapshot: SkillSnapshot | null, status: CacheStatus) => void
export interface SkillsCache {
  initialize(): Promise<SkillSnapshot | null | void>
  current(): SkillSnapshot | null
  status(): CacheStatus
  available(): AvailableSkill[]
  subscribe(listener: CacheListener): () => void
  sync(options?: SyncOptions): Promise<SkillSnapshot>
  dispose(): void | Promise<void>
}
export interface EffectiveStore {
  historicalRoots: string[]
  read(): Promise<PresetSourceConfig | null>
  write(config: PresetSourceConfig, historicalRoots?: string[]): Promise<void>
}
export interface SkillsView {
  config: PresetSourceConfig
  effectiveConfig: PresetSourceConfig
  pending: boolean
  status: CacheStatus & { nextCheck: string | null; operation: { id: string; state: 'syncing' } | null }
  pendingStatus: CacheStatus | null
  skills: SnapshotSkill[]
  available: AvailableSkill[]
}
export type TimerHandle = ReturnType<typeof setTimeout> | number
export interface ControllerOptions {
  config?: unknown
  createCache: (config: PresetSourceConfig) => SkillsCache
  store?: EffectiveStore
  saveConfig?: (config: PresetSourceConfig) => Promise<void>
  options?: ConfigOptions
  now?: () => number
  beforeActivate?: (cache: SkillsCache, config: PresetSourceConfig, signal: AbortSignal) => Promise<void | (() => void)>
  setTimer?: (callback: () => void, delay: number) => TimerHandle
  clearTimer?: (handle: TimerHandle) => void
}
export function hasControlCharacters(value: string, includeSpace = false): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0)
    return code <= (includeSpace ? 32 : 31) || code === 127
  })
}
export function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') return error.code
  return undefined
}
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
export function objectValue(value: unknown, label = 'JSON object'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype)
    throw new Error(`Invalid ${label}`)
  return value as Record<string, unknown>
}
