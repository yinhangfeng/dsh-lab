import type {
  AvailableSkill,
  CacheListener,
  CacheStatus,
  CatalogSnapshot,
  CommandOptions,
  CommandResult,
  CommandRunner,
  GitEntry,
  JsonValue,
  MaterializerLimits,
  RepositoryCacheOptions,
  SafeError,
  SkillSnapshot,
  SyncOptions,
} from './types.js'
import { errorCode, errorMessage, objectValue, hasControlCharacters } from './types.js'
import { spawn } from 'node:child_process'
import {
  lstat,
  readFile,
  readdir,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  chmod,
  rmdir,
  unlink,
  realpath,
} from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import {
  MATERIALIZER_VERSION,
  DEFAULT_LIMITS,
  digest,
  jsonBytes,
  safeRelative,
  contained,
  ordinaryDirectory,
  ordinaryFile,
  parseGitTree,
  prepareSkills,
  writeMaterialized,
  verifySnapshot,
  ordinaryEntry,
  utf8,
} from './skill-materializer.js'

const modulePath = fileURLToPath(import.meta.url)
const message = (error: unknown): SafeError => ({
  message: errorMessage(error),
  ...(errorCode(error) ? { code: errorCode(error)! } : {}),
})
const freeze = <T>(value: T): T => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freeze)
    Object.freeze(value)
  }
  return value
}
function fail(text: string, code: string) {
  return Object.assign(new Error(text), { code })
}
/**
 * Whether this attempt was cancelled rather than failing.
 *
 * A cancelled attempt says nothing about the source: closing the settings panel or stopping the
 * operation must leave the previous status intact. A timeout still counts as a failure — it is
 * reported through the same composite signal, so its reason is checked by name.
 */
function isCancellation(signal: AbortSignal): boolean {
  return signal.aborted && (signal.reason as { name?: string } | undefined)?.name !== 'TimeoutError'
}
export function validateRepository(repository: unknown, allowLocalRepository = false) {
  if (
    typeof repository !== 'string' ||
    !repository ||
    hasControlCharacters(repository) ||
    /\s/.test(repository) ||
    repository.startsWith('-')
  )
    throw new Error('Invalid Git repository URL')
  if (allowLocalRepository && (path.isAbsolute(repository) || repository.startsWith('file://'))) {
    const absolute = repository.startsWith('file://') ? fileURLToPath(repository) : repository
    if (!path.isAbsolute(absolute)) throw new Error('Local fixture repository must be absolute')
    return `file://${path.resolve(absolute)}`
  }
  const scp = /^(?:git@)?([a-zA-Z0-9.-]+):([^?#]+)$/.exec(repository)
  if (scp && !repository.includes('://')) {
    if (scp[2]!.includes(':') || scp[2]!.includes('@'))
      throw new Error('Repository path must not contain remote-helper syntax or credentials')
    safeRelative(scp[2]!, 'repository path')
    return `git@${scp[1]!.toLowerCase()}:${scp[2]}`
  }
  let url
  try {
    url = new URL(repository)
  } catch {
    throw new Error('Repository must be a validated SSH or HTTPS Git URL')
  }
  if (
    !['ssh:', 'https:'].includes(url.protocol) ||
    !url.hostname ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol === 'https:' && url.username) ||
    (url.protocol === 'ssh:' && url.username && url.username !== 'git')
  )
    throw new Error('Repository must be a credential-free SSH or HTTPS Git URL')
  const repoPath = url.pathname.slice(1)
  if (/%(?:2f|5c|00|2e)/i.test(repoPath)) throw new Error('Encoded repository path is not supported')
  safeRelative(repoPath, 'repository path')
  url.hostname = url.hostname.toLowerCase()
  return url.toString()
}
/**
 * Directory segments for one validated repository URL.
 *
 * The clone lives inside the plugin's own managed directory, so the path only has to be stable,
 * readable and collision-free; it is not a workspace layout anyone else owns. Local fixture URLs
 * have no host/owner/repository shape and fall back to the source digest.
 */
export function repositorySegments(repository: string): string[] {
  const fallback = ['repo', digest(repository)]
  if (repository.startsWith('file://')) return ['local', digest(repository)]
  const scp = /^[^@/]+@([^:/]+):(.+)$/.exec(repository)
  let segments: string[]
  if (scp) segments = [scp[1]!, ...scp[2]!.split('/')]
  else {
    let url: URL
    try {
      url = new URL(repository)
    } catch {
      return fallback
    }
    segments = [url.hostname, ...url.pathname.split('/').filter(Boolean)]
  }
  segments[segments.length - 1] = segments[segments.length - 1]!.replace(/\.git$/, '')
  const usable = (part: string) => part !== '' && part !== '.' && part !== '..' && /^[A-Za-z0-9._-]+$/.test(part)
  return segments.length >= 2 && segments.every(usable) ? segments : fallback
}
export function validateBranch(branch: unknown) {
  if (
    typeof branch !== 'string' ||
    !branch ||
    branch.startsWith('-') ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.endsWith('.') ||
    branch.includes('..') ||
    branch.includes('@{') ||
    branch === '@' ||
    hasControlCharacters(branch) ||
    /[\s~^:?*[\\]/.test(branch) ||
    branch.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'))
  )
    throw new Error('Invalid complete Git branch name')
  return branch
}
function safeEnvironment(allowLocalRepository: boolean) {
  const config: [string, string][] = [
    ['core.hooksPath', '/dev/null'],
    ['core.fsmonitor', 'false'],
    ['init.templateDir', ''],
    ['protocol.file.allow', allowLocalRepository ? 'always' : 'never'],
    ['protocol.ext.allow', 'never'],
  ]
  // Keep global/system Git configuration in effect (for example http.<url>.proxy), while
  // these explicit entries still override hooks, fsmonitor, templates and transport protocols.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/bin/false',
    SSH_ASKPASS: '/bin/false',
    GIT_SSH_COMMAND:
      'ssh -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=yes -o NumberOfPasswordPrompts=0',
    GIT_CONFIG_COUNT: String(config.length),
    GIT_OPTIONAL_LOCKS: '0',
    GCM_INTERACTIVE: 'never',
  }
  for (const key of Object.keys(env))
    if (
      /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_PARAMETERS|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/.test(
        key,
      )
    )
      delete env[key]
  config.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key
    env[`GIT_CONFIG_VALUE_${index}`] = value
  })
  return env
}
export function runCommand(
  argv: string[],
  cwd: string,
  { signal, env, maxBytes = 32 * 1024 * 1024 }: CommandOptions = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    const stdout: Buffer[] = [],
      stderr: Buffer[] = []
    let bytes = 0
    let failure: unknown
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const stop = (error: unknown) => {
      if (failure) return
      failure = error
      try {
        if (process.platform !== 'win32') process.kill(-child.pid!, 'SIGTERM')
        else child.kill('SIGTERM')
      } catch {}
      killTimer = setTimeout(() => {
        try {
          if (process.platform !== 'win32') process.kill(-child.pid!, 'SIGKILL')
          else child.kill('SIGKILL')
        } catch {}
      }, 250)
      killTimer.unref()
    }
    const abort = () => stop(signal?.reason ?? fail('Operation cancelled', 'ABORT_ERR'))
    signal?.addEventListener('abort', abort, { once: true })
    const collect = (target: Buffer[], chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > maxBytes) stop(fail('Command output limit exceeded', 'OUTPUT_LIMIT'))
      else target.push(chunk)
    }
    child.stdout!.on('data', (chunk) => collect(stdout, chunk))
    child.stderr!.on('data', (chunk) => collect(stderr, chunk))
    child.once('error', (error) => {
      failure ??= error
    })
    child.once('close', (exitCode) => {
      clearTimeout(killTimer)
      signal?.removeEventListener('abort', abort)
      if (failure) reject(failure)
      else resolve({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exitCode })
    })
    if (signal?.aborted) abort()
  })
}
// Canonicalize the user-selected anchor (e.g. a physical-home mount), then enforce links below it.
export async function canonicalCacheRoot(target: string) {
  const suffix: string[] = []
  let ancestor = path.resolve(target)
  for (;;) {
    try {
      const physical = await realpath(ancestor)
      const root = path.resolve(physical, ...suffix.reverse())
      if (root === path.parse(root).root) throw new Error('Cache root cannot be filesystem root')
      return root
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error
      suffix.push(path.basename(ancestor))
      ancestor = path.dirname(ancestor)
    }
  }
}
async function optionalFile(target: string) {
  try {
    const stat = await ordinaryFile(target)
    if (stat.size > 16 * 1024 * 1024) throw new Error('Managed metadata size limit exceeded')
    return await readFile(target)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null
    throw error
  }
}
/**
 * Read every regular file of one commit from a single `git archive` tar stream.
 *
 * The Host wraps each subprocess in a scope, so a spawn costs about 100ms. Reading blobs one
 * `git cat-file` at a time needed two spawns per file, which made a twelve-skill preset take
 * seventeen seconds; one archive carries the same content with a single spawn.
 */
