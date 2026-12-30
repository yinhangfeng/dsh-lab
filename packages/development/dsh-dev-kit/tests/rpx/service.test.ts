import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createRpxSummaryReader, type RpxSummaryDeps } from '../../src/rpx/service.ts'
import { readRpxState, type RpxRecord, type RpxState } from '../../src/rpx/inspect.ts'
import { RPX_LIMITS } from '../../src/rpx/types.ts'

const ENABLED = { enabled: true, stateDirectory: '/state', notes: [] }
const UID = 'a'.repeat(32)
function record(cwd: string | null, uid = UID): RpxRecord {
  return { uid, id: 'web', to: 'web.localhost', url: 'https://web.localhost', cwd }
}
function state(overrides: Partial<RpxState> = {}): RpxState {
  return { present: true, records: [], panelUrl: null, ...overrides }
}
function reader(overrides: Partial<RpxSummaryDeps> = {}) {
  return createRpxSummaryReader({
    getConfig: () => ENABLED,
    readCheckouts: async () => ({ roots: ['/repo'], workspaceRoot: null }),
    canonicalDirectory: async (path) => path,
    findConfig: async () => null,
    readState: async () => state(),
    ...overrides,
  })
}

describe('createRpxSummaryReader', () => {
  it('reads nothing while disabled', async () => {
    const readCheckouts = vi.fn(),
      readState = vi.fn(),
      canonicalDirectory = vi.fn(),
      findConfig = vi.fn()
    await expect(
      reader({
        getConfig: () => ({
          ...ENABLED,
          enabled: false,
          stateDirectory: 'invalid-disabled-path',
          notes: ['config-invalid'],
        }),
        readCheckouts,
        readState,
        canonicalDirectory,
        findConfig,
      })('session'),
    ).resolves.toEqual({
      schemaVersion: 1,
      state: 'disabled',
      panelUrl: null,
      directories: [],
    })
    for (const probe of [readCheckouts, readState, canonicalDirectory, findConfig]) expect(probe).not.toHaveBeenCalled()
  })

  it('keeps the remaining directories when one admitted root no longer exists', async () => {
    // A removed Agent worktree used to fail the whole summary, which silently removed
    // every RPX badge in the session.
    const summary = await reader({
      readCheckouts: async () => ({ roots: ['/alias/gone', '/alias/repo'], workspaceRoot: null }),
      canonicalDirectory: async (path) => {
        if (path === '/alias/gone') throw new Error('RPX directory is unavailable')
        return path.replace('/alias', '/real')
      },
      findConfig: async (path) => (path === '/real/repo' ? 'rpx.config.yaml' : null),
      readState: async () => state({ records: [record('/alias/gone'), record('/alias/repo')] }),
    })('session')
    expect(summary.state).toBe('ready')
    expect(summary.directories.map((directory) => directory.path)).toEqual(['/real/repo'])
    expect(summary.partial).toBe(true)
    expect(summary.issues).toContain('cwd-unavailable')
  })

  it('publishes only fixed config paths beneath admitted canonical configured directories', async () => {
    const findConfig = vi.fn(async (path: string) =>
      path === '/real/repo' || path === '/real/repo/apps/web' ? 'rpx.config.yaml' : null,
    )
    const summary = await reader({
      readCheckouts: async () => ({ roots: ['/alias/repo'], workspaceRoot: null }),
      canonicalDirectory: async (path) => path.replace('/alias', '/real'),
      findConfig,
      readState: async () => state({ records: [record('/alias/repo/apps/web')] }),
    })('session')
    expect(summary.directories).toMatchObject([
      {
        path: '/real/repo',
        hasConfig: true,
        configPath: '/real/repo/rpx.config.yaml',
        checkoutRoot: '/real/repo',
        services: [],
      },
      {
        path: '/real/repo/apps/web',
        hasConfig: true,
        configPath: '/real/repo/apps/web/rpx.config.yaml',
        checkoutRoot: '/real/repo',
        services: [{ cwd: '/real/repo/apps/web' }],
      },
    ])
    expect(summary.partial).toBeUndefined()
    expect(findConfig.mock.calls.map(([path]) => path)).toEqual(['/real/repo', '/real/repo/apps/web'])
    expect(JSON.stringify(summary)).not.toContain('/alias')
  })

  it('keeps a legal missing-config candidate for registry-only checkout and workspace cwd directories', async () => {
    const findConfig = vi.fn(async (_path: string) => null)
    const summary = await reader({
      readCheckouts: async () => ({ roots: ['/alias/repo'], workspaceRoot: '/real' }),
      canonicalDirectory: async (path) => path.replace('/alias', '/real'),
      findConfig,
      readState: async () =>
        state({ records: [record('/alias/repo/apps/web'), record('/real/other/app', 'b'.repeat(32))] }),
    })('session')
    expect(summary.directories).toMatchObject([
      {
        path: '/real/repo',
        hasConfig: false,
        configPath: '/real/repo/rpx.config.yaml',
        checkoutRoot: '/real/repo',
        services: [{ cwd: '/real/repo/apps/web' }],
      },
      {
        path: '/real/other/app',
        hasConfig: false,
        configPath: '/real/other/app/rpx.config.yaml',
        checkoutRoot: null,
        services: [{ cwd: '/real/other/app' }],
      },
    ])
    expect(summary.partial).toBeUndefined()
    expect(findConfig.mock.calls.map(([path]) => path)).toEqual([
      '/real/repo',
      '/real',
      '/real/repo/apps/web',
      '/real/other/app',
    ])
  })

  it('withholds config paths for failed or non-boolean probes while retaining registered services as partial', async () => {
    for (const probe of [
      async () => {
        throw new Error('PRIVATE config path or credential')
      },
      ...[undefined, 'yes', 1, {}, 'rpx.config.json'].map((result) => async () => result as never),
    ]) {
      const findConfig = vi.fn(probe)
      const summary = await reader({ findConfig, readState: async () => state({ records: [record('/repo')] }) })(
        'session',
      )
      expect(summary).toMatchObject({
        state: 'ready',
        partial: true,
        issues: ['config-unavailable'],
        directories: [
          {
            path: '/repo',
            hasConfig: false,
            configPath: null,
            checkoutRoot: '/repo',
            services: [{ cwd: '/repo' }],
          },
        ],
      })
      expect(summary.reason).toBeUndefined()
      expect(findConfig).toHaveBeenCalledExactlyOnceWith('/repo')
      expect(JSON.stringify(summary)).not.toContain('PRIVATE')
    }
  })

  it('tracks config probe failure per directory, without suppressing healthy configured or missing candidates', async () => {
    const findConfig = vi.fn(async (path: string) => {
      if (path === '/repo') throw new Error('PRIVATE EACCES')
      return path === '/repo/configured' ? 'rpx.config.yaml' : null
    })
    const summary = await reader({
      readCheckouts: async () => ({ roots: ['/repo'], workspaceRoot: '/ws' }),
      findConfig,
      readState: async () =>
        state({
          records: [
            record('/repo/app'),
            record('/repo/configured', 'b'.repeat(32)),
            record('/ws/registry-only', 'c'.repeat(32)),
          ],
        }),
    })('session')
    expect(summary).toMatchObject({ partial: true, issues: ['config-unavailable'] })
    expect(
      summary.directories.map(({ path, hasConfig, configPath, checkoutRoot, services }) => ({
        path,
        hasConfig,
        configPath,
        checkoutRoot,
        cwds: services.map((service) => service.cwd),
      })),
    ).toEqual([
      { path: '/repo', hasConfig: false, configPath: null, checkoutRoot: '/repo', cwds: ['/repo/app'] },
      {
        path: '/repo/configured',
        hasConfig: true,
        configPath: '/repo/configured/rpx.config.yaml',
        checkoutRoot: '/repo',
        cwds: ['/repo/configured'],
      },
      {
        path: '/ws/registry-only',
        hasConfig: false,
        configPath: '/ws/registry-only/rpx.config.yaml',
        checkoutRoot: null,
        cwds: ['/ws/registry-only'],
      },
    ])
    expect(findConfig.mock.calls.filter(([path]) => path === '/repo')).toHaveLength(1)
    expect(JSON.stringify(summary)).not.toContain('PRIVATE')
  })

  it('fails closed on invalid enabled configuration without probing any dependency', async () => {
    const readCheckouts = vi.fn(),
      readState = vi.fn()
    for (const config of [
      { ...ENABLED, stateDirectory: '' },
      { ...ENABLED, stateDirectory: 'relative' },
      { ...ENABLED, stateDirectory: '/state\nsecret' },
      { ...ENABLED, notes: ['state-directory-not-absolute'] },
      { ...ENABLED, enabled: 'true' },
      null,
    ]) {
      await expect(reader({ getConfig: () => config as never, readCheckouts, readState })('session')).rejects.toThrow(
        'Invalid RPX',
      )
    }
    expect(readCheckouts).not.toHaveBeenCalled()
    expect(readState).not.toHaveBeenCalled()
  })

  it('does not attribute legal missing cwd records to configured roots or describe the registry as empty', async () => {
    for (const raw of [record(null), { uid: UID, to: 'web.localhost' }]) {
      const summary = await reader({
        findConfig: async () => 'rpx.config.yaml',
        readState: async () => state({ records: [raw as RpxRecord] }),
      })('session')
      expect(summary).toMatchObject({
        state: 'ready',
        directories: [{ path: '/repo', hasConfig: true, configPath: '/repo/rpx.config.yaml', services: [] }],
      })
      expect(summary.partial).toBeUndefined()
      expect(summary.reason).toBeUndefined()
    }
  })

  it('marks injected malformed cwd/uid/record partial rather than empty configured success', async () => {
    for (const raw of [
      null,
      {},
      { ...record('/repo'), uid: 42 },
      { ...record('/repo'), cwd: 42 },
      { ...record('/repo'), cwd: 'app' },
      { ...record('/repo'), cwd: '/repo\0secret' },
      { ...record('/repo'), cwd: '/repo\u0085secret' },
    ]) {
      const summary = await reader({
        findConfig: async () => 'rpx.config.yaml',
        readState: async () => state({ records: [raw as RpxRecord] }),
      })('session')
      expect(summary).toMatchObject({
        state: 'ready',
        partial: true,
        issues: ['registry-entry-invalid'],
        directories: [{ path: '/repo', services: [] }],
      })
      expect(summary.reason).toBeUndefined()
    }
  })

  it('fails closed on unknown state envelopes/issues and session scope input', async () => {
    for (const raw of [
      null,
      {},
      { ...state(), present: 'true' },
      { ...state(), records: null },
      { ...state(), issues: ['SECRET ERROR'] },
      { ...state(), issues: 'registry-limit' },
      { ...state(), present: false, records: [record('/repo')] },
    ])
      await expect(reader({ readState: async () => raw as never })('session')).rejects.toThrow('Invalid RPX state')
    for (const scope of [
      null,
      {},
      { roots: null, workspaceRoot: null },
      { roots: [42], workspaceRoot: null },
      { roots: [], workspaceRoot: 'relative' },
    ])
      await expect(reader({ readCheckouts: async () => scope as never })('session')).rejects.toThrow(
        'Invalid RPX session',
      )
  })

  it('carries the registry kind/persistence onto the summary and drops invalid values', async () => {
    const summary = await reader({
      readState: async () =>
        state({
          records: [
            { ...record('/repo'), kind: 'static', persistence: 'persistent' } as RpxRecord,
            {
              uid: 'b'.repeat(32),
              id: 'odd',
              to: null,
              url: null,
              cwd: '/repo',
              kind: 'wild',
              persistence: 'forever',
            } as never,
          ],
        }),
    })('session')
    const services = summary.directories.flatMap((directory) => directory.services)
    expect(services).toHaveLength(2)
    // Registry display metadata stays distinct from config presence and directory attribution.
    expect(services[0]).toMatchObject({ kind: 'static', persistence: 'persistent' })
    expect(services[1]).not.toHaveProperty('kind')
    expect(services[1]).not.toHaveProperty('persistence')
  })

  it('sanitizes injected URL/metadata and reports unknown config presence', async () => {
    const summary = await reader({
      findConfig: async () => 'yes' as never,
      readState: async () =>
        state({
          panelUrl: 'https://user:secret@box',
          records: [{ ...record('/repo'), id: { secret: 'hidden' }, url: 'https://user:secret@box' } as never],
        }),
    })('session')
    expect(summary).toMatchObject({
      panelUrl: null,
      partial: true,
      issues: ['dashboard-invalid', 'config-unavailable'],
      directories: [{ hasConfig: false, configPath: null, services: [{ id: null, url: null }] }],
    })
    expect(JSON.stringify(summary)).not.toContain('secret')
    const wildcard = await reader({
      readState: async () => state({ records: [{ ...record('/repo'), to: '*.localhost' }] }),
    })('session')
    expect(wildcard.directories[0]?.services[0]?.url).toBeNull()
  })

  it('keeps configured directories when state is missing', async () => {
    const summary = await reader({
      findConfig: async () => 'rpx.config.yaml',
      readState: async () => state({ present: false }),
    })('session')
    expect(summary).toMatchObject({
      state: 'unavailable',
      reason: 'state-dir-missing',
      directories: [{ path: '/repo', hasConfig: true, configPath: '/repo/rpx.config.yaml', services: [] }],
    })
  })

  it('distinguishes a truly empty registry from failed/partial reads', async () => {
    expect(await reader()('session')).toMatchObject({ state: 'ready', reason: 'no-entries', directories: [] })
    const partial = await reader({ readState: async () => state({ issues: ['registry-entry-invalid'] }) })('session')
    expect(partial.partial).toBe(true)
    expect(partial.reason).toBeUndefined()
    await expect(
      reader({
        readState: async () => {
          throw new Error('EACCES')
        },
      })('session'),
    ).rejects.toThrow('EACCES')
  })

  it('maps parent workspace, project, worktree and nested repos exactly once', async () => {
    const roots = ['/ws', '/ws/project', '/ws/project/nested', '/ws/project@feature']
    const records = [
      record('/ws/project/apps/web'),
      record('/ws/project/nested/app', 'b'.repeat(32)),
      record('/ws/project@feature/app', 'c'.repeat(32)),
      record('/ws/unobserved@other/app', 'd'.repeat(32)),
    ]
    const summary = await reader({
      readCheckouts: async () => ({ roots, workspaceRoot: '/ws' }),
      readState: async () => state({ records }),
    })('session')
    expect(summary.directories.map((entry) => [entry.path, entry.services.map((service) => service.cwd)])).toEqual([
      ['/ws/project', ['/ws/project/apps/web']],
      ['/ws/project/nested', ['/ws/project/nested/app']],
      ['/ws/project@feature', ['/ws/project@feature/app']],
      ['/ws/unobserved@other/app', ['/ws/unobserved@other/app']],
    ])
    expect(summary.directories.every((entry) => entry.attribution === 'cwd')).toBe(true)
    expect(summary.directories.flatMap((entry) => entry.services)).toHaveLength(4)
    expect(summary.directories.find((entry) => entry.path === '/ws')).toBeUndefined()
  })

  it('retains specific worktree cwds with only workspaceRoot, without guessing repo or branch', async () => {
    const cwds = ['/ws/repo@fix-one', '/ws/repo@fix_two', '/ws/repo@audit', '/ws/repo@agent-run']
    const summary = await reader({
      readCheckouts: async () => ({ roots: [], workspaceRoot: '/ws' }),
      readState: async () => state({ records: cwds.map((cwd, index) => record(cwd, String(index).repeat(32))) }),
    })('session')
    expect(summary.directories.map((entry) => entry.path)).toEqual(cwds)
    expect(summary.directories.every((entry) => entry.checkoutRoot === null && !entry.hasConfig)).toBe(true)
    expect(summary.directories.map((entry) => entry.configPath)).toEqual(
      cwds.map((cwd) => join(cwd, 'rpx.config.yaml')),
    )
  })

  it('does not treat a canonical alias of the workspace as a project owner', async () => {
    const summary = await reader({
      readCheckouts: async () => ({ roots: ['/alias'], workspaceRoot: '/ws' }),
      canonicalDirectory: async (path) => path.replace('/alias', '/ws'),
      readState: async () => state({ records: [record('/alias/project')] }),
    })('session')
    expect(summary.directories.map((entry) => [entry.path, entry.checkoutRoot])).toEqual([['/ws/project', null]])
  })

  it('admits canonical cwd beneath alias roots and keeps mixed lexical/canonical nested owners specific', async () => {
    const canonicalDirectory = vi.fn(async (path: string) => path.replace('/alias', '/real'))
    const summary = await reader({
      readCheckouts: async () => ({ roots: ['/alias/project', '/alias/project/nested'], workspaceRoot: null }),
      canonicalDirectory,
      readState: async () =>
        state({
          records: [
            record('/real/project/apps/web'),
            record('/alias/project/apps/api', 'b'.repeat(32)),
            record('/real/project/nested/app', 'c'.repeat(32)),
            record('/alias/project/nested/api', 'd'.repeat(32)),
          ],
        }),
    })('session')
    expect(
      summary.directories.map((entry) => [
        entry.path,
        entry.checkoutRoot,
        entry.services.map((service) => service.cwd),
      ]),
    ).toEqual([
      ['/real/project', '/real/project', ['/real/project/apps/web', '/real/project/apps/api']],
      ['/real/project/nested', '/real/project/nested', ['/real/project/nested/app', '/real/project/nested/api']],
    ])
    expect(summary.partial).toBeUndefined()
    expect(canonicalDirectory.mock.calls.map(([path]) => path)).toEqual([
      '/alias/project',
      '/alias/project/nested',
      '/real/project/apps/web',
      '/alias/project/apps/api',
      '/real/project/nested/app',
      '/alias/project/nested/api',
    ])
  })

  it('does not let a broad lexical workspace steal canonical-string checkout ownership', async () => {
    const summary = await reader({
      readCheckouts: async () => ({ roots: ['/alias/project'], workspaceRoot: '/real' }),
      canonicalDirectory: async (path) => path.replace('/alias', '/real'),
      readState: async () =>
        state({ records: [record('/real/project/app'), record('/real/other/worktree', 'b'.repeat(32))] }),
    })('session')
    expect(summary.directories.map((entry) => [entry.path, entry.checkoutRoot])).toEqual([
      ['/real/project', '/real/project'],
      ['/real/other/worktree', null],
    ])
    expect(summary.partial).toBeUndefined()
  })

  it('keeps canonical-string admission fenced against cross-checkout and outside-scope retargeting', async () => {
    const findConfig = vi.fn(async (_path: string) => null)
    const summary = await reader({
      readCheckouts: async () => ({ roots: ['/alias/a', '/alias/b'], workspaceRoot: '/real' }),
      canonicalDirectory: async (path) =>
        path === '/real/a/link'
          ? '/real/b/app'
          : path === '/real/a/escape'
            ? '/outside'
            : path.replace('/alias', '/real'),
      findConfig,
      readState: async () => state({ records: [record('/real/a/link'), record('/real/a/escape', 'b'.repeat(32))] }),
    })('session')
    expect(summary).toMatchObject({ directories: [], partial: true, issues: ['cwd-outside-scope'] })
    expect(findConfig.mock.calls.map(([path]) => path)).toEqual(['/real/a', '/real/b', '/real'])
  })

  it('does not probe unknown reverse aliases outside both admitted lexical and canonical strings', async () => {
    const canonicalDirectory = vi.fn(async (path: string) => path.replace('/unknown-alias', '/real'))
    const findConfig = vi.fn(async (_path: string) => null)
    const summary = await reader({
      readCheckouts: async () => ({ roots: ['/real/project'], workspaceRoot: '/real' }),
      canonicalDirectory,
      findConfig,
      readState: async () => state({ records: [record('/unknown-alias/project/app')] }),
    })('session')
    expect(summary.directories).toEqual([])
    expect(summary.reason).toBeUndefined()
    expect(canonicalDirectory.mock.calls.map(([path]) => path)).toEqual(['/real/project', '/real'])
    expect(findConfig.mock.calls.map(([path]) => path)).toEqual(['/real/project', '/real'])
  })

  it('reports unavailable admitted canonical cwd probes as partial, not complete empty registration', async () => {
    for (const code of ['ENOENT', 'EACCES']) {
      const summary = await reader({
        readCheckouts: async () => ({ roots: ['/alias/project'], workspaceRoot: null }),
        canonicalDirectory: async (path) => {
          if (path === '/real/project/app') throw Object.assign(new Error('PRIVATE'), { code })
          return path.replace('/alias', '/real')
        },
        findConfig: async () => 'rpx.config.yaml',
        readState: async () => state({ records: [record('/real/project/app')] }),
      })('session')
      expect(summary).toMatchObject({
        partial: true,
        issues: ['cwd-unavailable'],
        directories: [{ path: '/real/project', services: [] }],
      })
      expect(summary.reason).toBeUndefined()
      expect(JSON.stringify(summary)).not.toContain('PRIVATE')
    }
  })

  it('does not attach other worktrees to recent project roots', async () => {
    const summary = await reader({
      readCheckouts: async () => ({
        roots: ['/ws/repo', '/ws/repo@current'],
        workspaceRoot: '/ws',
      }),
      readState: async () => state({ records: [record('/ws/repo@other')] }),
    })('session')
    expect(summary.directories.map((entry) => entry.path)).toEqual(['/ws/repo@other'])
  })

  it('deduplicates roots, paths and uid while keeping multiple services in the same repo', async () => {
    const findConfig = vi.fn(async () => null),
      canonicalDirectory = vi.fn(async (path: string) => path)
    const summary = await reader({
      readCheckouts: async () => ({ roots: ['/repo', '/repo/', '/repo'], workspaceRoot: null }),
      canonicalDirectory,
      findConfig,
      readState: async () =>
        state({
          records: [
            record('/repo/app'),
            record('/repo/app', 'b'.repeat(32)),
            record('/repo/app'),
            record('/repo/api', 'c'.repeat(32)),
          ],
        }),
    })('session')
    expect(summary.directories).toHaveLength(1)
    expect(summary.directories[0]?.services).toHaveLength(3)
    expect(canonicalDirectory.mock.calls.map(([path]) => path)).toEqual(['/repo', '/repo/app', '/repo/api'])
    expect(findConfig.mock.calls).toHaveLength(3)
  })

  it('reuses a root probe when service cwd is that exact canonical directory', async () => {
    const canonicalDirectory = vi.fn(async (path: string) => path)
    const summary = await reader({ canonicalDirectory, readState: async () => state({ records: [record('/repo/')] }) })(
      'session',
    )
    expect(canonicalDirectory.mock.calls).toEqual([['/repo']])
    expect(summary.directories[0]?.services[0]?.cwd).toBe('/repo')
  })

  it('checks only recognized roots and candidate cwd configs; never infers configuration provenance', async () => {
    const findConfig = vi.fn(async (path: string) =>
      path === '/repo' || path === '/repo/apps/web' ? 'rpx.config.yaml' : null,
    )
    const summary = await reader({ findConfig, readState: async () => state({ records: [record('/repo/apps/web')] }) })(
      'session',
    )
    expect(summary.directories.find((entry) => entry.path === '/repo')?.services).toEqual([])
    expect(summary.directories.find((entry) => entry.path === '/repo/apps/web')).toMatchObject({
      hasConfig: true,
      attribution: 'cwd',
      checkoutRoot: '/repo',
      services: [{ cwd: '/repo/apps/web' }],
    })
    expect(findConfig.mock.calls.map(([path]) => path)).toEqual(['/repo', '/repo/apps/web'])
  })

  it('keeps a workspace config separate from child service cwd association', async () => {
    const summary = await reader({
      readCheckouts: async () => ({ roots: ['/ws'], workspaceRoot: '/ws' }),
      findConfig: async (path) => (path === '/ws' ? 'rpx.config.yaml' : null),
      readState: async () => state({ records: [record('/ws/project/app')] }),
    })('session')
    expect(summary.directories.map((entry) => [entry.path, entry.hasConfig, entry.services.length])).toEqual([
      ['/ws', true, 0],
      ['/ws/project/app', false, 1],
    ])
  })

  it('rejects outside cwd and prefix-neighbours before any filesystem probe', async () => {
    const canonicalDirectory = vi.fn(async (path: string) => path)
    const findConfig = vi.fn(async (_path: string) => null)
    const summary = await reader({
      canonicalDirectory,
      findConfig,
      readState: async () =>
        state({
          records: [record('/repo-other/app'), record('/outside'), record('/repo/../../outside'), record(null)],
        }),
    })('session')
    expect(summary.directories).toEqual([])
    expect(canonicalDirectory.mock.calls.map(([path]) => path)).toEqual(['/repo'])
    expect(findConfig.mock.calls.map(([path]) => path)).toEqual(['/repo'])
    expect(JSON.stringify(summary)).not.toContain('rpx.config')
  })

  it('rejects canonical escapes and intra-workspace nested-repo retargeting', async () => {
    const findConfig = vi.fn(async (_path: string) => null)
    const summary = await reader({
      readCheckouts: async () => ({ roots: ['/ws/a', '/ws/b'], workspaceRoot: '/ws' }),
      canonicalDirectory: async (path) =>
        path === '/ws/a/escape' ? '/outside' : path === '/ws/a/link' ? '/ws/b/app' : path,
      findConfig,
      readState: async () => state({ records: [record('/ws/a/escape'), record('/ws/a/link', 'b'.repeat(32))] }),
    })('session')
    expect(summary.directories).toEqual([])
    expect(summary).toMatchObject({ partial: true, issues: ['cwd-outside-scope'] })
    expect(findConfig.mock.calls.map(([path]) => path)).toEqual(['/ws/a', '/ws/b', '/ws'])
  })

  it('exposes config/cwd probe failures instead of reporting empty success', async () => {
    const summary = await reader({
      findConfig: async () => {
        throw new Error('EACCES')
      },
      canonicalDirectory: async (path) => {
        if (path === '/repo/app') throw new Error('EACCES')
        return path
      },
      readState: async () => state({ records: [record('/repo/app')] }),
    })('session')
    expect(summary).toMatchObject({ partial: true, issues: ['config-unavailable', 'cwd-unavailable'] })
    expect(summary.reason).toBeUndefined()
  })

  it('fails closed on excessive root input, and degrades an unresolvable nested root to partial', async () => {
    const canonicalDirectory = vi.fn(async (path: string) => path),
      readState = vi.fn(async () => state())
    await expect(
      reader({
        canonicalDirectory,
        readState,
        readCheckouts: async () => ({
          roots: Array.from({ length: RPX_LIMITS.sessionRoots + 1 }, (_, index) => `/repo/${index}`),
          workspaceRoot: null,
        }),
      })('session'),
    ).rejects.toThrow('roots exceed budget')
    expect(canonicalDirectory).not.toHaveBeenCalled()
    expect(readState).not.toHaveBeenCalled()
    await expect(
      reader({
        readCheckouts: async () => ({
          roots: Array.from({ length: RPX_LIMITS.rootInputs + 1 }, () => '/repo'),
          workspaceRoot: null,
        }),
      })('session'),
    ).rejects.toThrow('root input exceeds budget')
    // An unresolvable root must not remove the whole badge list, but its records may
    // never be re-attributed to the surviving parent root.
    const findConfig = vi.fn(async (path: string) => (path === '/repo' ? 'rpx.config.yaml' : null))
    const summary = await reader({
      readCheckouts: async () => ({ roots: ['/repo', '/repo/nested'], workspaceRoot: null }),
      canonicalDirectory: async (path) => {
        if (path.endsWith('/nested')) throw new Error('EACCES')
        return path
      },
      findConfig,
      readState: async () => state({ records: [record('/repo/nested/apps/web'), record('/repo')] }),
    })('session')
    expect(summary.state).toBe('ready')
    expect(summary.partial).toBe(true)
    expect(summary.issues).toContain('cwd-unavailable')
    expect(summary.directories.map((directory) => directory.path)).toEqual(['/repo'])
    // The surviving root keeps its own record; the unresolved nested root's service is
    // not re-attributed to it.
    expect(summary.directories[0]!.services.map((service) => service.cwd)).toEqual(['/repo'])
    expect(JSON.stringify(summary)).not.toContain('/repo/nested/apps/web')
  })

  it('never publishes a config path when a recognized root is invalid or fails canonical admission', async () => {
    for (const canonicalDirectory of [
      async () => 'relative',
      async () => `/repo${String.fromCharCode(0)}private`,
      async () => {
        throw new Error('PRIVATE root unavailable')
      },
    ]) {
      const findConfig = vi.fn(async () => 'rpx.config.yaml' as const)
      const readState = vi.fn(async () => state({ records: [record('/repo')] }))
      // No directory, no config candidate, no error text: an unusable root contributes
      // nothing to the wire beyond the fixed partial reason.
      const summary = await reader({ canonicalDirectory, findConfig, readState })('session')
      expect(summary.directories).toEqual([])
      expect(summary.issues).toContain('cwd-unavailable')
      expect(JSON.stringify(summary)).not.toContain('/repo')
      expect(JSON.stringify(summary)).not.toContain('PRIVATE')
    }
  })

  it('bounds candidate probes and returned directories even for many valid records', async () => {
    const canonicalDirectory = vi.fn(async (path: string) => path)
    const records = Array.from({ length: RPX_LIMITS.candidateDirectories + 20 }, (_, index) =>
      record(`/ws/project-${index}`, index.toString(16).padStart(32, '0')),
    )
    const summary = await reader({
      canonicalDirectory,
      readCheckouts: async () => ({ roots: [], workspaceRoot: '/ws' }),
      readState: async () => state({ records }),
    })('session')
    expect(summary.directories).toHaveLength(RPX_LIMITS.directories)
    expect(canonicalDirectory).toHaveBeenCalledTimes(1 + RPX_LIMITS.candidateDirectories)
    expect(summary.issues).toEqual(expect.arrayContaining(['directory-limit', 'candidate-limit']))
  })

  it('caps services per directory and injected record inputs, marking both limits', async () => {
    const records = Array.from({ length: RPX_LIMITS.registryEntries + 1 }, (_, index) =>
      record('/repo/app', index.toString(16).padStart(32, '0')),
    )
    const summary = await reader({ readState: async () => state({ records }) })('session')
    expect(summary.directories[0]?.services).toHaveLength(RPX_LIMITS.servicesPerDirectory)
    expect(summary.issues).toEqual(expect.arrayContaining(['records-limit', 'services-limit']))
  })
})

