import assert from 'node:assert/strict'
import { chmod, cp, lstat, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { PresetSourceController } from '../src/config.js'
import { PresetRuntime } from '../src/preset-runtime.js'
import { RepositoryCache } from '../src/repository-cache.js'
import { buildTar } from './helpers/tar.js'
import { digest, jsonBytes } from '../src/skill-materializer.js'
import type { CommandRunner, PresetSourceConfig, SkillSnapshot } from '../src/types.js'

// Real git and tarball work: the 10s unit-test bound fails on a loaded CI runner where several
// Check runs share the machine, so this file declares its own budget.
vi.setConfig({ testTimeout: 120_000 })

const skill = (name: string, body = `Original ${name}`) =>
  `---\nname: ${name}\ndescription: Fixture ${name}\n---\n\n${body}\n`
const originalFiles = {
  'skills/alpha/SKILL.md': skill('alpha'),
  'skills/alpha/references/guide.md': 'Original alpha resource',
  'skills/beta/SKILL.md': skill('beta'),
  'skills/beta/scripts/run.sh': 'echo original beta\n',
}
const mixedFiles = {
  'skills/alpha/SKILL.md': skill('alpha', 'New root must not be used'),
  'skills/alpha/references/guide.md': 'New root resource must not be used',
  'dsh/skills/alpha/README.md': 'Invalid override: no SKILL.md',
}

/** Fake Git transport, real cache/materializer/persistence, wholly owned temporary directories. */
async function mixedFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'preset-mixed-retention-')))
  const controllers: PresetSourceController[] = []
  const runtimes: PresetRuntime[] = []
  const caches: RepositoryCache[] = []
  onTestFinished(async () => {
    for (const runtime of runtimes.reverse()) await runtime.dispose()
    for (const controller of controllers.reverse()) await controller.dispose()
    for (const cache of caches.reverse()) await cache.dispose()
    const checked = await realpath(root)
    assert.equal(checked, root)
    assert.equal(dirname(checked), await realpath(tmpdir()))
    assert.ok(basename(checked).startsWith('preset-mixed-retention-'))
    async function writable(directory: string) {
      await chmod(directory, 0o700)
      for (const name of await readdir(directory)) {
        const child = join(directory, name)
        const stat = await lstat(child)
        if (stat.isDirectory() && !stat.isSymbolicLink()) await writable(child)
      }
    }
    await writable(checked)
    await rm(checked, { recursive: true })
  })
  let commit = '',
    tree = ''
  let blobs = new Map<string, Buffer>()
  const origins = new Map<string, string>()
  const calls: string[][] = []
  let archiveFiles: Record<string, Buffer> = {}
  const generation = (files: Record<string, string>, digit: string) => {
    commit = digit.repeat(40)
    blobs = new Map()
    archiveFiles = Object.fromEntries(Object.entries(files).map(([path, text]) => [path, Buffer.from(text)]))
    tree = Object.entries(files)
      .map(([path, text]) => {
        const bytes = Buffer.from(text),
          oid = digest(bytes).slice(0, 40)
        blobs.set(oid, bytes)
        return `100644 blob ${oid}\t${path}\0`
      })
      .join('')
  }
  generation(originalFiles, '1')
  const run: CommandRunner = async (argv, cwd, options) => {
    assert.ok(cwd.startsWith(`${root}/`))
    options?.signal?.throwIfAborted()
    calls.push([...argv])
    const args = argv.slice(1)
    let stdout: string | Buffer = ''
    if (args[0] === 'init' || args[0] === 'fetch') {
      // Transport only; repository ownership and materialization are exercised by production code.
    } else if (args[0] === 'remote' && args[1] === 'add') origins.set(dirname(cwd), args[3]!)
    else if (args[0] === 'remote' && args[1] === 'get-url') stdout = origins.get(dirname(cwd))!
    else if (args[0] === 'rev-parse' && ['--git-dir', '--git-common-dir'].includes(args[1]!)) stdout = '.'
    else if (args[0] === 'rev-parse' && args[1] === '--is-bare-repository') stdout = 'true'
    else if (args[0] === 'rev-parse' && args[1] === '--verify') stdout = commit
    else if (args[0] === 'ls-tree') stdout = tree
    else if (args[0] === 'archive') stdout = buildTar(archiveFiles)
    else if (args[0] === 'cat-file' && args[1] === '-s') stdout = String(blobs.get(args[2]!)!.length)
    else if (args[0] === 'cat-file' && args[1] === 'blob') stdout = blobs.get(args[2]!)!
    else throw new Error(`Unexpected fixture command: ${argv.join(' ')}`)
    return { stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), exitCode: 0 }
  }
  const config = {
    repository: 'https://fixture.invalid/original.git',
    cacheRoot: join(root, 'cache'),
    autoSync: false,
    presetManifestPath: 'dsh/presets',
  }
  const make = async (overrides: Partial<PresetSourceConfig> = {}) => {
    const controller = new PresetSourceController({
      config: { ...config, ...overrides },
      createCache: (value) => new RepositoryCache({ ...value, run }),
    })
    controllers.push(controller)
    await controller.initialize()
    const runtime = new PresetRuntime(controller)
    runtimes.push(runtime)
    return { controller, runtime }
  }
  const exact = (controller: PresetSourceController, names: string[]) => {
    const cache = (controller.cache as RepositoryCache).forSelection(names)
    caches.push(cache)
    return cache
  }
  return { root, calls, generation, make, exact }
}

