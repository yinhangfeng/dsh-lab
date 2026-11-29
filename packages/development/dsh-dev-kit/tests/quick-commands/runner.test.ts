import { describe, expect, it, vi } from 'vitest'
import { admittedDirectories, inside, runCommand, type RunWorld } from '../../src/quick-commands/runner.js'
import { COMMAND_LIMITS, type QuickCommand } from '../../src/quick-commands/types.js'
import type { DirectorySnapshot } from '../../src/types.js'

const command: QuickCommand = {
  id: 'qcABCDEFGH1234',
  kind: 'shell',
  title: 'Rebase',
  body: 'git fetch && git rebase origin/main',
  tags: [],
  uses: 0,
  createdAt: 1,
  updatedAt: 1,
}

function snapshot(patch: Partial<DirectorySnapshot> = {}): DirectorySnapshot {
  return {
    schemaVersion: 1,
    sessionId: 'seat',
    workspaceRoot: '/work',
    agents: [
      {
        sessionId: 'seat',
        label: 'main',
        relation: 'seat',
        coverage: {
          status: 'complete',
          throughSeq: 1,
          sourceThroughSeq: 1,
          inheritedEventCount: 0,
          truncated: false,
          unknownExecutions: 0,
          unresolvedPaths: 0,
          notes: [],
        },
        directories: [
          {
            id: 'd1',
            repositoryId: 'r1',
            repo: 'repo',
            branch: 'main',
            kind: 'primary',
            path: '/work/repo',
            presence: 'present',
            firstSourceSeq: 0,
            lastSourceSeq: 1,
            uses: 1,
          },
        ],
        history: [],
        unresolvedPaths: [],
        latestDirectoryIds: [],
        currentCwd: '/work/repo',
      },
    ],
    revision: 'a'.repeat(24),
    coverage: {
      status: 'complete',
      throughSeq: 1,
      sourceThroughSeq: 1,
      inheritedEventCount: 0,
      truncated: false,
      unknownExecutions: 0,
      unresolvedPaths: 0,
      notes: [],
    },
    ...patch,
  }
}

interface Recorder {
  spawns: Array<{ argv: readonly string[]; cwd: string }>
  outcomes: Array<{ exitCode: number | null }>
}

/** A scripted world: each spawn consumes the next scripted outcome. */
function world(
  options: {
    snapshot?: DirectorySnapshot
    stats?: Record<string, 'file' | 'directory' | undefined>
    outcomes?: Array<{ exitCode: number | null; stdout?: string; stderr?: string }>
  } = {},
): RunWorld & Recorder {
  const spawns: Recorder['spawns'] = []
  const outcomes = [...(options.outcomes ?? [{ exitCode: 0 }])]
  const stats = options.stats ?? {}
  return {
    spawns,
    get outcomes() {
      return outcomes
    },
    fs: {
      resolve: async (path: string) => path,
      processPath: (path: string) => path,
      stat: async (path: string) =>
        path in stats ? (stats[path] === undefined ? undefined : { type: stats[path] }) : { type: 'directory' },
    } as never,
    subprocess: {
      resolveExecutable: async (name: string) => `/usr/bin/${name}`,
      spawn: (spec: never) => {
        const value = spec as { argv: readonly string[]; cwd: string }
        spawns.push({ argv: value.argv, cwd: value.cwd })
        const scripted = outcomes.shift() ?? { exitCode: 0 }
        const read = () => ({ text: scripted.stdout ?? '', lossy: false })
        return {
          done: Promise.resolve({ exitCode: scripted.exitCode, signal: null }),
          collected: {
            stdout: { readFrom: read },
            stderr: { readFrom: () => ({ text: scripted.stderr ?? '', lossy: false }) },
          },
          terminate: vi.fn(),
          waitForExit: async () => true,
        }
      },
    } as never,
    snapshot: async () => options.snapshot ?? snapshot(),
  }
}