/** Only remove the exact mkdtemp fixture after rechecking its canonical location. */
async function withRegistry(
  run: (fixture: { root: string; project: string; stateDirectory: string; registry: string }) => Promise<void>,
) {
  const temporaryRoot = await realpath(tmpdir())
  const root = await mkdtemp(join(temporaryRoot, 'dsh-rpx-readonly-'))
  const project = join(root, 'project'),
    stateDirectory = join(root, 'state'),
    registry = join(stateDirectory, 'registry.d')
  try {
    await mkdir(project)
    await mkdir(registry, { recursive: true })
    await run({ root, project, stateDirectory, registry })
  } finally {
    const canonical = await realpath(root)
    if (
      canonical !== root ||
      dirname(canonical) !== temporaryRoot ||
      !basename(canonical).startsWith('dsh-rpx-readonly-')
    )
      // eslint-disable-next-line no-unsafe-finally -- fail closed rather than remove an unexpected canonical target.
      throw new Error('Refusing unsafe RPX fixture cleanup')
    await rm(canonical, { recursive: true, force: true })
  }
}

function diskReader(project: string, stateDirectory: string) {
  return createRpxSummaryReader({
    getConfig: () => ({ ...ENABLED, stateDirectory }),
    readCheckouts: async () => ({ roots: [project], workspaceRoot: null }),
    canonicalDirectory: async (path) => {
      const canonical = await realpath(path)
      if (!(await stat(canonical)).isDirectory()) throw new Error('not a directory')
      return canonical
    },
    findConfig: async (path) => {
      for (const filename of ['rpx.config.yaml', 'rpx.config.yml', 'rpx.config.ts'] as const) {
        try {
          if ((await stat(join(path, filename))).isFile()) return filename
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      return null
    },
  })
}

describe('real temporary RPX registry boundary', () => {
  it('reports partial for numeric/relative/control cwd, without executing config or modifying records', async () => {
    await withRegistry(async ({ project, stateDirectory, registry }) => {
      await writeFile(join(project, 'rpx.config.yaml'), 'must never be read or executed')
      const file = join(registry, 'invalid.json')
      for (const cwd of [42, 'app', `${project}\0secret`, `${project}\nsecret`, `${project}\u0085secret`]) {
        const text = JSON.stringify({ uid: UID, cwd, command: 'PRIVATE COMMAND', env: { SECRET: 'PRIVATE' } })
        await writeFile(file, text)
        const summary = await diskReader(project, stateDirectory)('session')
        expect(summary).toMatchObject({
          state: 'ready',
          partial: true,
          issues: ['registry-entry-invalid'],
          directories: [{ path: project, hasConfig: true, configPath: join(project, 'rpx.config.yaml'), services: [] }],
        })
        expect(summary.reason).toBeUndefined()
        expect(JSON.stringify(summary)).not.toContain('PRIVATE')
        expect(await readFile(file, 'utf8')).toBe(text)
      }
    })
  })

  it('returns a fixed candidate path for an actual registry-only directory with no config file', async () => {
    await withRegistry(async ({ project, stateDirectory, registry }) => {
      const file = join(registry, 'registered-only.json')
      const text = JSON.stringify({ uid: UID, cwd: project, command: 'PRIVATE COMMAND', env: { SECRET: 'PRIVATE' } })
      await writeFile(file, text)
      const summary = await diskReader(project, stateDirectory)('session')
      expect(summary).toMatchObject({
        state: 'ready',
        directories: [
          {
            path: project,
            hasConfig: false,
            configPath: join(project, 'rpx.config.yaml'),
            checkoutRoot: project,
            services: [{ uid: UID, cwd: project }],
          },
        ],
      })
      expect(summary.partial).toBeUndefined()
      expect(await readFile(file, 'utf8')).toBe(text)
      expect(JSON.stringify(summary)).not.toContain('PRIVATE')
      await expect(stat(join(project, 'rpx.config.yaml'))).rejects.toMatchObject({ code: 'ENOENT' })
    })
  })

  it('preserves a valid legacy definition without cwd but never assigns it to the configured project', async () => {
    await withRegistry(async ({ project, stateDirectory, registry }) => {
      await writeFile(join(project, 'rpx.config.yaml'), 'must never be read or executed')
      await writeFile(
        join(registry, 'legacy.json'),
        JSON.stringify({ uid: UID, to: 'legacy.localhost', mode: 'static' }),
      )
      const state = await readRpxState(stateDirectory)
      expect(state.records).toEqual([
        { uid: UID, id: null, to: 'legacy.localhost', url: 'https://legacy.localhost', cwd: null },
      ])
      expect(state.issues).toBeUndefined()
      const summary = await diskReader(project, stateDirectory)('session')
      expect(summary).toMatchObject({
        state: 'ready',
        directories: [{ path: project, hasConfig: true, configPath: join(project, 'rpx.config.yaml'), services: [] }],
      })
      expect(summary.partial).toBeUndefined()
      expect(summary.reason).toBeUndefined()
    })
  })

  it('associates actual canonical registry cwd through a recognized symlink root alongside lexical alias cwd', async () => {
    await withRegistry(async ({ root, project, stateDirectory, registry }) => {
      const alias = join(root, 'project-link')
      await symlink(project, alias)
      await mkdir(join(project, 'app'))
      await writeFile(join(registry, 'canonical.json'), JSON.stringify({ uid: UID, cwd: join(project, 'app') }))
      await writeFile(join(registry, 'alias.json'), JSON.stringify({ uid: 'b'.repeat(32), cwd: join(alias, 'app') }))
      const summary = await diskReader(alias, stateDirectory)('session')
      expect(summary.directories).toHaveLength(1)
      expect(summary.directories[0]).toMatchObject({
        path: project,
        hasConfig: false,
        configPath: join(project, 'rpx.config.yaml'),
        checkoutRoot: project,
        services: [{ cwd: join(project, 'app') }, { cwd: join(project, 'app') }],
      })
      expect(summary.partial).toBeUndefined()
    })
  })

  it('rejects actual canonical cwd escapes without assigning the service to its lexical project', async () => {
    await withRegistry(async ({ root, project, stateDirectory, registry }) => {
      const outside = join(root, 'outside')
      await mkdir(outside)
      const cwd = join(project, 'escape')
      await symlink(outside, cwd)
      await writeFile(join(registry, 'escape.json'), JSON.stringify({ uid: UID, cwd }))
      const summary = await diskReader(project, stateDirectory)('session')
      expect(summary).toMatchObject({ state: 'ready', partial: true, issues: ['cwd-outside-scope'], directories: [] })
      expect(JSON.stringify(summary)).not.toContain('rpx.config')
      expect(JSON.stringify(summary)).not.toContain(outside)
    })
  })

  it('enforces actual byte/UTF-8/symlink file boundaries while retaining the safe subset', async () => {
    await withRegistry(async ({ project, stateDirectory, registry }) => {
      const text = JSON.stringify({ uid: UID, cwd: project })
      const padded = ' '.repeat(RPX_LIMITS.registryBytes - Buffer.byteLength(text)) + text
      const file = join(registry, 'bounded.json')
      await writeFile(file, padded)
      expect((await readRpxState(stateDirectory)).records).toHaveLength(1)
      await writeFile(file, ' ' + padded)
      expect((await readRpxState(stateDirectory)).issues).toEqual(['registry-entry-invalid'])
      await writeFile(file, Buffer.from([0xff, 0xfe]))
      expect((await readRpxState(stateDirectory)).issues).toEqual(['registry-entry-invalid'])
      await writeFile(file, text)
      const outside = join(stateDirectory, 'private.json')
      await writeFile(outside, JSON.stringify({ uid: 'b'.repeat(32), cwd: project, command: 'PRIVATE' }))
      await symlink(outside, join(registry, 'symlink.json'))
      const state = await readRpxState(stateDirectory)
      expect(state.records).toHaveLength(1)
      expect(state.issues).toEqual(['registry-entry-invalid'])
      expect(await readFile(outside, 'utf8')).toContain('PRIVATE')
    })
  })
})