export function parseTarArchive(tar: Buffer, maximum: number): Map<string, Buffer> {
  const files = new Map<string, Buffer>()
  const text = (start: number, length: number) => {
    const field = tar.subarray(start, start + length)
    const end = field.indexOf(0)
    return field.subarray(0, end < 0 ? field.length : end).toString('utf8')
  }
  let offset = 0
  let longName: string | undefined
  let total = 0
  while (offset + 512 <= tar.length) {
    if (tar.subarray(offset, offset + 512).every((byte) => byte === 0)) break
    const name = text(offset, 100)
    const rawSize = text(offset + 124, 12).trim()
    const size = rawSize === '' ? 0 : Number.parseInt(rawSize, 8)
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid archive entry size')
    const type = String.fromCharCode(tar[offset + 156] ?? 0)
    const bodyStart = offset + 512
    const body = tar.subarray(bodyStart, bodyStart + size)
    if (body.length !== size) throw new Error('Truncated archive entry')
    offset = bodyStart + Math.ceil(size / 512) * 512
    if (type === 'x') {
      // A pax header holds one "length key=value" record per line; only the path matters here.
      const match = /\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))
      longName = match?.[1]
      continue
    }
    if (type === 'L') {
      longName = body.toString('utf8').replace(/\0+$/, '')
      continue
    }
    // Only regular files carry preset content; directories, links and pax markers are skipped.
    if (type !== '0') continue
    const prefix = text(offset - 512 - Math.ceil(size / 512) * 512 + 345, 155)
    const relative = (longName ?? (prefix ? `${prefix}/${name}` : name)).replace(/^(\.\/)+/, '')
    longName = undefined
    total += size
    if (total > maximum) throw new Error('Archive size limit exceeded')
    files.set(relative, Buffer.from(body))
  }
  return files
}
async function atomicJSON(directory: string, target: string, value: unknown) {
  await ordinaryDirectory(directory)
  contained(directory, target)
  const temporary = path.join(
    directory,
    `.state-${process.pid}-${digest(`${Date.now()}-${Math.random()}`).slice(0, 16)}.tmp`,
  )
  const handle = await open(temporary, 'wx', 0o600)
  try {
    await handle.writeFile(jsonBytes(value))
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    const existing = await optionalFile(target)
    if (existing) await ordinaryFile(target)
    await rename(temporary, target)
    const parent = await open(directory, 'r')
    try {
      await parent.sync()
    } finally {
      await parent.close()
    }
  } catch (error) {
    await ordinaryFile(temporary)
    contained(directory, temporary)
    await unlink(temporary)
    throw error
  }
}
function validateStagingCleanup(target: string) {
  if (!path.basename(target).startsWith('.staging-')) throw new Error('Invalid staging cleanup target')
}
/**
 * Seals every entry inside `directory`. The directory itself is left writable because macOS rejects
 * rename(2) on a directory the caller cannot write, so the caller seals the root once it is published.
 */
async function sealContents(directory: string) {
  for (const name of await readdir(directory)) {
    const target = contained(directory, path.join(directory, name))
    const stat = await lstat(target)
    if (stat.isSymbolicLink()) throw new Error('Snapshot link rejected')
    if (stat.isDirectory()) {
      await sealContents(target)
      await chmod(target, 0o555)
    } else if (!stat.isFile()) throw new Error('Snapshot special file rejected')
  }
}

