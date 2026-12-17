import { describe, expect, it, vi } from 'vitest'
import { GitResolver, type GitWorld } from '../../src/directory-activity/git.js'

const use = (path: string) => ({ path, inputPath: path, evidence: 'file-path' as const })

/** Metadata-aware fake Git world: every directory under /repo belongs to that checkout. */
function fixture() {
  let now = 0
  const markers = new Map<string, string>([
    ['/repo/.git', 'repo'],
    ['/repo/.git/HEAD', 'main'],
  ])
  const aliases = new Map<string, string>()
  const git = vi.fn<GitWorld['git']>(async (_cwd, args) => {
    if (args.includes('--is-inside-work-tree') && args.length > 2) return 'true\n/repo\n/repo/.git\n/repo/.git'
    if (args.includes('--show-toplevel') && args.includes('--git-common-dir')) return '/repo\n/repo/.git\n/repo/.git'
    const flag = args.at(-1)
    if (flag === '--is-inside-work-tree') return 'true'
    if (flag === '--show-toplevel') return '/repo'
    if (flag === '--git-common-dir' || flag === '--absolute-git-dir') return '/repo/.git'
    if (flag === 'HEAD') return markers.get('/repo/.git/HEAD') ?? 'main'
    return ''
  })
  const world: GitWorld = {
    canonical: async (path) => aliases.get(path) ?? path,
    stat: vi.fn(async (path) => (path.endsWith('.ts') ? 'file' : 'directory')),
    version: vi.fn(async (path) => markers.get(path) ?? null),
    git,
  }
  return { world, git, markers, aliases, now: () => now, advance: (ms: number) => (now += ms) }
}

