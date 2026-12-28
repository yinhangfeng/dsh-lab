import type { CommandRunner } from '../src/types.js'
import { errorCode } from '../src/types.js'
import assert from 'node:assert/strict'
import { chmod, mkdir, readFile, readdir, rm, stat, writeFile, symlink, rename } from 'node:fs/promises'
import path from 'node:path'
import { test, vi } from 'vitest'
import {
  RepositoryCache,
  describeResource,
  repositorySegments,
  runCommand,
  validateRepository,
  validateBranch,
} from '../src/repository-cache.js'
import { digest, jsonBytes } from '../src/skill-materializer.js'
import { parseCatalog } from '../src/preset-definition.js'
import { cacheFixture, skillText } from './helpers/cache-fixture.js'

// Real git and tarball work: the 10s unit-test bound fails on a loaded CI runner where several
// Check runs share the machine, so this file declares its own budget.
vi.setConfig({ testTimeout: 120_000 })

test('one archive read replaces a subprocess per file', async () => {
  const f = await cacheFixture()
  await f.put('dsh/skills/sample/SKILL.md', skillText('sample', 'DSH bundle'))
  await f.put('dsh/skills/sample/references/deep.md', 'deep reference')
  await f.commit('archive reads')
  const selection = new RepositoryCache({ ...f.options, selectedSkills: ['sample'] })
  const before = f.calls.length
  await selection.sync()
  const spawns = f.calls.slice(before)
  // Two files used to mean four `cat-file` spawns; the whole tree now travels in one command.
  assert.equal(spawns.filter(({ argv }) => argv[1] === 'archive').length, 1)
  assert.equal(spawns.filter(({ argv }) => argv[1] === 'cat-file').length, 0)
  const snapshot = selection.current()
  assert.ok(snapshot?.skills[0]?.runtimeFiles.some(({ path }) => path === 'references/deep.md'))
})
test('a publish leaves the snapshot sealed read-only without renaming a read-only staging root', async () => {
  const f = await cacheFixture()
  await f.put('dsh/skills/sample/SKILL.md', skillText('sample'))
  await f.put('dsh/skills/sample/references/deep.md', 'deep reference')
  await f.commit('sealed publish')
  const cache = new RepositoryCache({ ...f.options, selectedSkills: ['sample'] })
  const snapshot = await cache.sync()
  // macOS refuses rename(2) on a directory the caller cannot write, so sealing the staging root
  // before the publish failed the whole sync there. The seal therefore has to land on the published
  // root: these assertions fail if it is dropped instead of moved.
  const root = path.dirname(snapshot.skillRoot)
  assert.equal((await stat(root)).mode & 0o777, 0o555, 'published root must be read-only')
  assert.equal((await stat(snapshot.skillRoot)).mode & 0o777, 0o555, 'skills root must be read-only')
  assert.equal(
    (await stat(path.dirname(snapshot.skills[0]!.path))).mode & 0o777,
    0o555,
    'skill directory must be read-only',
  )
  assert.equal((await stat(snapshot.metadataPath)).mode & 0o777, 0o444, 'metadata must be read-only')
  assert.deepEqual(
    (await readdir(path.dirname(root))).filter((name) => name.startsWith('.staging-')),
    [],
    'a successful publish must not leave a staging directory behind',
  )
  // The seal has to stay compatible with reuse: the next sync reads the published generation back
  // instead of republishing it, so a root sealed too early or too late shows up here.
  assert.equal((await cache.sync()).id, snapshot.id)
})
test('metadata cache discovers standard roots without manifest or resource reads and selections resolve one DSH bundle', async () => {
  const f = await cacheFixture()
  await f.git(['rm', 'dsh/skills.json'])
  await f.put('dsh/skills/sample/SKILL.md', skillText('sample', 'DSH bundle'))
  await f.put('dsh/skills/only/SKILL.md', skillText('only'))
  await f.commit('standard roots')
  const resourceOid = await f.git(['hash-object', 'skills/sample/vendor/parser.js'])
  const cache = new RepositoryCache({ ...f.options, selectedSkills: [] })
  const discovered = await cache.sync()
  assert.equal(discovered.skills.length, 0)
  assert.deepEqual(
    discovered.available.map(({ name }) => name),
    ['only', 'sample'],
  )
  assert.ok(!f.calls.some(({ argv }) => argv[1] === 'cat-file' && argv.at(-1) === resourceOid))
  const selection = cache.forSelection(['sample'])
  const resolved = await selection.sync()
  assert.equal(resolved.skills[0]!.source, 'dsh/skills/sample')
  assert.ok(!resolved.skills[0]!.runtimeFiles.some(({ path }) => path === 'vendor/parser.js'))
  await f.put('dsh/skills/sample/SKILL.md', skillText('other'))
  await f.commit('invalid override')
  await assert.rejects(selection.sync(), /Selected skills invalid/)
  assert.equal(selection.current()!.id, resolved.id)
  assert.equal(selection.available().find(({ name }) => name === 'sample')!.valid, false)
  const restored = cache.forSelection(['sample'])
  assert.equal((await restored.initialize())!.id, resolved.id)
  assert.equal(restored.status().state, 'stale')
})

