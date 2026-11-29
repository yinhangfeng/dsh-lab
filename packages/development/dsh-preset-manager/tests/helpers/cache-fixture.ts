import { onTestFinished } from 'vitest'
import type { CommandRunner, RepositoryCacheOptions } from '../../src/types.js'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runCommand } from '../../src/repository-cache.js'

export const skillText = (name = 'sample', body = 'Original', fields = '') =>
  `---\nname: ${name}\ndescription: Local fixture skill ${name}.\n${fields}---\n\n${body}\n`
export async function cacheFixture() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'preset-cache-fixture-')))
  onTestFinished(async () => {
    const checked = await realpath(root)
    assert.equal(checked, root)
    assert.ok(path.basename(checked).startsWith('preset-cache-fixture-'))
    // Fixtures own the whole generated tree; cache snapshots have readonly subdirectories.
    const { chmod, lstat, readdir } = await import('node:fs/promises')
    async function writable(directory: string) {
      await chmod(directory, 0o700)
      for (const name of await readdir(directory)) {
        const target = path.join(directory, name)
        const stat = await lstat(target)
        if (stat.isDirectory() && !stat.isSymbolicLink()) await writable(target)
      }
    }
    await writable(checked)
    await rm(checked, { recursive: true })
  })
  const source = path.join(root, 'source'),
    remote = path.join(root, 'remote.git'),
    cacheRoot = path.join(root, 'cache')
  await mkdir(source)
  // A Git hook exports GIT_DIR/GIT_INDEX_FILE etc.; inheriting them would retarget fixture
  // commands at the caller's repository. Production strips the same variables.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|PREFIX|QUARANTINE_PATH|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/.test(
          name,
        ),
    ),
  )
  const git = async (argv: string[], cwd = source) => {
    assert.ok(cwd.startsWith(root), 'fixture git must run inside its own temporary root')
    const result = await runCommand(['git', ...argv], cwd, {
      env: {
        ...inherited,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_COUNT: '0',
      },
    })
    assert.equal(result.exitCode, 0, result.stderr?.toString())
    return result.stdout.toString().trim()
  }
  await git(['init', '--initial-branch=master'])
  await git(['config', 'user.name', 'Local Fixture'])
  await git(['config', 'user.email', 'fixture@example.invalid'])
  async function put(relative: string, bytes: string | Buffer) {
    const absolute = path.resolve(source, relative)
    assert.ok(absolute.startsWith(`${source}${path.sep}`))
    await mkdir(path.dirname(absolute), { recursive: true })
    await writeFile(absolute, bytes)
  }
  const manifest = { schemaVersion: 1, skills: [{ name: 'sample', source: 'skills/sample' }] }
  await put('skills/sample/SKILL.md', skillText())
  await put('skills/sample/scripts/run.js', 'module.exports = 42;\n')
  await put('skills/sample/vendor/parser.js', 'module.exports = {};\n')
  await put('skills/sample/tests/spec.py', 'excluded\n')
  await put('skills/sample/scripts/no-auto-run.sh', 'exit 23\n')
  await put('dsh/skills.json', JSON.stringify(manifest))
  await git(['add', '.'])
  await git(['commit', '-m', 'fixture'])
  await git(['clone', '--bare', source, remote], root)
  await git(['remote', 'add', 'origin', remote])
  const calls: { argv: string[]; cwd: string; env: NodeJS.ProcessEnv | undefined }[] = []
  // Every command runs for real against the local bare remote. There is no transport shim to
  // keep in step with an external tool, so the cache exercises the same clone path it ships.
  const run: CommandRunner = async (argv, cwd, options = {}) => {
    calls.push({ argv, cwd, env: options.env })
    return runCommand(argv, cwd, options)
  }
  const commit = async (body = 'fixture update', branch = 'master') => {
    await git(['add', '.'])
    await git(['commit', '-m', body])
    await git(['push', 'origin', `HEAD:refs/heads/${branch}`])
    return git(['rev-parse', 'HEAD'])
  }
  return {
    root,
    source,
    remote,
    cacheRoot,
    manifest,
    calls,
    git,
    put,
    commit,
    run,
    options: {
      cacheRoot,
      repository: remote,
      branch: 'master',
      selectedSkills: ['sample'],
      allowLocalRepository: true,
      run,
    } satisfies RepositoryCacheOptions,
  }
}