/** Recover the version associated with an exact managed resource directory, including old generations. */
export async function describeResource(basePath: string, cacheRoot: string) {
  if (
    typeof basePath !== 'string' ||
    typeof cacheRoot !== 'string' ||
    !path.isAbsolute(basePath) ||
    !path.isAbsolute(cacheRoot)
  )
    return null
  cacheRoot = await canonicalCacheRoot(cacheRoot)
  const snapshots = path.join(cacheRoot, 'snapshots')
  const relative = path.relative(snapshots, basePath).split(path.sep)
  if (
    relative.length !== 3 ||
    !/^[a-f0-9]{64}$/.test(relative[0]!) ||
    relative[1] !== 'skills' ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(relative[2]!)
  )
    return null
  try {
    const root = contained(snapshots, path.join(snapshots, relative[0]!))
    const bytes = await optionalFile(path.join(root, 'snapshot.json'))
    if (!bytes) return null
    const metadata = parseSnapshotBytes(bytes)
    if (
      metadata.id !== relative[0] ||
      metadata.metadataPath !== path.join(root, 'snapshot.json') ||
      digest(
        jsonBytes({
          stateKey: metadata.stateKey,
          engineHash: metadata.engineHash,
          commit: metadata.commit,
          manifestHash: metadata.manifestHash,
          ...(metadata.catalogHash ? { catalogHash: metadata.catalogHash } : {}),
        }),
      ) !== metadata.id
    )
      return null
    const skill = metadata.skills.find(
      (item) => item.name === relative[2] && item.resourceBase?.path === path.resolve(basePath),
    )
    if (!skill) return null
    await verifySnapshot({ ...metadata, skills: [skill] }, root, { partial: true })
    return freeze({
      id: metadata.id,
      repository: metadata.repository,
      branch: metadata.branch,
      commit: metadata.commit,
      ...skill,
    })
  } catch {
    return null
  }
}

interface SavedState {
  schemaVersion: number
  stateKey: string
  repository: string
  branch: string
  snapshotId: string | null
  lastAttempt: string | null
  lastSuccess: string | null
  error: SafeError | null
}
function parseStateBytes(bytes: Buffer): SavedState {
  const value = objectValue(JSON.parse(bytes.toString('utf8')), 'cache state')
  for (const key of ['stateKey', 'repository', 'branch'])
    if (typeof value[key] !== 'string') throw new Error('Invalid cache state')
  for (const key of ['snapshotId', 'lastAttempt', 'lastSuccess'])
    if (value[key] != null && typeof value[key] !== 'string') throw new Error('Invalid cache state')
  if (value.error != null && typeof objectValue(value.error).message !== 'string')
    throw new Error('Invalid cache state error')
  return value as unknown as SavedState
}
function parseSnapshotBytes(bytes: Buffer): SkillSnapshot {
  const value = objectValue(JSON.parse(bytes.toString('utf8')), 'snapshot')
  if (
    (value.schemaVersion !== 1 && value.schemaVersion !== 2) ||
    !Array.isArray(value.skills) ||
    !Array.isArray(value.available)
  )
    throw new Error('Invalid snapshot schema')
  for (const key of [
    'id',
    'repository',
    'branch',
    'commit',
    'skillRoot',
    'metadataPath',
    'engineHash',
    'stateKey',
    'manifestHash',
    'createdAt',
  ])
    if (typeof value[key] !== 'string') throw new Error('Invalid snapshot field')
  for (const raw of value.skills) {
    const skill = objectValue(raw, 'snapshot skill')
    for (const key of ['name', 'description', 'path', 'hash', 'sourceHash', 'source'])
      if (typeof skill[key] !== 'string') throw new Error('Invalid snapshot skill field')
    const invocation = objectValue(skill.invocation, 'skill invocation')
    if (typeof invocation.modelInvocable !== 'boolean' || typeof invocation.userInvocable !== 'boolean')
      throw new Error('Invalid snapshot invocation')
    if (!Array.isArray(skill.runtimeFiles) || !Array.isArray(skill.sourceFiles))
      throw new Error('Invalid snapshot provenance')
    for (const rawRecord of skill.runtimeFiles) {
      const record = objectValue(rawRecord, 'file record')
      if (typeof record.path !== 'string' || typeof record.sha256 !== 'string' || typeof record.mode !== 'number')
        throw new Error('Invalid snapshot file record')
    }
  }
  if (value.catalog != null) {
    const catalog = objectValue(value.catalog, 'catalog snapshot')
    if (
      catalog.commit !== value.commit ||
      typeof catalog.manifestPath !== 'string' ||
      !(catalog.manifestHash === null || typeof catalog.manifestHash === 'string') ||
      (catalog.sourceResolutionVersion !== undefined &&
        catalog.sourceResolutionVersion !== PRESET_SOURCE_RESOLUTION_VERSION) ||
      !Array.isArray(catalog.entries)
    )
      throw new Error('Invalid snapshot catalog')
    for (const key of ['prompts', 'errors'])
      for (const text of Object.values(objectValue(catalog[key])))
        if (typeof text !== 'string') throw new Error('Invalid snapshot prompt record')
  }
  if (
    value.catalog != null &&
    (typeof value.catalogHash !== 'string' || value.catalogHash !== digest(jsonBytes(value.catalog)))
  )
    throw new Error('Snapshot catalog integrity failed')
  return value as unknown as SkillSnapshot
}

/** A `.json` path names one catalog file; any other path names a directory of one-definition-per-file YAML. */
export function presetDefinitionDirectory(manifestPath: string) {
  return !manifestPath.endsWith('.json')
}
const DEFAULT_PRESET_DIRECTORY = 'dsh/presets'
const LEGACY_DEFAULT_PRESET_MANIFEST = `${DEFAULT_PRESET_DIRECTORY}/catalog.json`
const PRESET_SOURCE_RESOLUTION_VERSION = 1
const PRESET_DEFINITION_EXTENSIONS = ['.yaml', '.yml']
const PRESET_DEFINITION_KEYS = new Set([
  'name',
  'description',
  'toolset',
  'skills',
  'plugins',
  'instructions',
  'promptFile',
])
function definitionId(relative: string) {
  const name = relative.slice(relative.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? name : name.slice(0, dot)
}
/** Map one YAML definition onto the catalog entry shape; the file name is the stable preset id. */
function presetDefinitionEntry(relative: string, raw: Record<string, unknown>) {
  const id = definitionId(relative)
  const entry: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'instructions') {
      entry.prompt = value
      continue
    }
    if (key === 'id') {
      if (value !== id) throw new Error(`preset id must match the file name: ${JSON.stringify(value)}`)
      continue
    }
    if (!PRESET_DEFINITION_KEYS.has(key)) throw new Error(`unknown preset definition key: ${JSON.stringify(key)}`)
    entry[key] = value
  }
  entry.id = id
  if ((entry.prompt !== undefined) === (entry.promptFile !== undefined))
    throw new Error('Specify exactly one of instructions or promptFile')
  return entry
}