test('repository segments derive one stable managed path from every supported URL form', () => {
  const expected = ['github.com', 'example', 'dsh-presets']
  for (const url of [
    'git@github.com:example/dsh-presets.git',
    'https://github.com/example/dsh-presets.git',
    'ssh://git@github.com/example/dsh-presets.git',
  ])
    assert.deepEqual(repositorySegments(url), expected, url)
  // A local fixture URL has no host/owner/repository shape, so it falls back to its digest.
  assert.deepEqual(repositorySegments('file:///tmp/x/remote.git'), ['local', digest('file:///tmp/x/remote.git')])
  assert.deepEqual(repositorySegments('https://git.example.com'), ['repo', digest('https://git.example.com')])
})

test('a cold cache clones bare into its managed directory and needs no external tool', async () => {
  const f = await cacheFixture(),
    cache = new RepositoryCache(f.options)
  const snapshot = await cache.sync()
  assert.equal(snapshot.skills.length, 1)
  // The cache used to ask `gwm` for the locator and the clone, which tied a user-global cache to
  // whatever workspace layout that tool's configuration described.
  assert.ok(!f.calls.some(({ argv }) => argv[0] === 'gwm'))
  const repo = await cache.repositoryPath(new AbortController().signal)
  assert.ok(repo.startsWith(`${cache.cloneDir}${path.sep}`), repo)
  const bare = await runCommand(['git', 'rev-parse', '--is-bare-repository'], repo)
  assert.equal(bare.stdout.toString().trim(), 'true')
})

test('a cancelled synchronization keeps the previous status instead of recording a failure', async () => {
  const f = await cacheFixture()
  const snapshot = await new RepositoryCache(f.options).sync()
  const controller = new AbortController()
  // Cancel while the fetch is in flight, which is what closing the settings panel used to do.
  const cancelled = new RepositoryCache({
    ...f.options,
    run: async (argv, cwd, options) => {
      if (argv[0] === 'git' && argv[1] === 'fetch') controller.abort()
      return runCommand(argv, cwd, options)
    },
  })
  await assert.rejects(cancelled.sync({ signal: controller.signal }))
  const status = cancelled.status()
  assert.equal(status.state, 'ready')
  assert.equal(status.error, null)
  assert.ok(status.lastSuccess)
  // The cancelled attempt still recorded when it was tried, and the source stays usable.
  assert.ok(status.lastAttempt)
  assert.equal((await new RepositoryCache(f.options).sync()).id, snapshot.id)
})

test('a clone that cannot complete leaves neither a staging directory nor a checkout', async () => {
  const f = await cacheFixture(),
    cache = new RepositoryCache({ ...f.options, repository: path.join(f.root, 'missing.git') })
  await assert.rejects(cache.sync())
  assert.deepEqual(await readdir(cache.cloneDir), ['local'])
  assert.deepEqual(await readdir(path.join(cache.cloneDir, 'local')), [])
})

test('user global Git configuration stays visible so configured proxies apply', async () => {
  const f = await cacheFixture()
  const cache = new RepositoryCache({ ...f.options, selectedSkills: ['sample'] })
  await cache.sync()
  const env = f.calls.find(({ argv }) => argv[0] === 'git')!.env!
  const home = path.join(f.root, 'home')
  await mkdir(home, { recursive: true })
  await writeFile(
    path.join(home, '.gitconfig'),
    '[http "https://github.com"]\n\tproxy = http://proxy.example.invalid:7890\n',
  )
  const result = await runCommand(['git', 'config', '--get', 'http.https://github.com.proxy'], f.root, {
    env: { ...env, HOME: home },
  })
  assert.equal(result.exitCode, 0, result.stderr?.toString())
  assert.equal(result.stdout.toString().trim(), 'http://proxy.example.invalid:7890')
})

