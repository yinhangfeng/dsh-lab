import { describe, expect, it } from 'vitest'
import { decide, type DecisionInput, type DecisionState } from '../../src/maintenance/state.js'
import type { OccurrenceWindow } from '../../src/maintenance/timing.js'

const INSIDE: OccurrenceWindow = { open: true, occurrenceId: 'occ-1', closesInMs: 150 * 60_000, minuteOfDay: 150 }
const OUTSIDE: OccurrenceWindow = { open: false, occurrenceId: null, closesInMs: null, minuteOfDay: 600 }
const IDLE = { idle: true, reasons: [] as never[] }
const BUSY = { idle: false, reasons: ['agent-running'] as never[] }

function state(overrides: Partial<DecisionState> = {}): DecisionState {
  return { lastRestartAt: null, idleSince: null, pendingPlanId: null, lastOccurrenceId: null, ...overrides }
}

function input(overrides: Partial<DecisionInput> = {}): DecisionInput {
  return {
    now: 1_000_000,
    window: INSIDE,
    idle: IDLE,
    state: state(),
    policy: { graceMs: 0, cooldownMs: 0, oncePerDay: true, timeZone: 'Asia/Shanghai' },
    lastRestartDayKey: null,
    todayKey: '2026-11-21',
    occurrenceId: INSIDE.occurrenceId,
    ...overrides,
  }
}

describe('decide', () => {
  it('waits while a written plan is unreconciled', () => {
    expect(decide(input({ state: state({ pendingPlanId: 'p1' }) })).decision).toEqual({
      action: 'wait',
      reason: 'plan-pending',
    })
  })

  it('skips outside the window and clears the idle streak', () => {
    const result = decide(input({ window: OUTSIDE, state: state({ idleSince: 5 }) }))
    expect(result.decision).toEqual({ action: 'skip', reason: 'outside-window' })
    expect(result.state.idleSince).toBeNull()
  })

  it('waits while busy and clears the idle streak', () => {
    const result = decide(input({ idle: BUSY, state: state({ idleSince: 5 }) }))
    expect(result.decision).toEqual({ action: 'wait', reason: 'busy:agent-running' })
    expect(result.state.idleSince).toBeNull()
  })

  it('starts the idle streak on the first idle tick', () => {
    const result = decide(
      input({ policy: { graceMs: 60_000, cooldownMs: 0, oncePerDay: true, timeZone: 'Asia/Shanghai' } }),
    )
    expect(result.decision).toEqual({ action: 'wait', reason: 'grace' })
    expect(result.state.idleSince).toBe(1_000_000)
  })

  it('waits until the grace period elapses', () => {
    const result = decide(
      input({
        state: state({ idleSince: 1_000_000 - 30_000 }),
        policy: { graceMs: 60_000, cooldownMs: 0, oncePerDay: true, timeZone: 'Asia/Shanghai' },
      }),
    )
    expect(result.decision).toEqual({ action: 'wait', reason: 'grace' })
  })

  it('restarts once the grace period elapsed with zero grace', () => {
    expect(decide(input()).decision).toEqual({ action: 'restart', reason: 'idle-window' })
    expect(decide(input({ state: state({ idleSince: 999_000 }) })).decision).toEqual({
      action: 'restart',
      reason: 'idle-window',
    })
  })

  it('restarts at most once per occurrence', () => {
    const result = decide(input({ state: state({ lastOccurrenceId: 'occ-1' }) }))
    expect(result.decision).toEqual({ action: 'skip', reason: 'already-restarted-for-occurrence' })
    expect(decide(input({ occurrenceId: 'occ-2', state: state({ lastOccurrenceId: 'occ-1' }) })).decision.action).toBe(
      'restart',
    )
    expect(decide(input({ occurrenceId: null, state: state({ lastOccurrenceId: 'occ-1' }) })).decision.action).toBe(
      'restart',
    )
  })

  it('skips a second restart on the same local day', () => {
    const result = decide(input({ state: state({ lastRestartAt: 900_000 }), lastRestartDayKey: '2026-11-21' }))
    expect(result.decision).toEqual({ action: 'skip', reason: 'already-restarted-today' })
  })

  it('allows a restart on the next local day', () => {
    expect(
      decide(input({ state: state({ lastRestartAt: 900_000 }), lastRestartDayKey: '2026-11-20' })).decision.action,
    ).toBe('restart')
  })

  it('honours the cooldown', () => {
    const policy = { graceMs: 0, cooldownMs: 60_000, oncePerDay: false, timeZone: 'Asia/Shanghai' }
    expect(decide(input({ policy, state: state({ lastRestartAt: 1_000_000 - 30_000 }) })).decision).toEqual({
      action: 'wait',
      reason: 'cooldown',
    })
    expect(decide(input({ policy, state: state({ lastRestartAt: 1_000_000 - 90_000 }) })).decision.action).toBe(
      'restart',
    )
  })

  it('ignores the daily cap when it is disabled', () => {
    const result = decide(
      input({
        policy: { graceMs: 0, cooldownMs: 0, oncePerDay: false, timeZone: 'Asia/Shanghai' },
        lastRestartDayKey: '2026-11-21',
      }),
    )
    expect(result.decision.action).toBe('restart')
  })
})
