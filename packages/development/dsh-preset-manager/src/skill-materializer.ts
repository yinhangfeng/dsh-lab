import type {
  GitEntry,
  ReadBlob,
  MaterializerLimits,
  SkillRoute,
  SkillMetadata,
  AvailableSkill,
  PreparedSkills,
  MaterializedSkill,
  SkillSnapshot,
  SourceFileRecord,
  RuntimeFileRecord,
} from './types.js'
import { errorCode, errorMessage, objectValue, hasControlCharacters } from './types.js'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, chmod, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const MATERIALIZER_VERSION = 'preset-content-v4-skill-roots'
export const DEFAULT_LIMITS = Object.freeze({
  treeEntries: 50000,
  files: 10000,
  depth: 24,
  fileBytes: 16 * 1024 * 1024,
  totalBytes: 128 * 1024 * 1024,
  manifestBytes: 512 * 1024,
  skillBytes: 256 * 1024,
  candidateBytes: 256 * 1024,
  candidateTotalBytes: 8 * 1024 * 1024,
})
export const digest = (value: string | NodeJS.ArrayBufferView) => createHash('sha256').update(value).digest('hex')
export const jsonBytes = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`)
const namePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const excludedDirectories = new Set([
  'test',
  'tests',
  'eval',
  'evals',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.cache',
  'cache',
  'caches',
  '.git',
  'node_modules',
  'test-results',
  'playwright-report',
])
export function safeRelative(value: unknown, label = 'path') {
  if (
    typeof value !== 'string' ||
    !value ||
    value.includes('\\') ||
    hasControlCharacters(value) ||
    path.posix.isAbsolute(value) ||
    /^[A-Za-z]:/.test(value) ||
    value.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw new Error(`Unsafe ${label}: ${JSON.stringify(value)}`)
  return value
}
export function contained(root: string, target: string) {
  root = path.resolve(root)
  target = path.resolve(target)
  const relative = path.relative(root, target)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw new Error('Path must be strictly contained in managed root')
  return target
}
export async function ordinaryDirectory(directory: string, { create = false }: { create?: boolean } = {}) {
  const absolute = path.resolve(directory)
  let current = path.parse(absolute).root
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    let stat
    try {
      stat = await lstat(current)
    } catch (error) {
      if (errorCode(error) !== 'ENOENT' || !create) throw error
      await mkdir(current, { mode: 0o700 })
      stat = await lstat(current)
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Expected ordinary directory: ${current}`)
  }
  return absolute
}
export async function ordinaryFile(file: string) {
  await ordinaryDirectory(path.dirname(file))
  const stat = await lstat(file)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Expected ordinary file: ${file}`)
  return stat
}
export function utf8(bytes: Buffer, label: string) {
  const text = bytes.toString('utf8')
  if (!Buffer.from(text).equals(bytes)) throw new Error(`${label} must be UTF-8`)
  return text
}
// The supported frontmatter is deliberately data-only: flat scalars and folded/literal text.
export function parseSkill(bytes: Buffer, expectedName: string): SkillMetadata {
  const text = utf8(bytes, `${expectedName}/SKILL.md`)
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!match) throw new Error(`Missing SKILL frontmatter: ${expectedName}`)
  const fields = new Map<string, string>()
  const lines = match[1]!.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!line.trim() || line.startsWith('#')) continue
    const field = /^([a-z][a-z0-9-]*):\s*(.*)$/.exec(line)
    if (!field || fields.has(field[1]!)) throw new Error(`Unsupported or duplicate SKILL frontmatter: ${expectedName}`)
    let value = field[2]!
    if (/^[|>][-+]?$/.test(value)) {
      const chunks: string[] = []
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]!) || !lines[i + 1]!.trim())) chunks.push(lines[++i]!)
      if (!chunks.length) throw new Error(`Empty SKILL block: ${expectedName}`)
      const indent = Math.min(...chunks.filter((item) => item.trim()).map((item) => /^\s*/.exec(item)![0].length))
      value = chunks
        .map((item) => item.slice(indent))
        .join(value.startsWith('>') ? ' ' : '\n')
        .trim()
    } else if (value.startsWith('"')) {
      try {
        const decoded: unknown = JSON.parse(value)
        if (typeof decoded !== 'string') throw new Error('Expected string scalar')
        value = decoded
      } catch {
        throw new Error(`Malformed SKILL scalar: ${expectedName}`)
      }
    } else if (value.startsWith("'")) {
      if (!/^'(?:[^']|'')*'$/.test(value)) throw new Error(`Malformed SKILL scalar: ${expectedName}`)
      value = value.slice(1, -1).replaceAll("''", "'")
    } else if (/^[[\]{},&*!%@`]|:\s/.test(value)) throw new Error(`Unsupported SKILL scalar: ${expectedName}`)
    else value = value.replace(/\s+#.*$/, '')
    fields.set(field[1]!, value)
  }
  if (
    fields.get('name') !== expectedName ||
    !namePattern.test(expectedName) ||
    typeof fields.get('description') !== 'string' ||
    !fields.get('description')!.trim()
  )
    throw new Error(`Invalid SKILL name/description: ${expectedName}`)
  const bool = (key: string, fallback: boolean) => {
    if (!fields.has(key)) return fallback
    if (!['true', 'false'].includes(fields.get(key)!)) throw new Error(`Invalid SKILL boolean ${key}: ${expectedName}`)
    return fields.get(key) === 'true'
  }
  return {
    name: expectedName,
    description: fields.get('description')!,
    invocation: {
      modelInvocable: !bool('disable-model-invocation', false),
      userInvocable: bool('user-invocable', true),
    },
  }
}
export function parseManifest(bytes: Buffer, coreSkillName = 'workspace-execution') {
  const value = objectValue(JSON.parse(utf8(bytes, 'Repository manifest')), 'repository manifest')
  if (value.schemaVersion !== 1 || !Array.isArray(value.skills)) throw new Error('Invalid repository manifest schema')
  const names = new Set<string>()
  return value.skills.map((raw: unknown): SkillRoute => {
    const skill = objectValue(raw, 'manifest skill')
    if (!skill || typeof skill.name !== 'string' || !namePattern.test(skill.name) || names.has(skill.name))
      throw new Error('Invalid or duplicate manifest skill name')
    names.add(skill.name)
    // The package owns the core entry. Its source route cannot replace that protocol.
    if (skill.name === coreSkillName) return { name: skill.name, core: true }
    return { name: skill.name, source: safeRelative(skill.source, 'skill source') }
  })
}
export function parseGitTree(bytes: Buffer, limits: MaterializerLimits = DEFAULT_LIMITS) {
  const entries = new Map<string, GitEntry>()
  for (const record of bytes.toString('utf8').split('\0').filter(Boolean)) {
    const match = /^(\d{6}) (blob|commit) ([a-f0-9]{40,64})\t([\s\S]+)$/.exec(record)
    if (!match) throw new Error('Unsupported Git tree record')
    const relative = safeRelative(match[4], 'Git tree path')
    if (entries.has(relative)) throw new Error('Duplicate Git tree path')
    if (relative.split('/').length > limits.depth) throw new Error('Git tree depth limit exceeded')
    entries.set(relative, { mode: match[1]!, type: match[2]!, oid: match[3]! })
    if (entries.size > limits.treeEntries) throw new Error('Git tree entry limit exceeded')
  }
  return entries
}
export function ordinaryEntry(entry: GitEntry | undefined, relative: string): asserts entry is GitEntry {
  if (!entry || (entry.type && entry.type !== 'blob') || !['100644', '100755'].includes(String(entry.mode)))
    throw new Error(`Symlink, submodule or special Git mode rejected: ${relative}`)
}
function excluded(relative: string) {
  const parts = relative.split('/')
  return (
    parts.some((part) => excludedDirectories.has(part)) ||
    /(?:^test_.*\.py$|_test\.py$|\.test\.[^.]+$|\.py[co]$|~$|\.sw[op]$)/.test(parts.at(-1)!)
  )
}