test('initialization is offline; first sync atomically materializes and restart reuses verified snapshot', async () => {
  const f = await cacheFixture(),
    cache = new RepositoryCache(f.options)
  assert.equal(await cache.initialize(), null)
  assert.equal(f.calls.length, 0)
  const snapshot = await cache.sync()
  assert.equal(snapshot.skills.length, 1)
  assert.equal(snapshot.skills[0]!.path, path.join(snapshot.skillRoot, 'sample/SKILL.md'))
  assert.match(await readFile(snapshot.skills[0]!.path, 'utf8'), /Original/)
  assert.ok(!f.calls.some(({ argv }) => ['update', 'reset', 'checkout'].some((arg) => argv.includes(arg))))
  const fetch = f.calls.find(({ argv }) => argv[0] === 'git' && argv[1] === 'fetch')
  assert.match(fetch!.argv.at(-1)!, /^\+refs\/heads\/master:refs\/preset-cache\/[a-f0-9]{64}$/)
  assert.ok(fetch!.argv.includes('--no-recurse-submodules'))
  assert.ok(fetch!.argv.includes('--no-write-fetch-head'))
  assert.ok(
    f.calls.every(
      ({ env }) =>
        env!.GIT_TERMINAL_PROMPT === '0' &&
        env!.GIT_CONFIG_GLOBAL === undefined &&
        env!.GIT_CONFIG_SYSTEM === undefined &&
        env!.GIT_CONFIG_NOSYSTEM === undefined,
    ),
  )
  const injectedConfig = new Map<string, string | undefined>()
  for (let index = 0; index < Number(f.calls[0]!.env!.GIT_CONFIG_COUNT); index += 1)
    injectedConfig.set(f.calls[0]!.env![`GIT_CONFIG_KEY_${index}`]!, f.calls[0]!.env![`GIT_CONFIG_VALUE_${index}`])
  assert.equal(injectedConfig.get('core.hooksPath'), '/dev/null')
  assert.equal(injectedConfig.get('core.fsmonitor'), 'false')
  assert.equal(injectedConfig.get('protocol.ext.allow'), 'never')
  const before = f.calls.length
  const restored = new RepositoryCache(f.options)
  assert.equal((await restored.initialize())!.id, snapshot.id)
  assert.equal(f.calls.length, before)
  const described = await describeResource(snapshot.skills[0]!.resourceBase.path, f.cacheRoot)
  assert.equal(described!.hash, snapshot.skills[0]!.hash)
  assert.equal(described!.commit, snapshot.commit)
  assert.equal(await describeResource(f.source, f.cacheRoot), null)
  assert.equal((await cache.sync())!.id, snapshot.id)
})

test('resource-only update changes hash and keeps old resource base accessible', async () => {
  const f = await cacheFixture(),
    cache = new RepositoryCache(f.options)
  const first = await cache.sync()
  await f.put('skills/sample/vendor/parser.js', 'module.exports = { changed: true };\n')
  const commit = await f.commit()
  const second = await cache.sync()
  assert.equal(second.commit, commit)
  assert.notEqual(second.id, first.id)
  assert.notEqual(second.skills[0]!.hash, first.skills[0]!.hash)
  assert.equal(
    await readFile(path.join(first.skills[0]!.resourceBase.path, 'vendor/parser.js'), 'utf8'),
    'module.exports = {};\n',
  )
  assert.equal((await cache.describeResource(first.skills[0]!.resourceBase.path))!.hash, first.skills[0]!.hash)
})

test('invalid same-name DSH override preserves old pointer and records stale state', async () => {
  const f = await cacheFixture(),
    cache = new RepositoryCache(f.options)
  const first = await cache.sync()
  await f.put('dsh/skills/sample/SKILL.md', skillText('other', 'Changed'))
  await f.commit()
  await assert.rejects(cache.sync(), /Selected skills invalid/)
  assert.equal(cache.current()!.id, first.id)
  assert.equal(cache.status().state, 'stale')
  const restored = new RepositoryCache(f.options)
  assert.equal((await restored.initialize())!.id, first.id)
  assert.equal(restored.status().state, 'stale')
  const state = JSON.parse(await readFile(cache.statePath, 'utf8'))
  assert.equal(state.snapshotId, first.id)
  assert.ok(!(await readdir(path.join(f.cacheRoot, 'snapshots'))).some((name) => name.startsWith('.staging-')))
})

test('branch switching, exact remote deletion and force update never reset checkout', async () => {
  const f = await cacheFixture(),
    master = new RepositoryCache(f.options)
  const first = await master.sync()
  await f.git(['checkout', '-b', 'feature/skills'])
  await f.put('skills/sample/vendor/parser.js', 'feature')
  const featureCommit = await f.commit('feature', 'feature/skills')
  const feature = new RepositoryCache({ ...f.options, branch: 'feature/skills' })
  assert.equal(await feature.initialize(), null)
  assert.equal((await feature.sync()).commit, featureCommit)
  await f.git(['push', 'origin', '--delete', 'feature/skills'])
  await assert.rejects(feature.sync(), /failed/)
  assert.equal(feature.current()!.commit, featureCommit)
  await f.git(['reset', '--hard', first.commit])
  await f.put('skills/sample/vendor/parser.js', 'new master')
  const newer = await f.commit('advance master')
  assert.equal((await master.sync()).commit, newer)
  await f.git(['reset', '--hard', first.commit])
  await f.git(['push', '--force', 'origin', 'HEAD:master'])
  assert.equal((await master.sync()).commit, first.commit)
  assert.ok(!f.calls.some(({ argv }) => argv.includes('reset') || argv.includes('checkout')))
})

