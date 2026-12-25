/**
 * The handoff vocabulary is deliberately thin: what counts as "something to hand
 * off", what counts as too long, and the one promise that matters — the
 * generator receives the user's words and nothing else.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  HANDOFF_LIMITS,
  byteLength,
  clearHandoff,
  filterTargets,
  generatorMessage,
  groupTargets,
  handoffRequest,
  requestHandoff,
  requirementReady,
  subscribeHandoff,
  withinBytes,
} from '../../src/client/handoff/model.ts'

describe('handoff model', () => {
  it('passes the requirement through verbatim, trimming only the edges', () => {
    expect(generatorMessage('  /handoff 给 ops 会话，带上未决问题  ')).toBe('/handoff 给 ops 会话，带上未决问题')
    expect(generatorMessage('把部署那摊事交给运维会话')).toBe('把部署那摊事交给运维会话')
  })

  it('never wraps the requirement in a template of its own', () => {
    const message = generatorMessage('交接部署')
    expect(message).toBe('交接部署')
    expect(message).not.toContain('背景')
    expect(message).not.toContain('请输出')
  })

  it('treats whitespace as nothing to hand off', () => {
    expect(requirementReady('')).toBe(false)
    expect(requirementReady('   \n\t ')).toBe(false)
    expect(requirementReady('一句要求')).toBe(true)
  })

  it('measures UTF-8 bytes, not code units', () => {
    expect(byteLength('abc')).toBe(3)
    expect(byteLength('交接')).toBe(6)
    expect(byteLength('🚚')).toBe(4)
    expect(withinBytes('交接', 6)).toBe(true)
    expect(withinBytes('交接', 5)).toBe(false)
    expect(withinBytes('x'.repeat(HANDOFF_LIMITS.textBytes))).toBe(true)
    expect(withinBytes('x'.repeat(HANDOFF_LIMITS.textBytes + 1))).toBe(false)
  })

  it('retires exactly the request it handled', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeHandoff(listener)
    requestHandoff('session-a', 'first')
    const first = handoffRequest()
    expect(first).toMatchObject({ sessionId: 'session-a', requirement: 'first' })
    requestHandoff('session-b', 'second')
    const second = handoffRequest()
    // A stale dialog closing must not eat the newer click.
    clearHandoff(first!.serial)
    expect(handoffRequest()).toBe(second)
    clearHandoff(second!.serial)
    expect(handoffRequest()).toBeUndefined()
    expect(listener).toHaveBeenCalled()
    unsubscribe()
  })
})

describe('handoff targets', () => {
  const ROWS = [
    { id: 'a', title: '部署会话', workspace: 'dsh-lab', category: '后端' },
    { id: 'b', title: '前端会话', running: true },
    { id: 'c', title: '运维值班', workspace: 'dsh-lab' },
  ]

  it('keeps the roster untouched when the filter is empty', () => {
    expect(filterTargets(ROWS, '')).toBe(ROWS)
    expect(filterTargets(ROWS, '   ')).toBe(ROWS)
  })

  it('matches title, category and Workspace alike', () => {
    expect(filterTargets(ROWS, '部署').map((row) => row.id)).toEqual(['a'])
    expect(filterTargets(ROWS, '后端').map((row) => row.id)).toEqual(['a'])
    expect(filterTargets(ROWS, 'DSH-LAB').map((row) => row.id)).toEqual(['a', 'c'])
    expect(filterTargets(ROWS, '没有这个')).toEqual([])
  })

  it('groups by Workspace and keeps the unfiled rows in their own group', () => {
    const groups = groupTargets(ROWS)
    expect(groups.map(([key]) => key)).toEqual(['dsh-lab', ''])
    expect(groups[1]?.[1].map((row) => row.id)).toEqual(['b'])
  })
})