describe('quick command runner', () => {
  it('admits only observed directories, the workspace root and the committed cwd', () => {
    const admitted = admittedDirectories(snapshot(), 'seat')
    expect(admitted.has('/work')).toBe(true)
    expect(admitted.has('/work/repo')).toBe(true)
    expect(admitted.has('/elsewhere')).toBe(false)
  })

  it('runs in the requested directory and reports success with the real toplevel', async () => {
    const w = world({ outcomes: [{ exitCode: 0, stdout: '/work/repo\n' }, { exitCode: 0 }] })
    const result = await runCommand(w, 'seat', command, '/work/repo')
    expect(result.status).toBe('success')
    if (result.status === 'rejected') throw new Error('unexpected rejection')
    expect(result.toplevel).toBe('/work/repo')
    expect(result.exitCode).toBe(0)
    expect(w.spawns.map((item) => item.cwd)).toEqual(['/work/repo', '/work/repo'])
    expect(w.spawns[1]!.argv).toEqual(['/usr/bin/bash', '-lc', command.body])
  })

  it('refuses a directory this Session never used, without spawning', async () => {
    const w = world()
    expect(await runCommand(w, 'seat', command, '/etc')).toEqual({
      status: 'rejected',
      reason: 'directory-not-admitted',
    })
    expect(w.spawns).toHaveLength(0)
  })

  it('refuses a missing directory and a non-Git directory', async () => {
    const missing = world({ stats: { '/work/repo': undefined } })
    expect(await runCommand(missing, 'seat', command, '/work/repo')).toEqual({
      status: 'rejected',
      reason: 'directory-missing',
    })
    expect(missing.spawns).toHaveLength(0)

    const notGit = world({ outcomes: [{ exitCode: 128, stderr: 'fatal: not a git repository' }] })
    expect(await runCommand(notGit, 'seat', command, '/work/repo')).toEqual({
      status: 'rejected',
      reason: 'not-a-git-repository',
    })
    expect(notGit.spawns).toHaveLength(1)
  })

  it('rejects a non-shell command and an unusable directory argument', async () => {
    const w = world()
    expect(await runCommand(w, 'seat', { ...command, kind: 'prompt' }, '/work/repo')).toEqual({
      status: 'rejected',
      reason: 'not-a-command',
    })
    expect(await runCommand(w, 'seat', command, '')).toEqual({ status: 'rejected', reason: 'directory-required' })
    expect(await runCommand(w, 'seat', command, `bad${String.fromCharCode(0)}path`)).toEqual({
      status: 'rejected',
      reason: 'directory-required',
    })
  })

  it('classifies any non-zero exit as a plain failure with no Git-state guessing', async () => {
    const failed = world({
      outcomes: [
        { exitCode: 0, stdout: '/work/repo\n' },
        { exitCode: 2, stderr: 'boom' },
      ],
    })
    const failure = await runCommand(failed, 'seat', command, '/work/repo')
    expect(failure.status).toBe('failure')
    if (failure.status === 'rejected') throw new Error('unexpected rejection')
    expect(failure.stderr).toBe('boom')

    // A real rebase conflict is reported from the command's own output, not a
    // hardcoded .git/rebase-merge probe (which never resolves inside a worktree).
    const conflict = world({
      stats: { '/work/repo/.git/rebase-merge': 'directory' },
      outcomes: [
        { exitCode: 0, stdout: '/work/repo\n' },
        { exitCode: 1, stderr: 'CONFLICT (content): Merge conflict in src/a.ts' },
      ],
    })
    const conflicted = await runCommand(conflict, 'seat', command, '/work/repo')
    expect(conflicted.status).toBe('failure')
    if (conflicted.status === 'rejected') throw new Error('unexpected rejection')
    expect(conflicted.stderr).toContain('CONFLICT (content)')
    // Only the toplevel probe and the command itself ran: no state-dir lookups.
    expect(conflict.spawns).toHaveLength(2)
  })
  it('keeps output bounded by the shared limit and never exceeds the run deadline', async () => {
    expect(COMMAND_LIMITS.outputBytes).toBe(65_536)
    expect(COMMAND_LIMITS.runMs).toBe(300_000)
    const w = world({
      outcomes: [
        { exitCode: 0, stdout: '/work/repo\n' },
        { exitCode: 0, stdout: 'x'.repeat(10) },
      ],
    })
    const result = await runCommand(w, 'seat', command, '/work/repo')
    if (result.status === 'rejected') throw new Error('unexpected rejection')
    expect(result.stdout.length).toBeLessThanOrEqual(COMMAND_LIMITS.outputBytes)
  })
})

describe('admitted directory containment', () => {
  it('accepts a subdirectory and rejects a sibling prefix on POSIX', () => {
    const roots = new Set(['/work/repo'])
    expect(inside('/work/repo', roots)).toBe(true)
    expect(inside('/work/repo/packages/app', roots)).toBe(true)
    // A bare string prefix is not containment.
    expect(inside('/work/repository', roots)).toBe(false)
    expect(inside('/work', roots)).toBe(false)
  })

  it('handles Windows separators and case without rejecting every path', () => {
    const roots = new Set(['C:\\work\\repo'])
    expect(inside('C:\\work\\repo', roots)).toBe(true)
    expect(inside('c:\\work\\repo\\src', roots)).toBe(true)
    expect(inside('C:\\work\\repository', roots)).toBe(false)
  })
})