test('exact empty and missing choices stay exact; old sources without a manifest still work', async () => {
  const f = await cacheFixture()
  const empty = new RepositoryCache({ ...f.options, selectionMode: 'custom', selectedSkills: [] })
  assert.equal((await empty.sync()).skills.length, 0)
  const absent = new RepositoryCache({ ...f.options, selectionMode: 'custom', selectedSkills: ['absent'] })
  await assert.rejects(absent.sync(), /absent/)
  assert.equal(absent.available().find((skill) => skill.name === 'absent')!.selected, true)
  assert.equal(absent.current(), null)
  await f.git(['rm', 'dsh/skills.json'])
  await f.commit()
  assert.equal((await empty.sync()).skills.length, 0)
  assert.equal((await new RepositoryCache({ ...f.options, manifestPath: 'dsh/skills.json' }).sync()).skills.length, 1)
})

test('source-scoped filesystem locks reject overlapping instances; same cache requests coalesce', async () => {
  const f = await cacheFixture()
  let entered!: () => void, release!: () => void
  const atFetch = new Promise<void>((resolve) => {
    entered = resolve
  })
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const slowRun: CommandRunner = async (argv, cwd, options) => {
    if (argv[0] === 'git' && argv[1] === 'fetch') {
      entered()
      await gate
    }
    return f.run(argv, cwd, options)
  }
  const cache = new RepositoryCache({ ...f.options, run: slowRun })
  const first = cache.sync()
  assert.equal(cache.sync(), first)
  await atFetch
  const second = new RepositoryCache(f.options)
  await assert.rejects(second.sync(), (error: unknown) => errorCode(error) === 'RESOURCE_BUSY')
  release()
  const snapshot = await first
  assert.equal(snapshot.skills.length, 1)
  assert.deepEqual(await readdir(path.join(f.cacheRoot, 'state/locks')), [])
})

test('operation cancellation and bounded process timeout settle and release owned lock', async () => {
  const f = await cacheFixture()
  let entered!: () => void
  const atFetch = new Promise<void>((resolve) => {
    entered = resolve
  })
  const slowRun: CommandRunner = async (argv, cwd, options) => {
    if (argv[0] === 'git' && argv[1] === 'fetch') {
      entered()
      return runCommand([process.execPath, '-e', 'setInterval(() => {}, 1000)'], cwd, options)
    }
    return f.run(argv, cwd, options)
  }
  const cache = new RepositoryCache({ ...f.options, run: slowRun })
  const controller = new AbortController()
  const pending = cache.sync({ signal: controller.signal })
  await atFetch
  controller.abort(new Error('Fixture cancellation'))
  await assert.rejects(pending, /Fixture cancellation/)
  assert.equal(cache.current(), null)
  assert.equal(cache.status().state, 'unavailable')
  assert.deepEqual(await readdir(path.join(f.cacheRoot, 'state/locks')), [])
  const timed = new RepositoryCache({ ...f.options, run: slowRun, timeoutMs: 30 })
  await assert.rejects(timed.sync(), /timeout|aborted/i)
  let disposedEntered!: () => void
  const atDisposedFetch = new Promise<void>((resolve) => {
    disposedEntered = resolve
  })
  const disposedRun: CommandRunner = async (argv, cwd, options) => {
    if (argv[0] === 'git' && argv[1] === 'fetch') {
      disposedEntered()
      return runCommand([process.execPath, '-e', 'setInterval(() => {}, 1000)'], cwd, options)
    }
    return f.run(argv, cwd, options)
  }
  const disposed = new RepositoryCache({ ...f.options, run: disposedRun })
  const work = disposed.sync()
  await atDisposedFetch
  disposed.dispose()
  await assert.rejects(work, /disposed/)
  assert.deepEqual(await readdir(path.join(f.cacheRoot, 'state/locks')), [])
})