async function snapshotBytes(snapshot: SkillSnapshot) {
  return Promise.all([
    readFile(snapshot.metadataPath),
    ...snapshot.skills.flatMap((item) =>
      item.runtimeFiles.map((file) => readFile(join(item.resourceBase.path, file.path))),
    ),
  ])
}

describe('mixed deletion and invalid override retention', () => {
  it('cold restores the original exact generation without rewriting history, then materializes repaired survivors', async () => {
    const f = await mixedFixture()
    const warm = await f.make()
    await warm.controller.sync({})
    const original = (await warm.runtime.ensureForSkills(['alpha', 'beta']))!
    const bytes = await snapshotBytes(original)
    f.generation(mixedFiles, '2')
    await warm.controller.sync({})
    expect(warm.controller.current()!.available).toEqual([
      expect.objectContaining({ name: 'alpha', valid: false, source: 'dsh/skills/alpha' }),
    ])
    await expect(warm.runtime.ensureForSkills(['alpha', 'beta'])).rejects.toThrow('Invalid repository skills: alpha')
    expect(warm.runtime.currentForSkills(['alpha', 'beta'])?.id).toBe(original.id)
    await warm.runtime.dispose()
    await warm.controller.dispose()

    const calls = f.calls.length
    const cold = await f.make()
    await expect(cold.runtime.ensureForSkills(['beta', 'alpha'])).rejects.toThrow('Invalid repository skills: alpha')
    expect(f.calls.length).toBe(calls)
    expect(cold.runtime.currentForSkills(['alpha', 'beta'])?.id).toBe(original.id)
    expect(cold.runtime.currentForSkills(['alpha', 'beta'])?.skills.map(({ name }) => name)).toEqual(['alpha', 'beta'])
    const exact = f.exact(cold.controller, ['alpha', 'beta'])
    expect((await exact.initialize())?.id).toBe(original.id)
    expect((await exact.readSnapshot(original.id)).skills).toHaveLength(2)
    expect(await snapshotBytes(original)).toEqual(bytes)

    f.generation(
      {
        ...mixedFiles,
        'dsh/skills/alpha/SKILL.md': skill('alpha', 'Repaired DSH alpha'),
        'dsh/skills/alpha/references/guide.md': 'Repaired DSH resource',
      },
      '3',
    )
    await cold.controller.sync({})
    const repaired = (await cold.runtime.ensureForSkills(['alpha', 'beta']))!
    expect(repaired.id).not.toBe(original.id)
    expect(repaired.skills.map(({ name }) => name)).toEqual(['alpha'])
    expect(repaired.skills[0]!.source).toBe('dsh/skills/alpha')
    expect(await readFile(repaired.skills[0]!.path, 'utf8')).toContain('Repaired DSH alpha')
    expect(await exact.readSnapshot(original.id)).toMatchObject({ id: original.id })
    expect(await snapshotBytes(original)).toEqual(bytes)
  })

  it('does not borrow valid same-name bytes from another exact selection', async () => {
    const f = await mixedFixture()
    const warm = await f.make()
    await warm.controller.sync({})
    await warm.runtime.ensureForSkills(['alpha'])
    f.generation(mixedFiles, '2')
    await warm.controller.sync({})
    await warm.runtime.dispose()
    await warm.controller.dispose()
    const cold = await f.make()
    await expect(cold.runtime.ensureForSkills(['alpha', 'beta'])).rejects.toThrow('Invalid repository skills')
    expect(cold.runtime.currentForSkills(['alpha', 'beta'])).toBeNull()
  })

  it('does not carry a reduced healthy selection into an invalid requested tuple without exact history', async () => {
    const f = await mixedFixture()
    f.generation({ 'skills/alpha/SKILL.md': skill('alpha') }, '1')
    const warm = await f.make()
    await warm.controller.sync({})
    expect((await warm.runtime.ensureForSkills(['alpha', 'beta']))?.skills.map(({ name }) => name)).toEqual(['alpha'])
    f.generation(mixedFiles, '2')
    await warm.controller.sync({})
    await expect(warm.runtime.ensureForSkills(['alpha', 'beta'])).rejects.toThrow('Invalid repository skills')
    expect(warm.runtime.currentForSkills(['alpha', 'beta'])).toBeNull()
  })

  it('requires integrity of the full exact snapshot including the deleted skill resources', async () => {
    const f = await mixedFixture()
    const warm = await f.make()
    await warm.controller.sync({})
    const original = (await warm.runtime.ensureForSkills(['alpha', 'beta']))!
    f.generation(mixedFiles, '2')
    await warm.controller.sync({})
    await warm.runtime.dispose()
    await warm.controller.dispose()
    const beta = original.skills.find(({ name }) => name === 'beta')!
    const path = join(beta.resourceBase.path, 'scripts/run.sh')
    assert.ok(path.startsWith(`${f.root}/cache/snapshots/${original.id}/`))
    await readFile(path)
    await chmod(path, 0o644)
    await writeFile(path, 'corrupted deleted resource')
    await chmod(path, 0o444)
    const cold = await f.make()
    await expect(cold.runtime.ensureForSkills(['alpha', 'beta'])).rejects.toThrow('Invalid repository skills')
    expect(cold.runtime.currentForSkills(['alpha', 'beta'])).toBeNull()
    const exact = f.exact(cold.controller, ['alpha', 'beta'])
    expect(await exact.initialize()).toBeNull()
    expect(exact.status().state).toBe('unavailable')
  })

  it('restores schema 1 exact history read-only during mixed failure and leaves it intact after repair', async () => {
    const f = await mixedFixture()
    const warm = await f.make()
    await warm.controller.sync({})
    const original = (await warm.runtime.ensureForSkills(['alpha', 'beta']))!
    const originalBytes = await snapshotBytes(original)
    const legacy = structuredClone(original)
    legacy.schemaVersion = 1
    legacy.engineHash = digest('historical materializer')
    for (const item of legacy.skills) {
      item.hash = digest(jsonBytes(item.runtimeFiles))
      item.sourceHash = digest(jsonBytes(item.sourceFiles))
    }
    legacy.id = digest(
      jsonBytes({
        stateKey: legacy.stateKey,
        engineHash: legacy.engineHash,
        commit: legacy.commit,
        manifestHash: legacy.manifestHash,
        catalogHash: legacy.catalogHash,
      }),
    )
    const legacyRoot = join(f.root, 'cache', 'snapshots', legacy.id)
    assert.ok(dirname(original.metadataPath).startsWith(`${f.root}/cache/snapshots/`))
    assert.ok(legacyRoot.startsWith(`${f.root}/cache/snapshots/`))
    await cp(dirname(original.metadataPath), legacyRoot, { recursive: true })
    legacy.skillRoot = join(legacyRoot, 'skills')
    legacy.metadataPath = join(legacyRoot, 'snapshot.json')
    for (const item of legacy.skills) {
      item.path = join(legacy.skillRoot, item.name, 'SKILL.md')
      item.resourceBase.path = join(legacy.skillRoot, item.name)
    }
    await readFile(legacy.metadataPath)
    await chmod(legacy.metadataPath, 0o644)
    await writeFile(legacy.metadataPath, jsonBytes(legacy))
    await chmod(legacy.metadataPath, 0o444)
    const exact = f.exact(warm.controller, ['alpha', 'beta'])
    await exact.initialize()
    const state = JSON.parse(await readFile(exact.statePath, 'utf8'))
    state.snapshotId = legacy.id
    await writeFile(exact.statePath, jsonBytes(state))
    const legacyBytes = await snapshotBytes(legacy)
    f.generation(mixedFiles, '2')
    await warm.controller.sync({})
    await warm.runtime.dispose()
    await warm.controller.dispose()
    const calls = f.calls.length
    const cold = await f.make()
    await expect(cold.runtime.ensureForSkills(['alpha', 'beta'])).rejects.toThrow('Invalid repository skills')
    expect(cold.runtime.currentForSkills(['alpha', 'beta'])).toMatchObject({ id: legacy.id, schemaVersion: 1 })
    expect(f.calls.length).toBe(calls)
    expect(await snapshotBytes(legacy)).toEqual(legacyBytes)
    expect(await snapshotBytes(original)).toEqual(originalBytes)
    f.generation({ 'dsh/skills/alpha/SKILL.md': skill('alpha', 'Repaired alpha') }, '3')
    await cold.controller.sync({})
    expect((await cold.runtime.ensureForSkills(['alpha', 'beta']))?.schemaVersion).toBe(2)
    expect(await snapshotBytes(legacy)).toEqual(legacyBytes)
    expect(await snapshotBytes(original)).toEqual(originalBytes)
  })

  it.each(['repository', 'branch', 'cacheRoot'] as const)('does not recover another %s identity', async (identity) => {
    const f = await mixedFixture()
    const warm = await f.make()
    await warm.controller.sync({})
    await warm.runtime.ensureForSkills(['alpha', 'beta'])
    f.generation(mixedFiles, '2')
    const overrides = {
      repository: { repository: 'https://fixture.invalid/foreign.git' },
      branch: { branch: 'foreign' },
      cacheRoot: { cacheRoot: join(f.root, 'foreign-cache') },
    }[identity]
    const foreign = await f.make(overrides)
    await foreign.controller.sync({})
    await expect(foreign.runtime.ensureForSkills(['alpha', 'beta'])).rejects.toThrow('Invalid repository skills')
    expect(foreign.runtime.currentForSkills(['alpha', 'beta'])).toBeNull()
    await foreign.runtime.dispose()
    await foreign.controller.dispose()
    const cold = await f.make(overrides)
    await expect(cold.runtime.ensureForSkills(['alpha', 'beta'])).rejects.toThrow('Invalid repository skills')
    expect(cold.runtime.currentForSkills(['alpha', 'beta'])).toBeNull()
  })

  it('explicit [] and all deleted remain empty rather than loading the old exact generation', async () => {
    const f = await mixedFixture()
    const warm = await f.make()
    await warm.controller.sync({})
    await warm.runtime.ensureForSkills(['alpha', 'beta'])
    f.generation({}, '2')
    await warm.controller.sync({})
    await warm.runtime.dispose()
    await warm.controller.dispose()
    const cold = await f.make()
    const calls = f.calls.length
    expect(await cold.runtime.ensureForSkills([])).toBeNull()
    expect(cold.runtime.currentForSkills([])).toBeNull()
    expect((await cold.runtime.ensureForSkills(['alpha', 'beta']))?.skills).toEqual([])
    expect(cold.runtime.currentForSkills(['alpha', 'beta'])?.skills).toEqual([])
    expect(f.calls.length).toBe(calls)
  })
})