describe('checkout identity reuse across parent directories', () => {
  it('discovers the root from the first subdirectory and reuses it for sibling paths', async () => {
    const f = fixture()
    const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
    const first = await resolver.resolve(use('/repo/lib/a.ts'))
    expect(first.checkout?.path).toBe('/repo')
    expect(f.git).toHaveBeenCalledTimes(3)
    const second = await resolver.resolve(use('/repo/foo/deep/b.ts'))
    expect(second).toEqual({ ...first, path: '/repo/foo/deep/b.ts', inputPath: '/repo/foo/deep/b.ts' })
    // One additional root confirmation is shared by all cross-directory reuse.
    expect(f.git).toHaveBeenCalledTimes(4)
    expect(f.world.version).toHaveBeenCalledWith('/repo/foo/.git')
    expect(f.world.version).toHaveBeenCalledWith('/repo/foo/deep/.git')
  })

  it('reuses all paths in a large multi-directory read without a Git call per parent', async () => {
    const f = fixture()
    const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
    for (let i = 0; i < 100; i++) {
      const resolved = await resolver.resolve(use(`/repo/dir-${i}/file.ts`))
      expect(resolved.checkout?.path).toBe('/repo')
    }
    expect(f.git).toHaveBeenCalledTimes(4)
  })

  it('does not use a prefix collision as a checkout ancestor', async () => {
    const f = fixture()
    const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
    await resolver.resolve(use('/repo/lib/a.ts'))
    await resolver.resolve(use('/repository/foo/b.ts'))
    expect(f.git).toHaveBeenCalledTimes(6)
  })

  it('keeps the original expiry instead of renewing it on every reused path', async () => {
    const f = fixture()
    const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
    await resolver.resolve(use('/repo/lib/a.ts'))
    f.advance(1_000)
    await resolver.resolve(use('/repo/foo/b.ts'))
    expect(f.git).toHaveBeenCalledTimes(4)
    f.advance(1_000)
    await resolver.resolve(use('/repo/bar/c.ts'))
    expect(f.git).toHaveBeenCalledTimes(7)
  })

  it('checks HEAD even if the Git directory itself has not changed', async () => {
    const f = fixture()
    const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
    await resolver.resolve(use('/repo/lib/a.ts'))
    f.markers.set('/repo/.git/HEAD', 'feature')
    expect((await resolver.resolve(use('/repo/foo/b.ts'))).checkout?.branch).toBe('feature')
    expect(f.git).toHaveBeenCalledTimes(6)
  })

  it('does not reuse across a changed root marker', async () => {
    const f = fixture()
    const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
    await resolver.resolve(use('/repo/lib/a.ts'))
    f.markers.set('/repo/.git', 'replacement')
    await resolver.resolve(use('/repo/foo/b.ts'))
    expect(f.git).toHaveBeenCalledTimes(6)
  })

  it('falls back when an intervening .git marker is a directory or gitfile', async () => {
    for (const marker of ['nested-directory', 'gitdir: /admin/worktree']) {
      const f = fixture()
      const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
      await resolver.resolve(use('/repo/lib/a.ts'))
      f.markers.set('/repo/foo/.git', marker)
      await resolver.resolve(use('/repo/foo/deep/b.ts'))
      expect(f.git).toHaveBeenCalledTimes(6)
      expect(f.git.mock.calls[3]?.[0]).toBe('/repo/foo/deep')
    }
  })

  it('rechecks missing markers when a nested repository appears during validation', async () => {
    const f = fixture()
    const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
    await resolver.resolve(use('/repo/lib/a.ts'))
    let reads = 0
    f.world.version = async (path) => {
      // The first check sees absence. A nested checkout appears before the next one.
      if (path === '/repo/foo/.git' && ++reads >= 2) f.markers.set(path, 'nested')
      return f.markers.get(path) ?? null
    }
    await resolver.resolve(use('/repo/foo/b.ts'))
    expect(f.git).toHaveBeenCalledTimes(6)
  })

  it('keeps file presence independent of the reused checkout', async () => {
    const f = fixture()
    const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
    await resolver.resolve(use('/repo/lib/a.ts'))
    f.world.stat = async (path) => (path === '/repo/foo/missing.ts' ? undefined : 'directory')
    const resolved = await resolver.resolve(use('/repo/foo/missing.ts'))
    expect(resolved.presence).toBe('removed')
    expect(resolved.checkout?.path).toBe('/repo')
    expect(f.git).toHaveBeenCalledTimes(4)
  })

  it('requires a version provider and a visible root .git marker for cross-directory reuse', async () => {
    for (const mode of ['no-version', 'no-root-marker']) {
      const f = fixture()
      if (mode === 'no-version') delete f.world.version
      else f.markers.delete('/repo/.git')
      const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
      await resolver.resolve(use('/repo/lib/a.ts'))
      await resolver.resolve(use('/repo/foo/b.ts'))
      expect(f.git).toHaveBeenCalledTimes(6)
    }
  })

  it('does not attribute files inside Git administrative directories to the working tree', async () => {
    const f = fixture()
    const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
    await resolver.resolve(use('/repo/lib/a.ts'))
    f.git.mockImplementation(async (_cwd, args) => (args.at(-1) === '--is-inside-work-tree' ? 'false' : undefined))
    const resolved = await resolver.resolve(use('/repo/.git/objects/a.ts'))
    expect(resolved.checkout).toBeUndefined()
    expect(f.git).toHaveBeenCalledTimes(4)
  })

  it('uses canonical paths rather than the spelling of a symlink', async () => {
    const f = fixture()
    const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
    await resolver.resolve(use('/repo/lib/a.ts'))
    f.aliases.set('/link/b.ts', '/repo/foo/b.ts')
    const resolved = await resolver.resolve(use('/link/b.ts'))
    expect(resolved.path).toBe('/repo/foo/b.ts')
    expect(resolved.inputPath).toBe('/link/b.ts')
    expect(resolved.checkout?.path).toBe('/repo')
    expect(f.git).toHaveBeenCalledTimes(4)
  })

  it('refuses a symlink retargeted while checkout validation is in progress', async () => {
    const f = fixture()
    const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
    await resolver.resolve(use('/repo/lib/a.ts'))
    let lookups = 0
    f.world.canonical = async (path) =>
      path === '/link/b.ts' ? (++lookups === 1 ? '/repo/foo/b.ts' : '/outside/b.ts') : path
    const resolved = await resolver.resolve(use('/link/b.ts'))
    expect(resolved.checkout).toBeUndefined()
  })

  it('keeps root evidence independent of the child directory where it was discovered', async () => {
    const f = fixture()
    const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
    await resolver.resolve(use('/repo/lib/a.ts'))
    // /repo/lib becomes a nested repo, but /repo/foo is still owned by the unchanged root.
    f.markers.set('/repo/lib/.git', 'new-nested-root')
    expect((await resolver.resolve(use('/repo/foo/b.ts'))).checkout?.path).toBe('/repo')
    expect(f.git).toHaveBeenCalledTimes(4)
  })

  it('falls back at a bare repository even though it has no .git marker', async () => {
    const f = fixture()
    const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
    await resolver.resolve(use('/repo/lib/a.ts'))
    for (const name of ['HEAD', 'objects', 'refs']) f.markers.set(`/repo/bare/${name}`, name)
    f.git.mockImplementation(async (_cwd, args) => (args.at(-1) === '--is-inside-work-tree' ? 'false' : undefined))
    const resolved = await resolver.resolve(use('/repo/bare/objects/a.ts'))
    expect(resolved.checkout).toBeUndefined()
    expect(f.git).toHaveBeenCalledTimes(4)
  })

  it('does not reuse across a checkout boundary deeper than the discovery bound', async () => {
    const f = fixture()
    const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
    await resolver.resolve(use('/repo/lib/a.ts'))
    await resolver.resolve(use('/repo/' + 'dir/'.repeat(70) + 'a.ts'))
    expect(f.git).toHaveBeenCalledTimes(6)
  })

  it('bounds marker validation across many expired observations and new sibling directories', async () => {
    const f = fixture()
    const resolver = new GitResolver(f.world, 1, 2_000, { now: f.now })
    await resolver.resolve(use('/repo/seed/a.ts'))
    const callsPerEpoch: number[] = []
    for (let epoch = 0; epoch < 25; epoch++) {
      const sibling = `/repo/sibling-${epoch}/a.ts`
      vi.mocked(f.world.version!).mockClear()
      await resolver.resolve(use(sibling))
      callsPerEpoch.push(vi.mocked(f.world.version!).mock.calls.length)
      f.advance(2_000)
      // Re-probe the reused parent after expiry, exercising inheritance from its prior.
      await resolver.resolve(use(sibling))
    }
    // Root evidence must not accumulate one more sibling's markers on every TTL renewal.
    expect(new Set(callsPerEpoch).size).toBe(1)
  })

  it('invalidates an exact-parent hit when a bare repository appears there', async () => {
    const f = fixture()
    const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
    await resolver.resolve(use('/repo/foo/a.ts'))
    for (const name of ['HEAD', 'objects', 'refs']) f.markers.set(`/repo/foo/${name}`, name)
    f.git.mockImplementation(async (_cwd, args) => (args.at(-1) === '--is-inside-work-tree' ? 'false' : undefined))
    expect((await resolver.resolve(use('/repo/foo/b.ts'))).checkout).toBeUndefined()
  })

  it('invalidates reused worktree identity on commondir or config.worktree changes', async () => {
    for (const name of ['commondir', 'config.worktree']) {
      const f = fixture()
      f.markers.set('/admin/worktree', 'admin')
      f.markers.set('/admin/worktree/HEAD', 'main')
      f.markers.set('/admin/worktree/commondir', '/admin/shared')
      f.markers.set('/admin/shared', 'shared')
      f.git.mockImplementation(async (_cwd, args) => {
        if (args.includes('--is-inside-work-tree') && args.length > 2)
          return 'true\n/repo\n/admin/shared\n/admin/worktree'
        if (args.includes('--show-toplevel') && args.includes('--git-common-dir'))
          return '/repo\n/admin/shared\n/admin/worktree'
        const flag = args.at(-1)
        if (flag === '--is-inside-work-tree') return 'true'
        if (flag === '--show-toplevel') return '/repo'
        if (flag === '--git-common-dir') return '/admin/shared'
        if (flag === '--absolute-git-dir') return '/admin/worktree'
        if (flag === 'HEAD') return 'main'
        return ''
      })
      const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
      expect((await resolver.resolve(use('/repo/lib/a.ts'))).checkout?.kind).toBe('worktree')
      f.markers.set(`/admin/worktree/${name}`, 'changed')
      await resolver.resolve(use('/repo/foo/b.ts'))
      expect(f.git).toHaveBeenCalledTimes(6)
    }
  })

  it('confirms discovery after a config change before the first metadata snapshot', async () => {
    const f = fixture()
    let root = '/repo',
      changed = false
    f.world.git = vi.fn(async (_cwd, args) => {
      if (args.includes('--is-inside-work-tree') && args.length > 2) return `true\n${root}\n/repo/.git\n/repo/.git`
      if (args.includes('--show-toplevel') && args.includes('--git-common-dir')) {
        // Discovery has already read the checkout root. core.worktree changes in-place
        // before the first metadata snapshot, without touching the directory token.
        const seen = root
        if (!changed) {
          changed = true
          root = '/changed-root'
          f.markers.set('/repo/.git/config', 'core.worktree=/changed-root')
        }
        return `${seen}\n/repo/.git\n/repo/.git`
      }
      const flag = args.at(-1)
      if (flag === '--is-inside-work-tree') return 'true'
      if (flag === '--show-toplevel') return root
      if (flag === '--git-common-dir') return '/repo/.git'
      if (flag === '--absolute-git-dir') return '/repo/.git'
      if (flag === 'HEAD') return 'main'
      return ''
    })
    const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
    expect((await resolver.resolve(use('/repo/lib/a.ts'))).checkout?.path).toBe('/repo')
    const next = await resolver.resolve(use('/repo/foo/b.ts'))
    expect(next).toEqual(await new GitResolver(f.world, 0).resolve(use('/repo/foo/b.ts')))
    expect(next.checkout?.path).toBe('/changed-root')
  })

  it('evicts root observations at the same configured capacity as other caches', async () => {
    const f = fixture()
    f.markers.set('/other/.git', 'other')
    f.world.git = vi.fn(async (cwd, args) => {
      const root = cwd.startsWith('/other') ? '/other' : '/repo'
      if (args.includes('--is-inside-work-tree') && args.length > 2) return `true\n${root}\n${root}/.git\n${root}/.git`
      if (args.includes('--show-toplevel') && args.includes('--git-common-dir'))
        return `${root}\n${root}/.git\n${root}/.git`
      const flag = args.at(-1)
      if (flag === '--is-inside-work-tree') return 'true'
      if (flag === '--show-toplevel') return root
      if (flag === '--git-common-dir' || flag === '--absolute-git-dir') return root + '/.git'
      if (flag === 'HEAD') return 'main'
      return ''
    })
    const resolver = new GitResolver(f.world, 1, 2_000, { now: f.now })
    await resolver.resolve(use('/repo/lib/a.ts'))
    await resolver.resolve(use('/other/lib/a.ts'))
    vi.mocked(f.world.git).mockClear()
    await resolver.resolve(use('/repo/foo/b.ts'))
    // /repo's root observation was evicted: this must perform full discovery, not reuse.
    expect(f.world.git).toHaveBeenCalledTimes(3)
  })

  it('shares the first root confirmation across concurrent sibling reads', async () => {
    const f = fixture()
    const resolver = new GitResolver(f.world, 512, 2_000, { now: f.now })
    await resolver.resolve(use('/repo/lib/a.ts'))
    const resolved = await Promise.all(
      Array.from({ length: 10 }, (_, index) => resolver.resolve(use(`/repo/sibling-${index}/file.ts`))),
    )
    expect(resolved.every((item) => item.checkout?.path === '/repo')).toBe(true)
    expect(f.git).toHaveBeenCalledTimes(4)
  })

  it('respects cacheSize=0', async () => {
    const f = fixture()
    const disabled = new GitResolver(f.world, 0, 2_000, { now: f.now })
    await disabled.resolve(use('/repo/lib/a.ts'))
    await disabled.resolve(use('/repo/foo/b.ts'))
    expect(f.git).toHaveBeenCalledTimes(6)
  })
})