test('cache source identity, dirty checkout and unsafe URL/branch fail conservatively', async () => {
  const f = await cacheFixture()
  assert.throws(() => new RepositoryCache({ ...f.options, allowLocalRepository: false }), /SSH or HTTPS/)
  for (const value of [
    'https://user:secret@example.invalid/repo.git',
    'file:///tmp/repo',
    'ext::sh',
    'ext::sh -c evil',
    'https://example.invalid/repo.git?token=x',
    'git@example.invalid:../repo',
  ])
    assert.throws(() => validateRepository(value))
  for (const value of ['-master', 'master..x', 'a.lock', 'refs//x', 'bad@{x', 'bad branch', 'a\\b'])
    assert.throws(() => validateBranch(value))
  assert.equal(validateRepository('git@GITHUB.COM:example/dsh-presets.git'), 'git@github.com:example/dsh-presets.git')
  const cache = new RepositoryCache(f.options),
    snapshot = await cache.sync()
  // The cache clones bare, so its own checkout has no work tree to dirty. A checkout left by an
  // older cache is still accepted, and it must stay clean: replace the bare clone with a normal
  // one, modify it, and require the refusal without losing the last good snapshot.
  const clone = await cache.repositoryPath(new AbortController().signal)
  await rm(clone, { recursive: true, force: true })
  assert.equal((await runCommand(['git', 'clone', '--', f.remote, clone], f.root)).exitCode, 0)
  await writeFile(path.join(clone, 'untracked.txt'), 'preserve')
  await assert.rejects(cache.sync(), (error: unknown) => errorCode(error) === 'CACHE_DIRTY')
  assert.equal(cache.current()!.id, snapshot.id)
  assert.equal(await readFile(path.join(clone, 'untracked.txt'), 'utf8'), 'preserve')
})

test('manifest changes never expand explicit names; blob reads remain on one fetched commit', async () => {
  const f = await cacheFixture()
  const cache = new RepositoryCache(f.options)
  const first = await cache.sync()
  await f.put('skills/added/SKILL.md', skillText('added'))
  f.manifest.skills.push({ name: 'added', source: 'skills/added' })
  await f.put('dsh/skills.json', JSON.stringify(f.manifest))
  const withAdded = await f.commit('add skill')
  const second = await cache.sync()
  assert.equal(second.commit, withAdded)
  assert.deepEqual(
    second.skills.map((skill) => skill.name),
    ['sample'],
  )
  f.manifest.skills = [{ name: 'added', source: 'skills/added' }]
  await f.put('dsh/skills.json', JSON.stringify(f.manifest))
  await f.commit('select added')
  const third = await cache.sync()
  assert.deepEqual(
    third.skills.map((skill) => skill.name),
    ['sample'],
  )
  assert.equal(third.available.find((skill) => skill.name === 'sample')!.selected, true)
  assert.match(await readFile(first.skills[0]!.path, 'utf8'), /Original/)
  let update = false
  const advancingRun: CommandRunner = async (argv, cwd, options) => {
    if (argv[0] === 'git' && argv[1] === 'ls-tree' && !update) {
      update = true
      await f.put('skills/added/SKILL.md', skillText('added', 'New remote body'))
      await f.commit('remote advances during read')
    }
    return f.run(argv, cwd, options)
  }
  const fresh = new RepositoryCache({
    ...f.options,
    selectedSkills: ['added'],
    cacheRoot: path.join(f.root, 'isolated-cache'),
    run: advancingRun,
  })
  const stable = await fresh.sync()
  assert.equal(stable.commit, third.commit)
  assert.match(await readFile(stable.skills[0]!.path, 'utf8'), /Original/)
  assert.doesNotMatch(await readFile(stable.skills[0]!.path, 'utf8'), /New remote body/)
  assert.match(await readFile((await fresh.sync()).skills[0]!.path, 'utf8'), /New remote body/)
})

test('canonical home/cache anchor is portable while internal links remain rejected', async () => {
  const f = await cacheFixture()
  const alias = path.join(f.root, 'home-alias')
  await symlink(f.root, alias)
  const cache = new RepositoryCache({ ...f.options, cacheRoot: path.join(alias, 'cache') })
  assert.equal(await cache.initialize(), null)
  assert.equal(cache.cacheRoot, f.cacheRoot)
  const snapshot = await cache.sync()
  assert.equal(
    (await describeResource(snapshot.skills[0]!.resourceBase.path, path.join(alias, 'cache')))!.hash,
    snapshot.skills[0]!.hash,
  )
  const badRoot = path.join(f.root, 'bad-cache')
  await mkdir(badRoot)
  await symlink(path.join(f.root, 'source'), path.join(badRoot, 'state'))
  const bad = new RepositoryCache({ ...f.options, cacheRoot: badRoot })
  await bad.initialize()
  await assert.rejects(bad.sync(), /ordinary directory/)
})

test('valid same-name DSH source produces a distinct generation; corrupted cache is rejected offline', async () => {
  const f = await cacheFixture(),
    cache = new RepositoryCache(f.options)
  const first = await cache.sync()
  await f.put('dsh/skills/sample/SKILL.md', skillText('sample', 'Revised'))
  const commit = await f.commit('complete DSH source')
  const revised = new RepositoryCache(f.options)
  assert.equal((await revised.initialize())!.id, first.id)
  const next = await revised.sync()
  assert.equal(next.commit, commit)
  assert.notEqual(next.id, first.id)
  assert.notEqual(next.skills[0]!.hash, first.skills[0]!.hash)
  assert.equal(next.skills[0]!.source, 'dsh/skills/sample')
  assert.match(await readFile(next.skills[0]!.path, 'utf8'), /Revised/)
  await chmod(next.skills[0]!.path, 0o644)
  await writeFile(next.skills[0]!.path, 'corrupt')
  const cold = new RepositoryCache(f.options)
  assert.equal(await cold.initialize(), null)
  assert.match(cold.status().error!.message, /integrity/)
})

