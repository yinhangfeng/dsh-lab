import { describe, expect, it } from 'vitest'
import {
  COMMAND_LIMITS,
  DEFAULT_FAILURE_HINT,
  DEFAULT_SUCCESS_HINT,
  normalizeCommand,
  resultNotice,
  validCommand,
  type QuickCommand,
  type RunResult,
} from '../../src/quick-commands/types.js'

const base = (patch: Partial<QuickCommand> = {}): QuickCommand => ({
  id: 'qcABCDEFGH1234',
  kind: 'shell',
  title: 'Rebase and push',
  body: 'git fetch && git rebase origin/main && git push',
  tags: ['git'],
  uses: 0,
  createdAt: 1_000,
  updatedAt: 1_000,
  ...patch,
})

describe('quick command model', () => {
  it('accepts a well-formed command and rejects every bounded field', () => {
    expect(validCommand(base())).toBe(true)
    expect(validCommand(base({ id: 'short' }))).toBe(false)
    expect(validCommand(base({ id: 'bad id with spaces' }))).toBe(false)
    expect(validCommand(base({ kind: 'other' as never }))).toBe(false)
    expect(validCommand(base({ title: '' }))).toBe(false)
    expect(validCommand(base({ title: 'x'.repeat(COMMAND_LIMITS.title + 1) }))).toBe(false)
    expect(validCommand(base({ body: '' }))).toBe(false)
    expect(validCommand(base({ body: 'x'.repeat(COMMAND_LIMITS.body + 1) }))).toBe(false)
    expect(validCommand(base({ body: 'has\0nul' }))).toBe(false)
    expect(validCommand(base({ tags: Array.from({ length: COMMAND_LIMITS.tags + 1 }, () => 't') }))).toBe(false)
    expect(validCommand(base({ tags: ['x'.repeat(COMMAND_LIMITS.tag + 1)] }))).toBe(false)
    expect(validCommand(base({ uses: -1 }))).toBe(false)
    expect(validCommand(base({ uses: 1.5 }))).toBe(false)
    expect(validCommand(base({ updatedAt: 999 }))).toBe(false)
    expect(validCommand(null)).toBe(false)
    expect(validCommand([])).toBe(false)
  })

  it('bounds the per-outcome hints and keeps them off prompt commands', () => {
    expect(validCommand(base({ successHint: 'ok' }))).toBe(true)
    expect(validCommand(base({ failureHint: 'x'.repeat(COMMAND_LIMITS.hint) }))).toBe(true)
    expect(validCommand(base({ successHint: 'x'.repeat(COMMAND_LIMITS.hint + 1) }))).toBe(false)
    expect(validCommand(base({ failureHint: 42 as never }))).toBe(false)
    expect(validCommand(base({ successHint: 'has\0nul' }))).toBe(false)
    expect(validCommand(base({ kind: 'prompt', successHint: 'nope' }))).toBe(false)
    expect(validCommand(base({ kind: 'prompt', failureHint: 'nope' }))).toBe(false)
    expect(validCommand(base({ kind: 'prompt' }))).toBe(true)
  })

  it('trims hints and drops the ones left blank', () => {
    expect(normalizeCommand(base({ successHint: '  keep  ', failureHint: '   ' }))).toMatchObject({
      successHint: 'keep',
    })
    expect(normalizeCommand(base({ successHint: '  keep  ', failureHint: '   ' })).failureHint).toBeUndefined()
    expect(normalizeCommand(base({ kind: 'prompt', successHint: 'dropped' })).successHint).toBeUndefined()
  })

  it('normalizes titles and tags without touching the body', () => {
    const command = normalizeCommand(base({ title: '  spaced  ', tags: [' a ', 'a', '', 'b'], body: ' keep  this ' }))
    expect(command.title).toBe('spaced')
    expect(command.tags).toEqual(['a', 'b'])
    expect(command.body).toBe(' keep  this ')
  })

  it('reports success without asking the Agent to act, and failures with the facts', () => {
    const run = (status: 'success' | 'failure', exitCode: number, stderr = ''): RunResult => ({
      status,
      commandId: 'qcABCDEFGH1234',
      directory: '/r',
      toplevel: '/r',
      exitCode,
      signal: null,
      stdout: '',
      stderr,
      truncated: false,
      durationMs: 5,
    })

    const ok = resultNotice(run('success', 0), { body: 'git rebase origin/main' })
    expect(ok).toContain('exit 0')
    expect(ok).toContain('$ git rebase origin/main')
    expect(ok).toContain(DEFAULT_SUCCESS_HINT)
    expect(ok).not.toContain(DEFAULT_FAILURE_HINT)

    const failed = resultNotice(run('failure', 128, 'fatal: not a git repository'), { body: 'git push' })
    expect(failed).toContain('exit 128')
    expect(failed).toContain('fatal: not a git repository')
    expect(failed).toContain(DEFAULT_FAILURE_HINT)

    // No rebase special case: a conflicted rebase is an ordinary failure with Git's own stderr.
    const conflict = resultNotice(run('failure', 1, 'CONFLICT (content): Merge conflict in a.ts'), {
      body: 'git rebase origin/main',
    })
    expect(conflict).toContain('本地命令失败（exit 1）')
    expect(conflict).toContain('CONFLICT (content)')
    expect(conflict).not.toContain('rebase 冲突中间态')
  })

  it('uses the command own hints instead of the defaults', () => {
    const success: RunResult = {
      status: 'success',
      commandId: 'qcABCDEFGH1234',
      directory: '/r',
      toplevel: '/r',
      exitCode: 0,
      signal: null,
      stdout: '',
      stderr: '',
      truncated: false,
      durationMs: 1,
    }
    const failure: RunResult = { ...success, status: 'failure', exitCode: 2 }
    const command = {
      body: 'git rebase origin/main',
      successHint: '  已 rebase，别重复做。 ',
      failureHint: '先看冲突再问我。',
    }
    const ok = resultNotice(success, command)
    expect(ok).toContain('已 rebase，别重复做。')
    expect(ok).not.toContain(DEFAULT_SUCCESS_HINT)
    const bad = resultNotice(failure, command)
    expect(bad).toContain('先看冲突再问我。')
    expect(bad).not.toContain(DEFAULT_FAILURE_HINT)
    // A blank hint falls back to the default rather than emitting an empty line.
    expect(resultNotice(success, { body: 'x', successHint: '   ' })).toContain(DEFAULT_SUCCESS_HINT)
  })
})
