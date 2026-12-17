import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { GitResolver, type GitWorld } from '../../src/directory-activity/git.js'
import { CheckoutStatusCache } from '../../src/directory-activity/git-status.js'
import { materializeHistory } from '../../src/directory-activity/history.js'
import { ActivityCollector, initialActivity } from '../../src/directory-activity/activity.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(join(tmpdir(), 'dev-kit-git-'))) throw new Error('Unexpected cleanup target')
    await rm(root, { recursive: true, force: true })
  }
})
function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_OPTIONAL_LOCKS: '0',
    },
  }).trimEnd()
}
const world: GitWorld = {
  canonical: async (path) => {
    let probe: string = path
    const suffix: string[] = []
    while (true) {
      try {
        return join(await realpath(probe), ...suffix.reverse())
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        if (dirname(probe) === probe) throw error
        suffix.push(probe.slice(dirname(probe).length + 1))
        probe = dirname(probe)
      }
    }
  },
  stat: async (path) => {
    try {
      const info = await stat(path)
      return info.isDirectory() ? 'directory' : 'file'
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  },
  git: async (cwd, args) => {
    try {
      return git(cwd, args)
    } catch {
      return undefined
    }
  },
  version: async (path) => {
    try {
      const info = await stat(path, { bigint: true })
      return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  },
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dev-kit-git-'))
  roots.push(root)
  const a = join(root, 'RepoA'),
    b = join(root, 'RepoB'),
    worktree = join(root, 'RepoA-task'),
    sub = join(root, 'Submodule')
  for (const path of [a, b, sub]) {
    await mkdir(path)
    git(path, ['init', '-b', 'main'])
    await writeFile(join(path, 'a.txt'), 'test')
    git(path, ['add', '.'])
    git(path, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', 'commit', '-m', 'fixture'])
  }
  git(a, ['worktree', 'add', '-b', 'feature', worktree])
  git(a, ['-c', 'protocol.file.allow=always', 'submodule', 'add', sub, 'sub'])
  await mkdir(join(a, 'src'))
  return { root, a, b, worktree, sub: join(a, 'sub') }
}
const use = (path: string) => ({ path, inputPath: path, evidence: 'file-path' as const })

describe('Git resolver cache and capture fences', () => {
  function mock() {
    let epoch = 'old'
    const git = vi.fn<GitWorld['git']>(async (_cwd, args) => {
      if (args.includes('--is-inside-work-tree') && args.length > 2)
        return `true\n/repo\n/admin/${epoch}\n/admin/${epoch}`
      if (args.includes('--show-toplevel') && args.includes('--git-common-dir'))
        return `/repo\n/admin/${epoch}\n/admin/${epoch}`
      const flag = args.at(-1)
      return flag === '--is-inside-work-tree'
        ? 'true'
        : flag === '--show-toplevel'
          ? '/repo'
          : flag === '--git-common-dir' || flag === '--absolute-git-dir'
            ? `/admin/${epoch}`
            : flag === 'HEAD'
              ? 'main'
              : ''
    })
    const fake: GitWorld = {
      canonical: async (p) => p,
      stat: vi.fn(async (p) => (p.endsWith('.ts') ? 'file' : 'directory')),
      version: async (p) => (p === '/repo/.git' || p.startsWith('/admin/') ? epoch : null),
      git,
    }
    return {
      fake,
      git,
      change: () => {
        epoch = 'new'
      },
    }
  }
  it('shares negative probes across removed paths and fresh calls with fixed cooldown', async () => {
    let now = 0
    const { fake, git } = mock()
    fake.stat = vi.fn(async (p) => (p === '/tmp' || p === '/' ? 'directory' : undefined))
    git.mockResolvedValue(undefined)
    const resolver = new GitResolver(fake, 2, 10, { now: () => now, negativeTtlMs: 20, removedTtlMs: 30 })
    const results = await Promise.all([resolver.resolve(use('/tmp/a')), resolver.resolveFresh(use('/tmp/b'))])
    expect(results.map((r) => r.path)).toEqual(['/tmp/a', '/tmp/b'])
    expect(git).toHaveBeenCalledTimes(1)
    const stats = vi.mocked(fake.stat).mock.calls.length
    now = 10
    await resolver.resolveFresh(use('/tmp/a'))
    expect(vi.mocked(fake.stat).mock.calls.length).toBe(stats)
    expect(git).toHaveBeenCalledTimes(1)
    now = 20
    await resolver.resolveFresh(use('/tmp/a'))
    expect(git).toHaveBeenCalledTimes(2)
  })
  it('rechecks a recreated nested repository even during removed-path cooldown', async () => {
    const { fake, git } = mock()
    let created = false
    fake.stat = async (p) => (p === '/repo/new' ? (created ? 'directory' : undefined) : 'directory')
    const original = fake.version!
    fake.version = async (p) => (p === '/repo/new/.git' ? (created ? 'new' : null) : original(p))
    const resolver = new GitResolver(fake)
    await resolver.resolve(use('/repo/new'))
    expect(git).toHaveBeenCalledTimes(3)
    created = true
    await resolver.resolveFresh(use('/repo/new'))
    expect(git).toHaveBeenCalledTimes(6)
    expect(git.mock.calls[3]?.[0]).toBe('/repo/new')
  })
  it('falls back to one rev-parse call per question when a path contains a newline', async () => {
    const root = '/tmp/new\nline'
    const git = vi.fn<GitWorld['git']>(async (_cwd, args) => {
      if (args.includes('--show-superproject-working-tree')) {
        if (args.includes('--git-common-dir')) return `${root}\n${root}/.git\n${root}/.git`
        return ''
      }
      if (args.includes('--is-inside-work-tree')) return 'true'
      if (args.includes('--show-toplevel')) return root
      if (args.includes('--git-common-dir')) return `${root}/.git`
      if (args.includes('--absolute-git-dir')) return `${root}/.git`
      if (args.includes('HEAD')) return 'main'
      return ''
    })
    const world: GitWorld = {
      canonical: async (path) => path,
      stat: async (path) => (path.endsWith('.ts') ? 'file' : 'directory'),
      git,
    }
    const resolver = new GitResolver(world, 512, 2_000, { now: () => 0 })
    const result = await resolver.resolve(use(`${root}/a.ts`))
    expect(result.checkout?.path).toBe(root)
    expect(result.checkout?.branch).toBe('main')
    expect(git.mock.calls.some(([, args]) => args.length === 2 && args[1] === '--show-toplevel')).toBe(true)
  })
  it('deduplicates pending identity probes after TTL and LRU pressure', async () => {
    let release!: (value: string) => void
    const { fake, git } = mock()
    git.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        release = resolve
      }),
    )
    const resolver = new GitResolver(fake, 1, 0)
    const a = resolver.resolve(use('/repo/a.ts')),
      b = resolver.resolveFresh(use('/repo/b.ts'))
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    release('true')
    expect((await a).checkout?.id).toBe((await b).checkout?.id)
    expect(git).toHaveBeenCalledTimes(3)
  })
  it('marker changes invalidate positives and long pending mixed epochs become unknown', async () => {
    const { fake, git, change } = mock()
    const resolver = new GitResolver(fake)
    const old = await resolver.resolve(use('/repo/a.ts'))
    change()
    const fresh = await resolver.resolveFresh(use('/repo/a.ts'))
    expect(fresh.checkout?.id).not.toBe(old.checkout?.id)
    let release!: (value: string) => void
    git.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        release = resolve
      }),
    )
    const cold = new GitResolver(fake)
    const pending = cold.resolveFresh(use('/repo/a.ts'))
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    fake.version = async () => 'third'
    release('true')
    expect((await pending).checkout).toBeUndefined()
  })
  it('captures only warm version-proven identity, with no Git and no resurrection after restart', async () => {
    const { fake, git, change } = mock()
    const resolver = new GitResolver(fake)
    const cold = await resolver.captureIdentity(use('/repo/a.ts'))
    expect(cold.checkout).toBeUndefined()
    expect(git).not.toHaveBeenCalled()
    await resolver.resolve(use('/repo/a.ts'))
    const fence = await resolver.captureIdentity(use('/repo/a.ts'))
    expect(fence.checkout).toBeDefined()
    const queries = git.mock.calls.length
    expect((await resolver.resolveCaptured(use('/repo/a.ts'), fence)).checkout?.id).toBe(fence.checkout?.id)
    expect(git).toHaveBeenCalledTimes(queries)
    expect((await new GitResolver(fake).resolveCaptured(use('/repo/a.ts'), fence)).checkout).toBeUndefined()
    expect(
      (await resolver.resolveCaptured(use('/repo/a.ts'), JSON.parse(JSON.stringify(fence)))).checkout,
    ).toBeUndefined()
    change()
    expect((await resolver.resolveCaptured(use('/repo/a.ts'), fence)).checkout).toBeUndefined()
    expect(git).toHaveBeenCalledTimes(queries)
  })
  it('uses stale warm root for unseen writes only after checking all intervening markers', async () => {
    let now = 0
    const { fake, git } = mock()
    const resolver = new GitResolver(fake, 512, 10, { now: () => now })
    await resolver.resolve(use('/repo'))
    now = 100
    expect((await resolver.captureIdentity(use('/repo/new/deep.ts'))).checkout).toBeDefined()
    const originalVersion = fake.version!
    fake.version = async (p) => (p === '/repo/new/.git' ? 'nested' : originalVersion(p))
    expect((await resolver.captureIdentity(use('/repo/new/deep.ts'))).checkout).toBeUndefined()
    expect(git).toHaveBeenCalledTimes(3)
  })
  it('does not claim capture-time identity without a version provider', async () => {
    const { fake } = mock()
    delete fake.version
    const resolver = new GitResolver(fake)
    await resolver.resolve(use('/repo/a.ts'))
    expect((await resolver.captureIdentity(use('/repo/a.ts'))).checkout).toBeUndefined()
  })
})