test('per-preset selection copies source options, isolates collections, reuses verified generations and hot-updates fixed names', async () => {
  const f = await cacheFixture()
  await f.put('skills/optional/SKILL.md', skillText('optional'))
  await f.commit('optional skill')
  const global = new RepositoryCache({ ...f.options, selectedSkills: [] }),
    names = ['optional']
  const selected = global.forSelection(names),
    empty = global.forSelection([])
  names.push('sample')
  assert.deepEqual(global.selectedSkills, [])
  assert.equal(global.selectionMode, 'repository')
  assert.deepEqual(selected.selectedSkills, ['optional'])
  const first = await selected.sync()
  assert.deepEqual(
    first.skills.map((skill) => skill.name),
    ['optional'],
  )
  assert.equal((await empty.sync()).skills.length, 0)
  assert.deepEqual(
    (await global.sync()).skills.map((skill) => skill.name),
    [],
  )
  const restored = global.forSelection(['optional'])
  assert.equal((await restored.initialize())!.id, first.id)
  const copied = selected.forSelection(['sample'])
  assert.deepEqual(copied.selectedSkills, ['sample'])
  assert.deepEqual(selected.selectedSkills, ['optional'])
  await f.put('skills/optional/SKILL.md', skillText('optional', 'updated正文'))
  const commit = await f.commit('update optional')
  const next = await restored.sync()
  assert.equal(next.commit, commit)
  assert.notEqual(next.skills[0]!.hash, first.skills[0]!.hash)
  assert.match(await readFile(first.skills[0]!.path, 'utf8'), /Original/)
})

test('catalog and prompts use the exact skills commit and persist self-contained bounded JSON data', async () => {
  const f = await cacheFixture()
  const definition = {
    id: 'fixture',
    name: 'Fixture',
    description: 'fixture',
    promptFile: 'dsh/prompt.md',
    toolset: 'standard',
    skills: ['sample'],
  }
  await f.put('dsh/presets/catalog.json', JSON.stringify({ schemaVersion: 1, presets: [definition] }))
  await f.put('dsh/prompt.md', 'first prompt')
  await f.put('dsh/skills/sample/SKILL.md', skillText('sample', 'first DSH skill'))
  const commit = await f.commit('catalog')
  let advanced = false
  const run: CommandRunner = async (argv, cwd, options) => {
    if (argv[0] === 'git' && argv[1] === 'ls-tree' && !advanced) {
      advanced = true
      await f.put('dsh/prompt.md', 'second prompt')
      await f.put('dsh/skills/sample/SKILL.md', skillText('sample', 'second DSH skill'))
      await f.commit('advance during read')
    }
    return f.run(argv, cwd, options)
  }
  const options = { ...f.options, presetManifestPath: 'dsh/presets/catalog.json' }
  const cache = new RepositoryCache({ ...options, run }),
    first = await cache.sync()
  assert.equal(first.commit, commit)
  assert.equal(cache.readCatalog()!.commit, commit)
  assert.deepEqual(cache.readCatalog()!.entries, [definition])
  assert.equal(cache.readCatalog()!.prompts['dsh/prompt.md'], 'first prompt')
  assert.equal(first.skills[0]!.source, 'dsh/skills/sample')
  assert.match(await readFile(first.skills[0]!.path, 'utf8'), /first DSH skill/)
  assert.doesNotMatch(await readFile(first.skills[0]!.path, 'utf8'), /second DSH skill/)
  const calls = f.calls.length,
    restored = new RepositoryCache(options)
  await restored.initialize()
  assert.equal(f.calls.length, calls)
  assert.equal(restored.readCatalog()!.prompts['dsh/prompt.md'], 'first prompt')
  const detached = cache.readCatalog()!
  detached.prompts['dsh/prompt.md'] = 'mutated'
  assert.equal(cache.readCatalog()!.prompts['dsh/prompt.md'], 'first prompt')
  await restored.sync()
  assert.equal(restored.readCatalog()!.prompts['dsh/prompt.md'], 'second prompt')
  assert.match(await readFile(restored.current()!.skills[0]!.path, 'utf8'), /second DSH skill/)
  await f.put('dsh/presets/catalog.json', '{bad')
  await f.commit('invalid catalog')
  await restored.sync()
  assert.ok(restored.readCatalog()!.error)
  assert.equal(restored.current()!.skills.length, 1)
})