/** Read only Git blobs. No source checkout modules or build scripts are imported. */
export async function prepareSkills({
  entries,
  readBlob,
  manifestPath = '',
  selectionMode = 'repository',
  selectedSkills = [],
  coreSkillName = 'workspace-execution',
  limits: overrides = {},
  signal,
}: {
  entries: Map<string, GitEntry>
  readBlob?: ReadBlob
  manifestPath?: string
  selectionMode?: 'repository' | 'custom'
  selectedSkills?: string[]
  coreSkillName?: string
  limits?: Partial<MaterializerLimits>
  signal?: AbortSignal | undefined
}): Promise<PreparedSkills> {
  const limits = { ...DEFAULT_LIMITS, ...overrides }
  if (!(entries instanceof Map) || entries.size > limits.treeEntries) throw new Error('Git tree entry limit exceeded')
  if (
    !['repository', 'custom'].includes(selectionMode) ||
    !Array.isArray(selectedSkills) ||
    selectedSkills.some((name) => typeof name !== 'string' || !namePattern.test(name)) ||
    new Set(selectedSkills).size !== selectedSkills.length
  )
    throw new Error('Invalid skill selection')
  if (manifestPath) safeRelative(manifestPath, 'manifest path')
  const loaded = new Map<string, Buffer>()
  const resourceBudget = { total: 0, maximum: limits.totalBytes, counted: new Set<string>(), label: 'Skill resource' }
  const candidateBudget = {
    total: 0,
    maximum: limits.candidateTotalBytes,
    counted: new Set<string>(),
    label: 'Candidate discovery',
  }
  async function load(relative: string, maximum = limits.fileBytes, budget = resourceBudget) {
    signal?.throwIfAborted()
    const entry = entries.get(relative)
    ordinaryEntry(entry, relative)
    const cached = loaded.get(relative)
    const remaining = budget.maximum - budget.total
    // Bound remote reads before allocating. A rejected read does not consume budget or enter cache.
    const readMaximum = Math.min(maximum, limits.fileBytes, remaining)
    const bytes =
      cached ??
      Buffer.from(
        entry.bytes ??
          (await (readBlob
            ? readBlob(entry, relative, readMaximum)
            : Promise.reject(new Error(`Missing blob reader: ${relative}`)))),
      )
    if (bytes.length > maximum || bytes.length > limits.fileBytes)
      throw new Error(`File size limit exceeded: ${relative}`)
    if (!budget.counted.has(relative)) {
      if (bytes.length > remaining) throw new Error(`${budget.label} total size limit exceeded`)
      budget.total += bytes.length
      budget.counted.add(relative)
    }
    signal?.throwIfAborted()
    if (!cached) loaded.set(relative, bytes)
    return bytes
  }
  // A manifest is an optional, explicitly configured path declaration, never a default selection.
  const manifestBytes =
    manifestPath && entries.has(manifestPath) ? await load(manifestPath, limits.manifestBytes, candidateBudget) : null
  const manifest = manifestBytes ? parseManifest(manifestBytes, coreSkillName) : []
  const roots = new Map<string, Set<string>>()
  for (const relative of entries.keys()) {
    const match = /^(dsh\/skills|skills)\/([^/]+)(?:\/|$)/.exec(relative)
    if (!match || !namePattern.test(match[2]!)) continue
    const found = roots.get(match[2]!) ?? new Set<string>()
    found.add(match[1]!)
    roots.set(match[2]!, found)
  }
  const routes = new Map(manifest.map((item) => [item.name, item]))
  for (const [name, found] of roots) {
    if (name === coreSkillName) routes.set(name, { name, core: true })
    else if (found.has('dsh/skills')) routes.set(name, { name, source: `dsh/skills/${name}` })
    else if (!routes.has(name)) routes.set(name, { name, source: `skills/${name}` })
  }
  // A blocked DSH ancestor also blocks overrides inferred from fallback/explicit candidates.
  if (entries.has('dsh') || entries.has('dsh/skills'))
    for (const [name, route] of routes) if (!route.core) routes.set(name, { name, source: `dsh/skills/${name}` })
  const chosen = new Set(selectedSkills.filter((name) => name !== coreSkillName))
  const available: AvailableSkill[] = []
  for (const route of [...routes.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    if (route.core) {
      available.push({
        name: route.name,
        description: 'Package-owned workspace execution entry.',
        core: true,
        valid: true,
        selected: true,
      })
      continue
    }
    const candidate: AvailableSkill = {
      name: route.name,
      source: route.source!,
      description: '',
      valid: true,
      selected: chosen.has(route.name),
    }
    try {
      if (path.posix.basename(route.source!) !== route.name)
        throw new Error(`Skill directory must match name: ${route.name}`)
      const parts = route.source!.split('/')
      for (let length = 1; length <= parts.length; length++) {
        const ancestor = parts.slice(0, length).join('/')
        if (entries.has(ancestor)) throw new Error(`Symlink, submodule or special Git mode rejected: ${ancestor}`)
      }
      const subtree = [...entries].filter(([relative]) => relative.startsWith(`${route.source}/`))
      if (!subtree.length) throw new Error(`Missing skill directory: ${route.source}`)
      if (subtree.length > limits.files) throw new Error(`Skill file count limit exceeded: ${route.name}`)
      for (const [relative, entry] of subtree) {
        safeRelative(relative)
        ordinaryEntry(entry, relative)
        if (relative.split('/').length > limits.depth) throw new Error(`Skill depth limit exceeded: ${route.name}`)
      }
      const summary = parseSkill(
        await load(
          `${route.source}/SKILL.md`,
          candidate.selected ? limits.skillBytes : Math.min(limits.skillBytes, limits.candidateBytes),
          candidate.selected ? resourceBudget : candidateBudget,
        ),
        route.name,
      )
      candidate.description = summary.description
      candidate.invocation = summary.invocation
    } catch (error) {
      signal?.throwIfAborted()
      candidate.valid = false
      candidate.error = errorMessage(error)
    }
    available.push(candidate)
  }
  for (const name of chosen) {
    const candidate = available.find((item) => item.name === name)
    if (!candidate) {
      available.push({
        name,
        description: '',
        valid: false,
        selected: true,
        error: 'Selected skill missing from repository candidates',
      })
    }
  }
  const errors = available.filter((item) => item.selected && !item.valid)
  if (errors.length) {
    const error = new Error(
      `Selected skills invalid: ${errors.map((item) => `${item.name}: ${item.error}`).join('; ')}`,
    )
    Object.assign(error, { available })
    throw error
  }
  const output = new Map<string, { bytes: Buffer; mode: number }>([
    ['skills/package.json', { bytes: jsonBytes({ type: 'commonjs' }), mode: 0o444 }],
  ])
  const skills: MaterializedSkill[] = []
  for (const name of [...chosen].sort()) {
    const route = routes.get(name)!
    if (!route.source) throw new Error(`Missing source: ${name}`)
    const sourceRecords: SourceFileRecord[] = []
    const runtime = new Map<string, { bytes: Buffer; mode: number }>()
    for (const [relative, entry] of [...entries].sort(([a], [b]) => a.localeCompare(b))) {
      if (!relative.startsWith(`${route.source}/`)) continue
      const local = relative.slice(route.source.length + 1)
      const bytes = await load(relative)
      sourceRecords.push({ path: local, sha256: digest(bytes), mode: entry.mode })
      if (!excluded(local)) runtime.set(local, { bytes, mode: entry.mode === '100755' ? 0o555 : 0o444 })
    }
    const summary = parseSkill(runtime.get('SKILL.md')!.bytes, name)
    for (const [relative, file] of runtime) {
      if (
        path.posix.basename(relative) === 'package.json' &&
        objectValue(JSON.parse(utf8(file.bytes, `${name}/${relative}`)), 'skill package scope').type === 'module'
      )
        throw new Error(`ESM scope conflicts with CommonJS skills: ${name}/${relative}`)
      output.set(`skills/${name}/${relative}`, file)
    }
    const runtimeRecords = [...runtime].map(([relative, file]) => ({
      path: relative,
      sha256: digest(file.bytes),
      mode: file.mode,
    }))
    skills.push({
      ...summary,
      source: route.source,
      hash: digest(jsonBytes({ source: route.source, files: runtimeRecords })),
      sourceHash: digest(jsonBytes({ source: route.source, files: sourceRecords })),
      sourceFiles: sourceRecords,
      runtimeFiles: runtimeRecords,
    })
  }
  signal?.throwIfAborted()
  return {
    manifestHash: digest(
      jsonBytes({ manifest: manifestBytes ? digest(manifestBytes) : null, routes: [...routes.values()] }),
    ),
    skills,
    available,
    files: output,
  }
}

/** Publish callers own the staging directory; this function only writes strictly inside it. */
export async function writeMaterialized(prepared: Pick<PreparedSkills, 'files'>, directory: string) {
  await ordinaryDirectory(directory)
  if ((await readdir(directory)).length) throw new Error('Materialization staging directory must be empty')
  for (const [relative, file] of prepared.files) {
    safeRelative(relative, 'output path')
    const target = contained(directory, path.resolve(directory, relative))
    await ordinaryDirectory(path.dirname(target), { create: true })
    await writeFile(target, file.bytes, { flag: 'wx', mode: file.mode })
    await chmod(target, file.mode)
  }
}
export async function verifySnapshot(
  snapshot: SkillSnapshot,
  directory: string,
  { partial = false }: { partial?: boolean } = {},
) {
  const expectedRoot = contained(directory, path.join(directory, 'skills'))
  if (
    snapshot.skillRoot !== expectedRoot ||
    !Array.isArray(snapshot.skills) ||
    snapshot.skills.length > DEFAULT_LIMITS.files
  )
    throw new Error('Invalid snapshot root')
  await ordinaryDirectory(expectedRoot)
  const scopePath = path.join(expectedRoot, 'package.json')
  const scopeStat = await ordinaryFile(scopePath)
  if (
    scopeStat.size > 1024 ||
    (scopeStat.mode & 0o777) !== 0o444 ||
    !Buffer.from(await readFile(scopePath)).equals(jsonBytes({ type: 'commonjs' }))
  )
    throw new Error('Snapshot CommonJS scope integrity failed')
  const names = new Set<string>()
  let total = 0
  for (const skill of snapshot.skills) {
    if (!namePattern.test(skill.name) || names.has(skill.name)) throw new Error('Invalid snapshot skill name')
    names.add(skill.name)
    const skillDirectory = contained(expectedRoot, path.join(expectedRoot, skill.name))
    if (
      skill.path !== path.join(skillDirectory, 'SKILL.md') ||
      skill.resourceBase?.kind !== 'directory' ||
      skill.resourceBase.path !== skillDirectory ||
      !Array.isArray(skill.runtimeFiles) ||
      skill.runtimeFiles.length > DEFAULT_LIMITS.files
    )
      throw new Error('Invalid snapshot skill locator')
    const records: RuntimeFileRecord[] = [],
      expectedFiles = new Set<string>()
    for (const record of skill.runtimeFiles) {
      const local = safeRelative(record.path)
      if (
        expectedFiles.has(local) ||
        local.split('/').length > DEFAULT_LIMITS.depth ||
        ![0o444, 0o555].includes(record.mode)
      )
        throw new Error('Invalid snapshot file record')
      expectedFiles.add(local)
      const target = contained(skillDirectory, path.resolve(skillDirectory, local))
      const stat = await ordinaryFile(target)
      total += stat.size
      if (stat.size > DEFAULT_LIMITS.fileBytes || total > DEFAULT_LIMITS.totalBytes)
        throw new Error('Snapshot resource size limit exceeded')
      const bytes = await readFile(target)
      if (digest(bytes) !== record.sha256 || (stat.mode & 0o777) !== record.mode)
        throw new Error(`Snapshot integrity failed: ${skill.name}/${record.path}`)
      records.push(record)
    }
    if (!expectedFiles.has('SKILL.md')) throw new Error('Snapshot SKILL.md missing')
    const parsed = parseSkill(await readFile(skill.path), skill.name)
    if (
      parsed.description !== skill.description ||
      JSON.stringify(parsed.invocation) !== JSON.stringify(skill.invocation)
    )
      throw new Error('Snapshot summary integrity failed')
    let seen = 0
    async function walk(current: string, prefix = '', depth = 0) {
      if (depth > DEFAULT_LIMITS.depth) throw new Error('Snapshot depth limit exceeded')
      await ordinaryDirectory(current)
      for (const name of await readdir(current)) {
        safeRelative(name)
        const local = prefix ? `${prefix}/${name}` : name
        const target = contained(skillDirectory, path.join(current, name))
        const stat = await lstat(target)
        if (++seen > DEFAULT_LIMITS.treeEntries || stat.isSymbolicLink())
          throw new Error('Snapshot tree integrity failed')
        if (stat.isDirectory()) await walk(target, local, depth + 1)
        else if (!stat.isFile() || !expectedFiles.has(local))
          throw new Error(`Snapshot unexpected resource: ${skill.name}/${local}`)
      }
    }
    await walk(skillDirectory)
    const hashInput = snapshot.schemaVersion === 1 ? records : { source: skill.source, files: records }
    if (digest(jsonBytes(hashInput)) !== skill.hash) throw new Error(`Snapshot hash failed: ${skill.name}`)
  }
  if (!partial) {
    for (const name of await readdir(expectedRoot))
      if (name !== 'package.json' && !names.has(name)) throw new Error('Snapshot unexpected skill directory')
    for (const name of await readdir(directory))
      if (!['skills', 'snapshot.json'].includes(name)) throw new Error('Snapshot unexpected root resource')
  }
  return snapshot
}