describe('read-only Git identity with real repositories', () => {
  it('reuses sibling checkout paths and matches uncached real Git discovery', async () => {
    const f = await fixture()
    const queries = vi.fn(world.git)
    const resolver = new GitResolver({ ...world, git: queries }, 512, 2_000, { now: () => 0 })
    const uncached = new GitResolver(world, 0)
    const paths: string[] = []
    for (const name of ['lib', 'foo', 'test']) {
      const directory = join(f.b, name)
      await mkdir(directory)
      const file = join(directory, 'file.ts')
      await writeFile(file, name)
      paths.push(file)
    }
    paths.push(join(f.b, 'foo', 'not-created.ts'))
    for (const path of paths) expect(await resolver.resolve(use(path))).toEqual(await uncached.resolve(use(path)))
    expect(queries).toHaveBeenCalledTimes(4)
  })

  it('keeps nested repositories, submodules, worktrees and Git admin paths distinct', async () => {
    const f = await fixture()
    const queries = vi.fn(world.git)
    const resolver = new GitResolver({ ...world, git: queries }, 512, 2_000, { now: () => 0 })
    const uncached = new GitResolver(world, 0)
    await resolver.resolve(use(join(f.a, 'src')))
    const nested = join(f.a, 'nested')
    await mkdir(nested)
    git(nested, ['init', '-b', 'nested-main'])
    for (const root of [f.sub, nested, f.worktree]) {
      const directory = join(root, 'deep')
      await mkdir(directory)
      const file = join(directory, 'a.ts')
      await writeFile(file, 'test')
      const expected = await uncached.resolve(use(file))
      expect(await resolver.resolve(use(file))).toEqual(expected)
      const calls = queries.mock.calls.length
      const sibling = join(root, 'sibling')
      await mkdir(sibling)
      const later = join(sibling, 'new.ts')
      await writeFile(later, 'sibling')
      expect(await resolver.resolve(use(later))).toEqual(await uncached.resolve(use(later)))
      // Distinct existing parent: one root confirmation, not another three-command probe.
      expect(queries).toHaveBeenCalledTimes(calls + 1)
    }
    const adminFile = join(f.a, '.git', 'config')
    expect((await resolver.resolve(use(adminFile))).checkout).toBeUndefined()
  })

  it('never attributes a nested bare repository to the outer worktree', async () => {
    const f = await fixture()
    const resolver = new GitResolver(world, 512, 2_000, { now: () => 0 })
    await resolver.resolve(use(join(f.b, 'a.txt')))
    const bare = join(f.b, 'bare.git')
    git(f.b, ['init', '--bare', bare])
    const inside = join(bare, 'objects')
    const resolved = await resolver.resolve(use(inside))
    expect(resolved).toEqual(await new GitResolver(world, 0).resolve(use(inside)))
    expect(resolved.checkout).toBeUndefined()
  })

  it('invalidates cross-directory reuse after branch changes and worktree replacement', async () => {
    const f = await fixture()
    const resolver = new GitResolver(world, 512, 2_000, { now: () => 0 })
    await resolver.resolve(use(join(f.b, 'a.txt')))
    git(f.b, ['switch', '-c', 'changed-branch'])
    const afterSwitch = await resolver.resolve(use(join(f.b, 'next', 'new.ts')))
    expect(afterSwitch.checkout?.branch).toBe('changed-branch')
    const old = await resolver.resolve(use(join(f.worktree, 'a.txt')))
    git(f.a, ['worktree', 'remove', f.worktree])
    git(f.b, ['worktree', 'add', '-b', 'replacement', f.worktree])
    const replacedPath = join(f.worktree, 'other', 'new.ts')
    const replaced = await resolver.resolve(use(replacedPath))
    expect(replaced).toEqual(await new GitResolver(world, 0).resolve(use(replacedPath)))
    expect(replaced.checkout?.id).not.toBe(old.checkout?.id)
  })

  it('fences existing and unseen real file paths without Git and invalidates nested creation', async () => {
    const f = await fixture(),
      queries = vi.fn(world.git),
      now = { value: 0 }
    const resolver = new GitResolver({ ...world, git: queries }, 512, 10, { now: () => now.value })
    await resolver.resolve(use(f.b))
    now.value = 100
    const fileFence = await resolver.captureIdentity(use(join(f.b, 'a.txt')))
    expect(fileFence.checkout).toBeDefined()
    const missing = join(f.b, 'nested', 'new.ts')
    const fence = await resolver.captureIdentity(use(missing))
    expect(fence.checkout).toBeDefined()
    expect((await resolver.resolveCaptured(use(missing), fence)).checkout?.id).toBe(fence.checkout?.id)
    expect(queries).toHaveBeenCalledTimes(3)
    await mkdir(join(f.b, 'nested'))
    git(join(f.b, 'nested'), ['init', '-b', 'main'])
    expect((await resolver.resolveCaptured(use(missing), fence)).checkout).toBeUndefined()
    expect((await resolver.captureIdentity(use(missing))).checkout).toBeUndefined()
    expect(queries).toHaveBeenCalledTimes(3)
  })
  it('observes real worktree cleanliness independently, including staged/untracked/submodule changes', async () => {
    const f = await fixture(),
      status = new CheckoutStatusCache(world, 32, 0)
    expect((await status.read(f.b)).state).toBe('clean')
    await writeFile(join(f.b, 'a.txt'), 'changed')
    expect((await status.read(f.b)).state).toBe('dirty')
    git(f.b, ['add', 'a.txt'])
    expect((await status.read(f.b)).state).toBe('dirty')
    git(f.b, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', 'commit', '-m', 'edit'])
    await writeFile(join(f.b, 'untracked file.txt'), 'new')
    expect((await status.read(f.b)).state).toBe('dirty')
    expect((await status.read(f.worktree)).state).toBe('clean')
    await writeFile(join(f.worktree, 'a.txt'), 'worktree edit')
    expect((await status.read(f.worktree)).state).toBe('dirty')
    git(f.a, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', 'commit', '-am', 'submodule'])
    expect((await status.read(f.a)).state).toBe('clean')
    await writeFile(join(f.sub, 'a.txt'), 'submodule edit')
    expect((await status.read(f.a)).state).toBe('dirty')
    expect((await status.read(f.root)).state).toBe('unknown')
  })
  it('compares real local upstream refs for ahead, behind and divergence without fetching', async () => {
    const f = await fixture(),
      status = new CheckoutStatusCache(world, 32, 0)
    expect((await status.read(f.b)).tracking?.state).toBe('no-upstream')
    git(f.b, ['branch', 'upstream'])
    git(f.b, ['branch', '--set-upstream-to=upstream'])
    expect((await status.read(f.b)).tracking).toEqual({ state: 'synced', ahead: 0, behind: 0 })
    await writeFile(join(f.b, 'local.txt'), 'local')
    expect((await status.read(f.b)).state).toBe('dirty')
    git(f.b, ['add', '.'])
    git(f.b, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', 'commit', '-m', 'local'])
    expect((await status.read(f.b)).tracking).toEqual({ state: 'ahead', ahead: 1, behind: 0 })
    git(f.b, ['checkout', 'upstream'])
    await writeFile(join(f.b, 'upstream.txt'), 'upstream')
    git(f.b, ['add', '.'])
    git(f.b, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', 'commit', '-m', 'upstream'])
    git(f.b, ['checkout', 'main'])
    expect((await status.read(f.b)).tracking).toEqual({ state: 'diverged', ahead: 1, behind: 1 })
    git(f.b, ['checkout', '-b', 'behind', 'upstream~1'])
    git(f.b, ['branch', '--set-upstream-to=upstream'])
    expect((await status.read(f.b)).tracking).toEqual({ state: 'behind', ahead: 0, behind: 1 })
    git(f.b, ['checkout', '--detach'])
    expect((await status.read(f.b)).tracking?.state).toBe('detached')
    const unborn = join(f.root, 'Unborn')
    await mkdir(unborn)
    git(unborn, ['init', '-b', 'main'])
    expect((await status.read(unborn)).tracking?.state).toBe('unborn')
  })
  it('distinguishes repositories, merges checkout subdirs and keeps linked worktrees separate', async () => {
    const f = await fixture(),
      resolver = new GitResolver(world)
    const [a, child, worktree, b] = await Promise.all([
      resolver.resolve(use(f.a)),
      resolver.resolve(use(join(f.a, 'src'))),
      resolver.resolve(use(f.worktree)),
      resolver.resolve(use(f.b)),
    ])
    expect(a.checkout?.id).toBe(child.checkout?.id)
    expect(a.checkout?.repositoryId).toBe(worktree.checkout?.repositoryId)
    expect(a.checkout?.id).not.toBe(worktree.checkout?.id)
    expect(a.checkout?.repositoryId).not.toBe(b.checkout?.repositoryId)
    expect(a.checkout?.kind).toBe('primary')
    expect(worktree.checkout?.kind).toBe('worktree')
    expect(worktree.checkout?.branch).toBe('feature')
    expect(worktree.checkout?.repo).toBe('RepoA')
  })
  it('canonicalizes symlink spellings, preserves case and resolves missing new-file ancestors', async () => {
    const f = await fixture()
    const alias = join(f.root, 'Alias')
    await symlink(f.a, alias)
    const resolver = new GitResolver(world)
    const [original, linked, missing] = await Promise.all([
      resolver.resolve(use(f.a)),
      resolver.resolve(use(alias)),
      resolver.resolve(use(join(alias, 'new', 'file.ts'))),
    ])
    expect(original.checkout?.id).toBe(linked.checkout?.id)
    expect(missing.checkout?.id).toBe(original.checkout?.id)
    expect(missing.checkout?.presence).toBe('present')
    expect(original.checkout?.path).toContain('RepoA')
  })
  it('treats submodules as independent checkouts and excludes bare admin directories', async () => {
    const f = await fixture()
    const resolver = new GitResolver(world)
    const child = await resolver.resolve(use(f.sub))
    expect(child.checkout?.kind).toBe('submodule')
    expect(child.checkout?.repositoryId).not.toBe((await resolver.resolve(use(f.a))).checkout?.repositoryId)
    const bare = join(f.root, 'bare')
    git(f.root, ['init', '--bare', bare])
    expect((await resolver.resolve(use(bare))).checkout).toBeUndefined()
    expect((await resolver.resolve(use(f.root))).checkout).toBeUndefined()
  })
  it('freezes old fact identity but revalidates the same file after nested repository creation', async () => {
    const f = await fixture(),
      nested = join(f.a, 'nested'),
      file = join(nested, 'f.ts')
    await mkdir(nested)
    await writeFile(file, 'same path')
    const resolver = new GitResolver(world)
    const collector = new ActivityCollector(
      initialActivity({
        sessionId: 's',
        workspaceRoot: f.root,
        inheritedEventCount: 0,
        sourceThroughSeq: -1,
        events: [],
      }),
    )
    collector.acceptReceipt({
      callId: 'old',
      rootCallId: 'old',
      tool: 'read',
      sourceSeq: 0,
      time: 0,
      status: 'confirmed',
      incompleteShell: false,
      paths: [use(file)],
    })
    const first = await materializeHistory(collector.state, resolver)
    collector.compact()
    git(nested, ['init', '-b', 'nested-main'])
    collector.acceptReceipt({
      callId: 'new',
      rootCallId: 'new',
      tool: 'read',
      sourceSeq: 1,
      time: 1,
      status: 'confirmed',
      incompleteShell: false,
      paths: [use(file)],
    })
    const second = await materializeHistory(collector.state, resolver, 10, first)
    collector.compact()
    expect(second.directories.map((item) => item.path)).toEqual([f.a, nested])
    expect(second.directories[0]?.repositoryId).not.toBe(second.directories[1]?.repositoryId)
    expect(second.history).toHaveLength(2)
    expect(collector.state.facts).toHaveLength(2)
    const third = await materializeHistory(collector.state, resolver)
    expect(third.history.map((item) => item.directoryId)).toEqual(second.history.map((item) => item.directoryId))
  })
  it('keeps separate checkout epochs when a linked worktree path is rebuilt from another repository', async () => {
    const f = await fixture(),
      file = join(f.worktree, 'a.txt'),
      resolver = new GitResolver(world)
    const collector = new ActivityCollector(
      initialActivity({
        sessionId: 's',
        workspaceRoot: f.root,
        inheritedEventCount: 0,
        sourceThroughSeq: -1,
        events: [],
      }),
    )
    collector.acceptReceipt({
      callId: 'old',
      rootCallId: 'old',
      tool: 'read',
      sourceSeq: 0,
      time: 0,
      status: 'confirmed',
      incompleteShell: false,
      paths: [use(file)],
    })
    const first = await materializeHistory(collector.state, resolver)
    collector.compact()
    git(f.a, ['worktree', 'remove', f.worktree])
    git(f.b, ['worktree', 'add', '-b', 'rebuilt', f.worktree])
    collector.acceptReceipt({
      callId: 'new',
      rootCallId: 'new',
      tool: 'read',
      sourceSeq: 1,
      time: 1,
      status: 'confirmed',
      incompleteShell: false,
      paths: [use(file)],
    })
    const second = await materializeHistory(collector.state, resolver, 10, first)
    expect(second.directories).toHaveLength(2)
    expect(second.directories[0]?.path).toBe(second.directories[1]?.path)
    expect(second.directories[0]?.id).not.toBe(second.directories[1]?.id)
    expect(second.directories[0]?.repositoryId).not.toBe(second.directories[1]?.repositoryId)
    expect(second.directories[1]?.firstSourceSeq).toBe(1)
    expect((await resolver.refresh(second.directories[0]!)).presence).toBe('unresolved')
  })
  it('enriches historical paths once and avoids per-file Git respawns on a dirty view', async () => {
    let queries = 0
    const fake: GitWorld = {
      canonical: async (path) => path,
      stat: async (path) => (path.endsWith('.ts') ? 'file' : 'directory'),
      git: async (_cwd, args) => {
        queries++
        if (args.includes('--is-inside-work-tree') && args.length > 2)
          return 'true\n/repo/a\n/repo/a/.git\n/repo/a/.git'
        if (args.includes('--show-toplevel') && args.includes('--git-common-dir'))
          return '/repo/a\n/repo/a/.git\n/repo/a/.git'
        const flag = args.at(-1)
        return flag === '--is-inside-work-tree'
          ? 'true'
          : flag === '--show-toplevel'
            ? '/repo/a'
            : flag === '--git-common-dir' || flag === '--absolute-git-dir'
              ? '/repo/a/.git'
              : flag === 'HEAD'
                ? 'main'
                : ''
      },
    }
    const collector = new ActivityCollector(
      initialActivity({
        sessionId: 's',
        workspaceRoot: '/w',
        inheritedEventCount: 0,
        sourceThroughSeq: -1,
        events: [],
      }),
    )
    for (let seq = 0; seq < 600; seq++)
      collector.acceptReceipt({
        callId: String(seq),
        rootCallId: String(seq),
        tool: 'read',
        sourceSeq: seq,
        time: seq,
        status: 'confirmed',
        incompleteShell: false,
        paths: [use('/repo/a/file' + seq + '.ts')],
      })
    const resolver = new GitResolver(fake)
    await materializeHistory(collector.state, resolver)
    expect(queries).toBe(3)
    collector.acceptReceipt({
      callId: 'new',
      rootCallId: 'new',
      tool: 'read',
      sourceSeq: 600,
      time: 600,
      status: 'confirmed',
      incompleteShell: false,
      paths: [use('/repo/a/new.ts')],
    })
    await materializeHistory(collector.state, resolver)
    expect(queries).toBe(3)
  })
  it('retains confirmed checkout identities after worktree removal and reports access failures honestly', async () => {
    const f = await fixture()
    const resolver = new GitResolver(world, 10, 0)
    const collector = new ActivityCollector(
      initialActivity({
        sessionId: 's',
        workspaceRoot: f.root,
        inheritedEventCount: 0,
        sourceThroughSeq: 0,
        events: [],
      }),
    )
    collector.accept({ seq: 0, time: 1, type: 'working-directory/change', data: { cwd: f.worktree } })
    const first = await materializeHistory(collector.state, resolver)
    git(f.a, ['worktree', 'remove', f.worktree])
    const second = await materializeHistory(collector.state, resolver, 10, first)
    if (second.directories[0]) second.directories[0].presence = await resolver.presence(second.directories[0].path)
    expect(second.directories[0]?.presence).toBe('removed')
    expect(second.directories[0]?.id).toBe(first.directories[0]?.id)
    const inaccessible = new GitResolver({
      ...world,
      stat: async () => {
        throw new Error('EACCES')
      },
    })
    expect((await inaccessible.resolve(use(f.a))).presence).toBe('inaccessible')
    const unresolved = new GitResolver({
      ...world,
      canonical: async () => {
        throw new Error('realpath unavailable')
      },
    })
    expect((await unresolved.resolve(use(f.a))).presence).toBe('unresolved')
  })
})