test('catalog missing and unsafe prompt candidates remain distinguishable without resource materialization', async () => {
  const f = await cacheFixture(),
    empty = new RepositoryCache({
      ...f.options,
      presetManifestPath: 'dsh/presets/catalog.json',
      selectionMode: 'custom',
      selectedSkills: [],
    })
  await empty.sync()
  assert.equal(empty.readCatalog()!.manifestHash, null)
  assert.deepEqual(empty.readCatalog()!.entries, [])
  await f.put(
    'dsh/presets/catalog.json',
    JSON.stringify({
      schemaVersion: 1,
      presets: [
        { id: 'unsafe', promptFile: '../escape' },
        { id: 'missing', promptFile: 'missing.md' },
        { id: 'oversized', promptFile: 'dsh/large.md' },
      ],
    }),
  )
  await f.put('dsh/large.md', 'x'.repeat(257 * 1024))
  await f.commit('bad prompt candidates')
  await empty.sync()
  assert.equal(Object.keys(empty.readCatalog()!.errors).length, 3)
  assert.equal(empty.current()!.skills.length, 0)
  assert.deepEqual(empty.readCatalog()!.prompts, {})
})

test('a preset directory reads one definition per YAML file and names it after the file', async () => {
  const f = await cacheFixture(),
    cache = new RepositoryCache({ ...f.options, presetManifestPath: 'dsh/presets' })
  await f.put(
    'dsh/presets/example.yaml',
    [
      'name: Preset 开发',
      'description: 定位并开发',
      'toolset: standard',
      'skills:',
      '  - sample',
      'instructions: |-',
      '  # Preset 开发',
      '  正文',
    ].join('\n'),
  )
  await f.put(
    'dsh/presets/review.yml',
    [
      'name: Preset Review',
      'description: 审查',
      'toolset: ptc',
      'skills: [sample]',
      'promptFile: dsh/prompts/review.md',
    ].join('\n'),
  )
  await f.put('dsh/prompts/review.md', 'review prompt')
  await f.commit('preset directory')
  await cache.sync()
  const catalog = cache.readCatalog()!
  assert.ok(catalog.manifestHash)
  assert.deepEqual(catalog.errors, {})
  assert.deepEqual(
    catalog.entries.map((entry) => (entry as { id: string }).id),
    ['example', 'review'],
  )
  const [example, review] = catalog.entries as Record<string, unknown>[]
  assert.equal(example!.name, 'Preset 开发')
  assert.equal(example!.toolset, 'standard')
  assert.deepEqual(example!.skills, ['sample'])
  // `|-` keeps the block literal, so the prompt stays byte-identical to the YAML block body.
  assert.equal(example!.prompt, '# Preset 开发\n正文')
  assert.equal(review!.promptFile, 'dsh/prompts/review.md')
  assert.equal(catalog.prompts['dsh/prompts/review.md'], 'review prompt')
  // The synthesized entries must be exactly what the catalog parser consumes.
  const parsed = await parseCatalog({
    sourceKey: 'fixture',
    commit: catalog.commit,
    manifest: { schemaVersion: 1, presets: catalog.entries },
    availableSkills: ['sample'],
    readPrompt: async (relative) => catalog.prompts[relative] ?? '',
  })
  assert.deepEqual(
    parsed.candidates.map((candidate) => [candidate.id, candidate.valid]),
    [
      ['example', true],
      ['review', true],
    ],
  )
  assert.equal(parsed.candidates[0]!.spec!.prompt, '# Preset 开发\n正文')
  // The directory snapshot round-trips through disk without another Git read.
  const calls = f.calls.length,
    restored = new RepositoryCache({ ...f.options, presetManifestPath: 'dsh/presets' })
  await restored.initialize()
  assert.equal(f.calls.length, calls)
  assert.deepEqual(restored.readCatalog()!.entries, catalog.entries)
  assert.equal(restored.readCatalog()!.prompts['dsh/prompts/review.md'], 'review prompt')
})

test('rejected preset definitions stay visible instead of vanishing from the directory', async () => {
  const f = await cacheFixture(),
    cache = new RepositoryCache({ ...f.options, presetManifestPath: 'dsh/presets' }),
    base = ['name: Fixture', 'description: fixture', 'skills: [sample]']
  await f.put('dsh/presets/both.yaml', [...base, 'instructions: text', 'promptFile: dsh/prompt.md'].join('\n'))
  await f.put('dsh/presets/extra.yaml', [...base, 'instructions: text', 'unexpected: 1'].join('\n'))
  await f.put('dsh/presets/mismatch.yaml', ['id: other', ...base, 'instructions: text'].join('\n'))
  await f.put('dsh/presets/broken.yaml', 'name: [unclosed\n')
  await f.put('dsh/presets/nested/deep.yaml', [...base, 'instructions: text'].join('\n'))
  await f.put('dsh/presets/README.md', 'not a definition\n')
  await f.commit('rejected preset directory')
  await cache.sync()
  const catalog = cache.readCatalog()!
  assert.deepEqual(
    catalog.entries.map((entry) => (entry as { id: string }).id),
    ['both', 'broken', 'extra', 'mismatch'],
  )
  assert.equal(Object.keys(catalog.errors).length, 4)
  for (const [index, name] of ['both', 'broken', 'extra', 'mismatch'].entries())
    assert.match(catalog.errors[String(index)]!, new RegExp(`${name}\\.yaml`))
  // Only flat definitions are candidates, and a rejected definition never loads its prompt.
  assert.deepEqual(catalog.prompts, {})
  assert.equal(cache.current()!.skills.length, 1)
})