/** Catalog browsing has its own bounded budget and retains only data, never filesystem closures. */
export async function prepareCatalog(
  entries: Map<string, GitEntry>,
  readBlob: (entry: GitEntry, relative: string, maximum: number) => Promise<Buffer>,
  commit: string,
  manifestPath: string,
  limits: MaterializerLimits,
  signal?: AbortSignal,
): Promise<CatalogSnapshot> {
  const catalog: CatalogSnapshot = {
    commit,
    manifestPath,
    manifestHash: null,
    ...(manifestPath === DEFAULT_PRESET_DIRECTORY || manifestPath === LEGACY_DEFAULT_PRESET_MANIFEST
      ? { sourceResolutionVersion: PRESET_SOURCE_RESOLUTION_VERSION }
      : {}),
    entries: [],
    prompts: {},
    errors: {},
  }
  let total = 0
  function ordinaryAncestors(relative: string, directory = false) {
    const parts = relative.split('/')
    for (let length = 1; length < parts.length + Number(directory); length++) {
      const ancestor = parts.slice(0, length).join('/')
      // Recursive ls-tree contains blobs/gitlinks, not trees. Any entry here blocks a directory.
      if (entries.has(ancestor)) throw new Error(`Symlink, submodule or special Git mode rejected: ${ancestor}`)
    }
  }
  function definitionFiles(directory: string) {
    const prefix = `${directory}/`
    return [...entries.keys()]
      .filter((relative) => {
        if (!relative.startsWith(prefix)) return false
        const rest = relative.slice(prefix.length)
        return !rest.includes('/') && PRESET_DEFINITION_EXTENSIONS.some((extension) => rest.endsWith(extension))
      })
      .sort()
  }
  function hasDescendants(relative: string) {
    return [...entries.keys()].some((entry) => entry.startsWith(`${relative}/`))
  }
  function validateManifestPath(relative: string) {
    safeRelative(relative, 'preset manifest path')
    ordinaryAncestors(relative, presetDefinitionDirectory(relative))
    if (!presetDefinitionDirectory(relative) && !entries.has(relative) && hasDescendants(relative))
      throw new Error(`Symlink, submodule or special Git mode rejected: ${relative}`)
  }
  try {
    validateManifestPath(manifestPath)
    // Keep the saved source identity intact. The standard directory prefers YAML, and may read
    // an old JSON-only repository. Explicit old JSON remains authoritative unless truly missing.
    if (
      manifestPath === LEGACY_DEFAULT_PRESET_MANIFEST &&
      !entries.has(manifestPath) &&
      definitionFiles(DEFAULT_PRESET_DIRECTORY).length
    )
      catalog.manifestPath = manifestPath = DEFAULT_PRESET_DIRECTORY
    else if (
      manifestPath === DEFAULT_PRESET_DIRECTORY &&
      !definitionFiles(DEFAULT_PRESET_DIRECTORY).length &&
      (entries.has(LEGACY_DEFAULT_PRESET_MANIFEST) || hasDescendants(LEGACY_DEFAULT_PRESET_MANIFEST))
    )
      catalog.manifestPath = manifestPath = LEGACY_DEFAULT_PRESET_MANIFEST
    validateManifestPath(manifestPath)
  } catch (error) {
    signal?.throwIfAborted()
    catalog.error = errorMessage(error)
    return catalog
  }
  async function read(relative: string, maximum: number) {
    signal?.throwIfAborted()
    safeRelative(relative, 'catalog blob path')
    ordinaryAncestors(relative)
    const entry = entries.get(relative)
    ordinaryEntry(entry, relative)
    const bytes = await readBlob(entry, relative, Math.min(maximum, limits.candidateTotalBytes - total))
    if (bytes.length > maximum || total + bytes.length > limits.candidateTotalBytes)
      throw new Error('Catalog candidate size limit exceeded')
    total += bytes.length
    return bytes
  }
  async function readPromptFile(entry: Record<string, unknown>) {
    if (entry.promptFile == null) return
    const relative = safeRelative(entry.promptFile, 'preset prompt path')
    if (Object.hasOwn(catalog.prompts, relative)) return
    Object.defineProperty(catalog.prompts, relative, {
      value: utf8(await read(relative, limits.skillBytes), 'Preset prompt'),
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  function rejectCandidate(relative: string, error: unknown) {
    signal?.throwIfAborted()
    catalog.errors[String(catalog.entries.length)] = `${relative}: ${errorMessage(error)}`
    // A rejected definition stays visible as an invalid candidate instead of disappearing.
    catalog.entries.push({ id: definitionId(relative) })
  }
  if (presetDefinitionDirectory(manifestPath)) {
    const files = definitionFiles(manifestPath)
    if (files.length === 0) return catalog
    const hashes: string[] = []
    for (const relative of files) {
      let bytes: Buffer
      try {
        bytes = await read(relative, Math.min(limits.candidateBytes, limits.manifestBytes))
      } catch (error) {
        hashes.push(`${relative}\0unreadable`)
        rejectCandidate(relative, error)
        continue
      }
      hashes.push(`${relative}\0${digest(bytes)}`)
      try {
        const entry = presetDefinitionEntry(relative, objectValue(parseYaml(utf8(bytes, 'Preset definition'))))
        await readPromptFile(entry)
        catalog.entries.push(entry as JsonValue)
      } catch (error) {
        rejectCandidate(relative, error)
      }
    }
    catalog.manifestHash = digest(hashes.join('\n'))
    return catalog
  }
  if (!entries.has(manifestPath)) return catalog
  try {
    const bytes = await read(manifestPath, limits.manifestBytes)
    catalog.manifestHash = digest(bytes)
    const value = objectValue(JSON.parse(utf8(bytes, 'Preset catalog')), 'preset catalog')
    if (value.schemaVersion !== 1 || !Array.isArray(value.presets) || value.presets.length > 1000)
      throw new Error('Invalid preset catalog schema')
    catalog.entries = value.presets as JsonValue[]
    for (const [index, raw] of catalog.entries.entries()) {
      try {
        await readPromptFile(objectValue(raw, 'preset definition'))
      } catch (error) {
        signal?.throwIfAborted()
        catalog.errors[String(index)] = errorMessage(error)
      }
    }
  } catch (error) {
    signal?.throwIfAborted()
    catalog.error = errorMessage(error)
  }
  return catalog
}

export class RepositoryCache {
  cacheRoot: string
  repository: string
  branch: string
  manifestPath: string
  presetManifestPath: string
  selectionMode: 'repository' | 'custom'
  selectedSkills: string[]
  coreSkillName: string
  allowLocalRepository: boolean
  run: CommandRunner
  timeoutMs: number
  operationTimeoutMs: number
  limits: MaterializerLimits
  env: NodeJS.ProcessEnv
  sourceId: string
  context: string
  cloneDir: string
  snapshot: SkillSnapshot | null
  candidates: AvailableSkill[]
  listeners: Set<CacheListener>
  inflight: Promise<SkillSnapshot> | null
  controller: AbortController | null
  disposed: boolean
  initialized: boolean
  state: CacheStatus
  engineHash!: string
  stateKey!: string
  stateDirectory!: string
  statePath!: string

  constructor({
    cacheRoot,
    repository,
    branch = 'master',
    manifestPath = '',
    presetManifestPath = DEFAULT_PRESET_DIRECTORY,
    selectionMode = 'repository',
    selectedSkills = [],
    coreSkillName = 'workspace-execution',
    allowLocalRepository = false,
    run = runCommand,
    timeoutMs = 60000,
    operationTimeoutMs = 180000,
    limits = {},
  }: RepositoryCacheOptions) {
    if (
      typeof cacheRoot !== 'string' ||
      !path.isAbsolute(cacheRoot) ||
      path.resolve(cacheRoot) === path.parse(cacheRoot).root ||
      hasControlCharacters(cacheRoot)
    )
      throw new Error('cacheRoot must be a safe absolute managed directory')
    this.cacheRoot = path.resolve(cacheRoot)
    this.repository = repository === '' ? '' : validateRepository(repository, allowLocalRepository)
    this.branch = validateBranch(branch)
    this.manifestPath = manifestPath ? safeRelative(manifestPath, 'manifest path') : ''
    if (manifestPath && !manifestPath.endsWith('.json')) throw new Error('Manifest path must name a JSON file')
    if (
      !['repository', 'custom'].includes(selectionMode) ||
      !Array.isArray(selectedSkills) ||
      selectedSkills.some((name) => typeof name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) ||
      new Set(selectedSkills).size !== selectedSkills.length
    )
      throw new Error('Invalid skill selection')
    this.selectionMode = selectionMode
    this.selectedSkills = [...selectedSkills].sort()
    this.coreSkillName = coreSkillName
    this.allowLocalRepository = allowLocalRepository
    this.presetManifestPath = safeRelative(presetManifestPath, 'preset manifest path')
    this.run = run
    this.timeoutMs = timeoutMs
    this.operationTimeoutMs = operationTimeoutMs
    this.limits = { ...DEFAULT_LIMITS, ...limits }
    this.env = safeEnvironment(allowLocalRepository)
    this.sourceId = digest(this.repository)
    this.context = path.join(this.cacheRoot, 'repositories', this.sourceId)
    this.cloneDir = path.join(this.context, 'clones')
    this.snapshot = null
    this.candidates = []
    this.listeners = new Set()
    this.inflight = null
    this.controller = null
    this.disposed = false
    this.initialized = false
    this.state = {
      state: 'unavailable',
      repository: this.repository,
      branch: this.branch,
      cacheRoot: this.cacheRoot,
      commit: null,
      generation: null,
      lastAttempt: null,
      lastSuccess: null,
      error: null,
    }
  }
  forSelection(names: readonly string[]): RepositoryCache {
    return new RepositoryCache({
      cacheRoot: this.cacheRoot,
      repository: this.repository,
      branch: this.branch,
      manifestPath: this.manifestPath,
      presetManifestPath: this.presetManifestPath,
      selectionMode: 'custom',
      selectedSkills: [...names],
      coreSkillName: this.coreSkillName,
      allowLocalRepository: this.allowLocalRepository,
      run: this.run,
      timeoutMs: this.timeoutMs,
      operationTimeoutMs: this.operationTimeoutMs,
      limits: { ...this.limits },
    })
  }
  isCurrentMaterialization(snapshot: SkillSnapshot): boolean {
    const catalog = snapshot.catalog
    // Old default-entry parsers could cache missing content without resolving both formats. Keep
    // that unmarked history offline, but resolve it once even at one commit. A marked empty source
    // is legitimate (e.g. skills-only), while an existing empty JSON also has its own content hash.
    const unresolvedDefaultCatalog =
      (this.presetManifestPath === DEFAULT_PRESET_DIRECTORY ||
        this.presetManifestPath === LEGACY_DEFAULT_PRESET_MANIFEST) &&
      (catalog?.manifestPath === DEFAULT_PRESET_DIRECTORY ||
        catalog?.manifestPath === LEGACY_DEFAULT_PRESET_MANIFEST) &&
      catalog.manifestHash === null &&
      catalog.entries.length === 0 &&
      !catalog.error &&
      catalog.sourceResolutionVersion !== PRESET_SOURCE_RESOLUTION_VERSION
    return snapshot.schemaVersion === 2 && snapshot.engineHash === this.engineHash && !unresolvedDefaultCatalog
  }
  readCatalog(): CatalogSnapshot | null {
    return this.snapshot?.catalog ? structuredClone(this.snapshot.catalog) : null
  }
  inspectCatalog(): CatalogSnapshot | null {
    return this.readCatalog()
  }
  current() {
    return this.snapshot
  }
  status() {
    return structuredClone(this.state)
  }
  available() {
    return structuredClone(this.candidates)
  }
  subscribe(listener: CacheListener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  emit() {
    for (const listener of this.listeners) {
      try {
        listener(this.snapshot, this.status())
      } catch {}
    }
  }
  describeResource(basePath: string) {
    return describeResource(basePath, this.cacheRoot)
  }
  private compatibleStateKeys(): string[] {
    const key = (manifestPath: string) =>
      digest(
        jsonBytes({
          repository: this.repository,
          branch: this.branch,
          manifestPath,
          selectionMode: this.selectionMode,
          selectedSkills: this.selectedSkills,
          coreSkillName: this.coreSkillName,
          ...(this.presetManifestPath === LEGACY_DEFAULT_PRESET_MANIFEST
            ? {}
            : { presetManifestPath: this.presetManifestPath }),
        }),
      )
    return [key(this.manifestPath), ...(this.manifestPath ? [] : [key('dsh/skills.json')])]
  }
  async identity() {
    this.cacheRoot = await canonicalCacheRoot(this.cacheRoot)
    this.context = path.join(this.cacheRoot, 'repositories', this.sourceId)
    this.cloneDir = path.join(this.context, 'clones')
    this.state.cacheRoot = this.cacheRoot
    this.engineHash = digest(
      Buffer.concat([
        Buffer.from(`${MATERIALIZER_VERSION}:${this.presetManifestPath}`),
        await readFile(modulePath),
        await readFile(fileURLToPath(new URL('./skill-materializer.js', import.meta.url))).catch((error) => {
          if (errorCode(error) !== 'ENOENT') throw error
          return readFile(fileURLToPath(new URL('./skill-materializer.ts', import.meta.url)))
        }),
      ]),
    )
    this.stateKey = this.compatibleStateKeys()[0]!
    this.stateDirectory = path.join(this.cacheRoot, 'state')
    this.statePath = path.join(this.stateDirectory, `${this.stateKey}.json`)
  }
  async initialize() {
    if (this.disposed) throw fail('Repository cache disposed', 'DISPOSED')
    if (this.initialized) return this.snapshot
    if (!this.repository) {
      this.initialized = true
      return null
    }
    await this.identity()
    try {
      let bytes: Buffer | null = null
      for (const key of this.compatibleStateKeys()) {
        bytes = await optionalFile(path.join(this.stateDirectory, `${key}.json`))
        if (bytes) break
      }
      if (bytes) {
        const saved = parseStateBytes(bytes)
        if (
          saved.schemaVersion !== 1 ||
          !this.compatibleStateKeys().includes(saved.stateKey) ||
          saved.repository !== this.repository ||
          saved.branch !== this.branch
        )
          throw new Error('Cache state identity mismatch')
        this.state.lastAttempt = saved.lastAttempt ?? null
        this.state.lastSuccess = saved.lastSuccess ?? null
        this.state.error = saved.error ?? null
        if (saved.snapshotId) {
          const snapshot = await this.readSnapshot(saved.snapshotId)
          this.snapshot = freeze(snapshot)
          this.candidates = snapshot.available
          this.state.commit = snapshot.commit
          this.state.generation = snapshot.id
          if (!this.isCurrentMaterialization(snapshot))
            this.state.error ??= {
              message: 'Retained historical snapshot; synchronize to validate current skill roots and preset source',
            }
          this.state.state = this.state.error ? 'stale' : 'ready'
        }
      }
    } catch (error) {
      this.state.error = message(error)
      this.state.state = 'unavailable'
    }
    this.initialized = true
    return this.snapshot
  }
  async readSnapshot(id: string) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid snapshot ID')
    const root = contained(path.join(this.cacheRoot, 'snapshots'), path.join(this.cacheRoot, 'snapshots', id))
    const bytes = await optionalFile(path.join(root, 'snapshot.json'))
    if (!bytes) throw new Error('Snapshot metadata missing')
    const snapshot = parseSnapshotBytes(bytes)
    if (
      snapshot.id !== id ||
      snapshot.repository !== this.repository ||
      snapshot.branch !== this.branch ||
      !this.compatibleStateKeys().includes(snapshot.stateKey) ||
      snapshot.metadataPath !== path.join(root, 'snapshot.json') ||
      !/^[a-f0-9]{64}$/.test(snapshot.engineHash) ||
      !/^[a-f0-9]{64}$/.test(snapshot.manifestHash) ||
      !/^[a-f0-9]{40,64}$/.test(snapshot.commit) ||
      digest(
        jsonBytes({
          stateKey: snapshot.stateKey,
          engineHash: snapshot.engineHash,
          commit: snapshot.commit,
          manifestHash: snapshot.manifestHash,
          ...(snapshot.catalogHash ? { catalogHash: snapshot.catalogHash } : {}),
        }),
      ) !== id
    )
      throw new Error('Snapshot identity mismatch')
    return verifySnapshot(snapshot, root)
  }
  async command(argv: string[], cwd: string, signal?: AbortSignal, maxBytes = 32 * 1024 * 1024) {
    signal?.throwIfAborted()
    const timeout = AbortSignal.timeout(this.timeoutMs)
    const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout
    const result = await this.run(argv, cwd, { signal: bounded, env: this.env, maxBytes })
    bounded.throwIfAborted()
    const stdout = Buffer.from(typeof result === 'string' || Buffer.isBuffer(result) ? result : (result.stdout ?? ''))
    const stderr = Buffer.from(typeof result === 'string' || Buffer.isBuffer(result) ? '' : (result.stderr ?? ''))
    if (stdout.length + stderr.length > maxBytes) throw fail('Command output limit exceeded', 'OUTPUT_LIMIT')
    const code = typeof result === 'string' || Buffer.isBuffer(result) ? 0 : (result.exitCode ?? result.code ?? 0)
    if (code !== 0)
      throw fail(
        `Command ${argv[0]} failed (${code}): ${stderr.toString('utf8').slice(0, 2000) || stdout.toString('utf8').slice(0, 2000)}`,
        'COMMAND_FAILED',
      )
    return stdout
  }
  async prepareDirectories() {
    await ordinaryDirectory(this.cacheRoot, { create: true })
    await ordinaryDirectory(this.context, { create: true })
    await ordinaryDirectory(this.cloneDir, { create: true })
  }
  /**
   * Resolve the plugin-owned clone, creating it when absent.
   *
   * This cache is global to the user, so it must not borrow a workspace layout. An earlier
   * version asked `gwm` where the repository would live and to clone it; that made a global
   * cache depend on the user's gwm configuration, which can resolve a repository to one of
   * their own work trees. The plugin now clones into its managed directory itself.
   */
  async repositoryPath(signal: AbortSignal) {
    const repo = contained(this.cloneDir, path.join(this.cloneDir, ...repositorySegments(this.repository)))
    if (!(await this.verifyRepository(repo, signal))) await this.cloneRepository(repo, signal)
    return repo
  }
  /** Accept an existing clone; a missing directory means "clone it", anything invalid is fatal. */
  async verifyRepository(repo: string, signal: AbortSignal) {
    try {
      await lstat(repo)
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return false
      throw error
    }
    await ordinaryDirectory(repo)
    const git = (args: string[]) => this.command(['git', ...args], repo, signal)
    const origin = (await git(['remote', 'get-url', 'origin'])).toString('utf8').trim()
    if (validateRepository(origin, this.repository.startsWith('file://')) !== this.repository)
      throw fail('Managed repository origin identity mismatch', 'CACHE_IDENTITY')
    const gitDir = path.resolve(repo, (await git(['rev-parse', '--git-dir'])).toString('utf8').trim())
    const common = path.resolve(repo, (await git(['rev-parse', '--git-common-dir'])).toString('utf8').trim())
    if (gitDir !== common) throw fail('Managed repository cannot be a linked worktree', 'CACHE_IDENTITY')
    await ordinaryDirectory(gitDir)
    // The cache reads git objects only, so a bare clone has no work tree that could be modified.
    // A checkout written by an older cache still has to be clean, and only it can be inspected.
    if ((await git(['rev-parse', '--is-bare-repository'])).toString('utf8').trim() !== 'true') {
      const top = (await git(['rev-parse', '--show-toplevel'])).toString('utf8').trim()
      if (path.resolve(top) !== repo) throw fail('Managed repository is not an exact Git root', 'CACHE_IDENTITY')
      if ((await git(['status', '--porcelain=v1', '--untracked-files=all'])).length)
        throw fail('Managed repository has local modifications; preserve and inspect cache checkout', 'CACHE_DIRTY')
    }
    return true
  }
  /** Clone into a staging sibling, then publish it with a single rename so a failure leaves nothing. */
  async cloneRepository(repo: string, signal: AbortSignal) {
    const parent = path.dirname(repo)
    await ordinaryDirectory(parent, { create: true })
    const staging = await mkdtemp(path.join(parent, '.clone-'))
    try {
      await this.command(['git', 'init', '--bare', staging], parent, signal)
      await this.command(['git', 'remote', 'add', 'origin', this.repository], staging, signal)
      // Exact heads refspec: the same fetch the sync repeats, so a fresh clone already holds the
      // branch under the cache ref and never depends on the remote's default HEAD.
      await this.command(
        [
          'git',
          'fetch',
          '--no-tags',
          '--no-recurse-submodules',
          '--no-write-fetch-head',
          'origin',
          `+refs/heads/${this.branch}:refs/preset-cache/${digest(this.branch)}`,
        ],
        staging,
        signal,
      )
      await rename(staging, repo)
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
  }
  sync({ signal }: SyncOptions = {}) {
    if (this.disposed) return Promise.reject(fail('Repository cache disposed', 'DISPOSED'))
    if (!this.repository)
      return Promise.reject(
        fail('Git repository is required; configure and save a source before synchronizing', 'SOURCE_REQUIRED'),
      )
    if (this.inflight) return this.inflight
    this.controller = new AbortController()
    const controller = this.controller
    const operationSignal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(this.operationTimeoutMs),
      ...(signal ? [signal] : []),
    ])
    this.inflight = this.synchronize(operationSignal).finally(() => {
      if (this.controller === controller) this.controller = null
      this.inflight = null
    })
    return this.inflight
  }
  async persist() {
    await atomicJSON(this.stateDirectory, this.statePath, {
      schemaVersion: 1,
      stateKey: this.stateKey,
      repository: this.repository,
      branch: this.branch,
      snapshotId: this.snapshot?.id ?? null,
      lastAttempt: this.state.lastAttempt,
      lastSuccess: this.state.lastSuccess,
      error: this.state.error,
    })
  }
  async synchronize(signal: AbortSignal) {
    await this.initialize()
    const previousState = this.state.state,
      previousError = this.state.error
    this.state.state = 'syncing'
    this.state.lastAttempt = new Date().toISOString()
    this.emit()
    let lock: string | undefined,
      staging: string | null | undefined,
      ownsLock = false
    try {
      signal.throwIfAborted()
      await ordinaryDirectory(this.stateDirectory, { create: true })
      const locks = path.join(this.stateDirectory, 'locks')
      await ordinaryDirectory(locks, { create: true })
      lock = contained(locks, path.join(locks, `${this.sourceId}.lock`))
      try {
        await mkdir(lock, { mode: 0o700 })
        ownsLock = true
      } catch (error) {
        if (errorCode(error) === 'EEXIST')
          throw fail(
            'Repository source is locked by another operation; retry after it finishes or inspect lock owner',
            'RESOURCE_BUSY',
          )
        throw error
      }
      const owner = await open(path.join(lock, 'owner.json'), 'wx', 0o600)
      try {
        await owner.writeFile(
          jsonBytes({ pid: process.pid, repository: this.repository, createdAt: this.state.lastAttempt }),
        )
      } finally {
        await owner.close()
      }
      // Rebase on the pointer published by another process since this instance initialized.
      const diskState = await optionalFile(this.statePath)
      if (diskState) {
        const saved = parseStateBytes(diskState)
        if (
          saved.schemaVersion !== 1 ||
          !this.compatibleStateKeys().includes(saved.stateKey) ||
          saved.repository !== this.repository ||
          saved.branch !== this.branch
        )
          throw fail('Cache state identity mismatch', 'CACHE_IDENTITY')
        if (saved.snapshotId && saved.snapshotId !== this.snapshot?.id) {
          const latest = await this.readSnapshot(saved.snapshotId)
          this.snapshot = freeze(latest)
          this.candidates = latest.available
          this.state.commit = latest.commit
          this.state.generation = latest.id
          this.state.lastSuccess = saved.lastSuccess
        }
      }
      await this.prepareDirectories()
      const repo = await this.repositoryPath(signal)
      const targetRef = `refs/preset-cache/${digest(this.branch)}`
      // Exact heads refspec is required: missing/deleted branches never reuse old refs or default HEAD.
      await this.command(
        [
          'git',
          'fetch',
          '--no-tags',
          '--no-recurse-submodules',
          '--no-write-fetch-head',
          'origin',
          `+refs/heads/${this.branch}:${targetRef}`,
        ],
        repo,
        signal,
      )
      const commit = (await this.command(['git', 'rev-parse', '--verify', `${targetRef}^{commit}`], repo, signal))
        .toString('utf8')
        .trim()
      if (!/^[a-f0-9]{40,64}$/.test(commit)) throw new Error('Invalid resolved Git commit')
      if (this.snapshot?.commit === commit && this.isCurrentMaterialization(this.snapshot)) {
        this.state = { ...this.state, state: 'ready', lastSuccess: new Date().toISOString(), error: null }
        await this.persist()
        this.emit()
        return this.snapshot
      }
      const tree = await this.command(['git', 'ls-tree', '-r', '-z', '--full-tree', commit], repo, signal)
      const entries = parseGitTree(tree, this.limits)
      // One archive instead of a scope-wrapped spawn per file. Every skill's metadata is needed to
      // list what the source offers, so the whole tree travels in a single bounded read.
      const archive = await this.command(
        ['git', 'archive', '--format=tar', commit],
        repo,
        signal,
        Math.min(this.limits.totalBytes, 64 * 1024 * 1024),
      )
      const blobs = parseTarArchive(archive, this.limits.totalBytes)
      const readBlob = async (entry: GitEntry, relative: string, maximum: number) => {
        const bytes = blobs.get(relative)
        if (!bytes) throw new Error(`Missing archived content: ${relative}`)
        if (bytes.length > maximum) throw new Error(`File size limit exceeded: ${relative}`)
        return bytes
      }
      const catalog = await prepareCatalog(entries, readBlob, commit, this.presetManifestPath, this.limits, signal)
      let prepared
      try {
        prepared = await prepareSkills({
          entries,
          readBlob,
          manifestPath: this.manifestPath,
          selectionMode: this.selectionMode,
          selectedSkills: this.selectedSkills,
          coreSkillName: this.coreSkillName,
          limits: this.limits,
          signal,
        })
      } catch (error) {
        if (error && typeof error === 'object' && 'available' in error && Array.isArray(error.available))
          this.candidates = error.available as AvailableSkill[]
        throw error
      }
      const catalogHash = digest(jsonBytes(catalog))
      const id = digest(
        jsonBytes({
          stateKey: this.stateKey,
          engineHash: this.engineHash,
          commit,
          manifestHash: prepared.manifestHash,
          catalogHash,
        }),
      )
      const snapshots = path.join(this.cacheRoot, 'snapshots')
      await ordinaryDirectory(snapshots, { create: true })
      const finalRoot = contained(snapshots, path.join(snapshots, id))
      let snapshot: SkillSnapshot
      if (await optionalFile(path.join(finalRoot, 'snapshot.json'))) snapshot = await this.readSnapshot(id)
      else {
        staging = await mkdtemp(path.join(snapshots, '.staging-'))
        contained(snapshots, staging)
        await chmod(staging, 0o700)
        await writeMaterialized(prepared, staging)
        const skillRoot = path.join(finalRoot, 'skills')
        snapshot = {
          schemaVersion: 2,
          id,
          repository: this.repository,
          branch: this.branch,
          commit,
          skillRoot,
          metadataPath: path.join(finalRoot, 'snapshot.json'),
          engineHash: this.engineHash,
          stateKey: this.stateKey,
          manifestHash: prepared.manifestHash,
          createdAt: new Date().toISOString(),
          catalog,
          catalogHash,
          available: prepared.available,
          skills: prepared.skills.map((skill) => {
            const directory = path.join(skillRoot, skill.name)
            return {
              ...skill,
              path: path.join(directory, 'SKILL.md'),
              resourceBase: { kind: 'directory', path: directory },
            }
          }),
        }
        const metadata = await open(path.join(staging, 'snapshot.json'), 'wx', 0o444)
        try {
          await metadata.writeFile(jsonBytes(snapshot))
          await metadata.sync()
        } finally {
          await metadata.close()
        }
        // Validate content in staging using staging-local locators, then publish immutable final locators.
        await verifySnapshot(
          {
            ...snapshot,
            skillRoot: path.join(staging, 'skills'),
            skills: snapshot.skills.map((skill) => ({
              ...skill,
              path: path.join(staging!, 'skills', skill.name, 'SKILL.md'),
              resourceBase: { kind: 'directory', path: path.join(staging!, 'skills', skill.name) },
            })),
          },
          staging,
        )
        signal.throwIfAborted()
        // The staging root stays writable through the publish: macOS refuses rename(2) on a source
        // directory whose modes deny writing, which would fail the whole sync there.
        await sealContents(staging)
        await ordinaryDirectory(staging)
        contained(snapshots, finalRoot)
        try {
          await lstat(finalRoot)
          throw fail('Snapshot destination already exists without valid metadata; inspect cache', 'CACHE_IDENTITY')
        } catch (error) {
          if (errorCode(error) !== 'ENOENT') throw error
        }
        await rename(staging, finalRoot)
        staging = null
        // Sealed only now that the rename cannot be refused; contents were sealed in staging.
        await chmod(finalRoot, 0o555)
        const parent = await open(snapshots, 'r')
        try {
          await parent.sync()
        } finally {
          await parent.close()
        }
      }
      signal.throwIfAborted()
      const previous = this.snapshot
      const previousState = { ...this.state }
      this.snapshot = freeze(snapshot)
      this.candidates = snapshot.available
      this.state = {
        ...this.state,
        state: 'ready',
        commit,
        generation: id,
        lastSuccess: new Date().toISOString(),
        error: null,
      }
      try {
        await this.persist()
      } catch (error) {
        this.snapshot = previous
        this.state = previousState
        throw error
      }
      this.emit()
      return this.snapshot
    } catch (error) {
      if (isCancellation(signal)) {
        // The attempt was stopped, not broken: keep the status and error the source already had
        // so a cancelled synchronization never leaves the source looking unavailable.
        this.state.state = previousState
        this.state.error = previousError
      } else {
        this.state.state = this.snapshot ? 'stale' : 'unavailable'
        this.state.error = message(error)
      }
      // A failed operation under another process's lock must not overwrite that process's pointer.
      if (ownsLock) {
        try {
          await this.persist()
        } catch (persistenceError) {
          // A cancelled attempt keeps the previous error, which may be absent: then the failure
          // to persist is the only thing left to report.
          this.state.error = {
            ...(this.state.error ?? message(error)),
            persistence: errorMessage(persistenceError),
          }
        }
      }
      this.emit()
      throw error
    } finally {
      if (staging) {
        const snapshots = path.join(this.cacheRoot, 'snapshots')
        contained(snapshots, staging)
        await ordinaryDirectory(staging)
        validateStagingCleanup(staging)
        // Only this operation's mkdtemp subtree is removable; published generations remain retained.
        async function writable(directory: string) {
          await chmod(directory, 0o700)
          for (const name of await readdir(directory)) {
            const target = contained(directory, path.join(directory, name))
            const stat = await lstat(target)
            if (stat.isDirectory() && !stat.isSymbolicLink()) await writable(target)
          }
        }
        await writable(staging)
        await rm(staging, { recursive: true })
      }
      if (ownsLock) {
        await ordinaryDirectory(lock!)
        const owner = contained(lock!, path.join(lock!, 'owner.json'))
        await ordinaryFile(owner)
        await unlink(owner)
        await rmdir(lock!)
      }
    }
  }
  dispose() {
    this.disposed = true
    this.controller?.abort(fail('Repository cache disposed', 'ABORT_ERR'))
    this.listeners.clear()
  }
}
