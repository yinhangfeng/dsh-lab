/**
 * The fork title convention, tested on its own so the coordinator test can stay about
 * wiring. The Host writes `Parent (1)` for an unnumbered source and keeps the bracket
 * style of a title that already carries a number, so both spellings must strip.
 */
import { describe, expect, it } from 'vitest'
import { forkBaseTitle, forkParentOf } from '../../src/session-organization/fork-inheritance.ts'

describe('fork title lookup', () => {
  it('strips either bracket style and any number, and leaves other titles alone', () => {
    expect(forkBaseTitle('Parent task (1)')).toBe('Parent task')
    expect(forkBaseTitle('Parent task（2）')).toBe('Parent task')
    expect(forkBaseTitle('Parent task (17)')).toBe('Parent task')
    expect(forkBaseTitle('Parent (1) task')).toBeUndefined()
    expect(forkBaseTitle('Parent task')).toBeUndefined()
    expect(forkBaseTitle('(1)')).toBeUndefined()
    expect(forkBaseTitle('（1）')).toBeUndefined()
  })

  it('picks the one Session whose title is the base, never the child itself', () => {
    const candidates = [
      { id: 'parent', title: 'Parent task', isSeeded: false },
      { id: 'child', title: 'Parent task (1)', isSeeded: true },
    ]
    expect(forkParentOf(candidates, 'child', 'Parent task')).toBe('parent')
    expect(forkParentOf(candidates, 'parent', 'Parent task')).toBeUndefined()
  })

  it('prefers an original over another fork and inherits nothing when the answer is ambiguous', () => {
    const withFork = [
      { id: 'original', title: 'Parent task', isSeeded: false },
      { id: 'older-fork', title: 'Parent task', isSeeded: true },
    ]
    expect(forkParentOf(withFork, 'child', 'Parent task')).toBe('original')
    const twoForks = [
      { id: 'first', title: 'Parent task', isSeeded: true },
      { id: 'second', title: 'Parent task', isSeeded: true },
    ]
    expect(forkParentOf(twoForks, 'child', 'Parent task')).toBeUndefined()
    const twoOriginals = [
      { id: 'left', title: 'Parent task', isSeeded: false },
      { id: 'right', title: 'Parent task', isSeeded: false },
    ]
    expect(forkParentOf(twoOriginals, 'child', 'Parent task')).toBeUndefined()
  })

  it('compares the base against a trimmed title so a space before the number does not break it', () => {
    const candidates = [{ id: 'parent', title: 'Parent task', isSeeded: false }]
    expect(forkParentOf(candidates, 'child', forkBaseTitle('Parent task (3)')!)).toBe('parent')
  })
})