test('an absent preset directory yields no candidates and no error', async () => {
  const f = await cacheFixture(),
    cache = new RepositoryCache({ ...f.options, presetManifestPath: 'dsh/presets' })
  await cache.sync()
  const catalog = cache.readCatalog()!
  assert.equal(catalog.manifestHash, null)
  assert.deepEqual(catalog.entries, [])
  assert.deepEqual(catalog.errors, {})
  assert.equal(catalog.error, undefined)
})

test('historical patched snapshots restore read-only but never become current parser results', async () => {
  const f = await cacheFixture()
  const cache = new RepositoryCache({ ...f.options, manifestPath: 'dsh/skills.json' })
  const first = await cache.sync()
  const legacy = structuredClone(first)
  legacy.schemaVersion = 1
  legacy.engineHash = digest('historical materializer')
  const patchedBytes = Buffer.from(skillText('sample', 'Historical patched'))
  legacy.skills[0]!.runtimeFiles.find(({ path }) => path === 'SKILL.md')!.sha256 = digest(patchedBytes)
  legacy.skills[0]!.hash = digest(jsonBytes(legacy.skills[0]!.runtimeFiles))
  legacy.skills[0]!.sourceHash = digest(jsonBytes(legacy.skills[0]!.sourceFiles))
  Object.assign(legacy.skills[0]!, { adaptations: [{ id: 'historical-only', file: 'SKILL.md', count: 1 }] })
  legacy.id = digest(
    jsonBytes({
      stateKey: legacy.stateKey,
      engineHash: legacy.engineHash,
      commit: legacy.commit,
      manifestHash: legacy.manifestHash,
      catalogHash: legacy.catalogHash,
    }),
  )
  const oldRoot = path.dirname(first.metadataPath)
  const legacyRoot = path.join(f.cacheRoot, 'snapshots', legacy.id)
  assert.ok(oldRoot.startsWith(`${f.cacheRoot}/snapshots/`))
  assert.ok(legacyRoot.startsWith(`${f.cacheRoot}/snapshots/`))
  await rename(oldRoot, legacyRoot)
  legacy.skillRoot = path.join(legacyRoot, 'skills')
  legacy.metadataPath = path.join(legacyRoot, 'snapshot.json')
  for (const skill of legacy.skills) {
    skill.path = path.join(legacy.skillRoot, skill.name, 'SKILL.md')
    skill.resourceBase.path = path.join(legacy.skillRoot, skill.name)
  }
  await chmod(legacy.skills[0]!.path, 0o644)
  await writeFile(legacy.skills[0]!.path, patchedBytes)
  await chmod(legacy.skills[0]!.path, 0o444)
  await chmod(legacy.metadataPath, 0o644)
  await writeFile(legacy.metadataPath, jsonBytes(legacy))
  await chmod(legacy.metadataPath, 0o444)
  const saved = JSON.parse(await readFile(cache.statePath, 'utf8'))
  saved.snapshotId = legacy.id
  await writeFile(cache.statePath, jsonBytes(saved))
  const restored = new RepositoryCache(f.options)
  const calls = f.calls.length
  assert.equal((await restored.initialize())!.id, legacy.id)
  assert.equal(f.calls.length, calls)
  assert.equal(restored.status().state, 'stale')
  assert.equal(restored.isCurrentMaterialization(restored.current()!), false)
  assert.equal((await restored.describeResource(legacy.skills[0]!.resourceBase.path))!.id, legacy.id)
  const next = await restored.sync()
  assert.equal(next.commit, legacy.commit)
  assert.equal(next.schemaVersion, 2)
  assert.notEqual(next.id, legacy.id)
  assert.ok(!('adaptations' in next.skills[0]!))
  assert.match(await readFile(legacy.skills[0]!.path, 'utf8'), /Historical patched/)
  assert.match(await readFile(next.skills[0]!.path, 'utf8'), /Original/)
  assert.doesNotMatch(await readFile(next.skills[0]!.path, 'utf8'), /Historical patched/)
})
