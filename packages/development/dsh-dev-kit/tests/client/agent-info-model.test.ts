import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentPress, formatWrittenTime, type AgentInfoTarget } from '../../src/client/agent-info.ts'
import { validSnapshot } from '../../src/client/directory-validation.ts'
import { snapshot } from './snapshot-fixture.ts'

const target: AgentInfoTarget = { seat: 'seat', agentId: 'child', rowKey: 'checkout', path: '/workspace/a' }
const pointer = { pointerType: 'touch', pointerId: 1, clientX: 100, clientY: 100, isPrimary: true }
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('absolute write time and cancellable touch hold', () => {
  it('formats absolute local-clock seconds and timezone, never absent or invalid values', () => {
    vi.stubEnv('TZ', 'UTC')
    expect(formatWrittenTime(Date.UTC(2026, 10, 21, 14, 36, 55))).toBe('2026-11-21 14:36:55 (UTC)')
    for (const value of [undefined, -1, NaN, Infinity]) expect(formatWrittenTime(value)).toBeUndefined()
  })
  it('accepts old wire records but rejects timestamps without positive write/root evidence', () => {
    const data = snapshot()
    expect(validSnapshot(data, 'seat')).toBe(true)
    data.agents[0]!.directories[0]!.lastWrittenAt = 10
    expect(validSnapshot(data, 'seat')).toBe(false)
    data.agents[0]!.directories[0]!.written = true
    expect(validSnapshot(data, 'seat')).toBe(true)
    for (const lastWrittenAt of [-1, NaN, Infinity, 9e15, '100']) {
      Object.assign(data.agents[0]!.directories[0]!, { lastWrittenAt })
      expect(validSnapshot(data, 'seat')).toBe(false)
    }
    data.agents[0]!.directories[0]!.lastWrittenAt = 0
    data.agents[0]!.writtenWorkspaceAt = 100
    expect(validSnapshot(data, 'seat')).toBe(false)
    data.agents[0]!.writtenWorkspace = '/workspace'
    expect(validSnapshot(data, 'seat')).toBe(true)
  })
  it('does not treat a short tap as a hold or suppress its navigation', () => {
    vi.useFakeTimers()
    const show = vi.fn(),
      press = createAgentPress(show)
    press.down(target, pointer)
    vi.advanceTimersByTime(499)
    press.up(pointer)
    vi.advanceTimersByTime(1000)
    expect(show).not.toHaveBeenCalled()
    expect(press.suppressClick(target)).toBe(false)
    press.dispose()
  })
  it('opens at 500ms and suppresses only the synthesized click for that exact Agent/seat/row', () => {
    vi.useFakeTimers()
    const show = vi.fn(),
      press = createAgentPress(show)
    press.down(target, pointer)
    vi.advanceTimersByTime(500)
    press.up(pointer)
    expect(show).toHaveBeenCalledExactlyOnceWith(target)
    expect(press.suppressClick(target)).toBe(true)
    expect(press.suppressClick({ ...target, seat: 'other' })).toBe(false)
    expect(press.suppressClick({ ...target, rowKey: 'other' })).toBe(false)
    press.cancel()
    vi.advanceTimersByTime(5000)
    press.up(pointer)
    expect(press.suppressClick(target)).toBe(true)
    expect(press.consumeTouchEnd()).toBe(true)
    expect(press.consumeTouchEnd()).toBe(false)
    // The next real gesture is a new intentional click, not the old release click.
    press.down(target, pointer)
    press.up(pointer)
    expect(press.suppressClick(target)).toBe(false)
    press.dispose()
  })
  it.each(['move', 'cancel', 'dispose'])('does not open after %s', (mode) => {
    vi.useFakeTimers()
    const show = vi.fn(),
      press = createAgentPress(show)
    press.down(target, pointer)
    vi.advanceTimersByTime(200)
    if (mode === 'move') press.move({ ...pointer, clientY: 120 })
    else if (mode === 'cancel') press.cancel()
    else press.dispose()
    vi.advanceTimersByTime(1000)
    expect(show).not.toHaveBeenCalled()
    press.dispose()
  })
  it('ignores mouse/non-primary pointers and unrelated pointer releases', () => {
    vi.useFakeTimers()
    const show = vi.fn(),
      press = createAgentPress(show)
    press.down(target, { ...pointer, pointerType: 'mouse' })
    vi.advanceTimersByTime(600)
    press.down(target, { ...pointer, isPrimary: false })
    vi.advanceTimersByTime(600)
    expect(show).not.toHaveBeenCalled()
    press.down(target, pointer)
    press.up({ pointerId: 2 })
    vi.advanceTimersByTime(500)
    expect(show).toHaveBeenCalledOnce()
    press.dispose()
  })
})
