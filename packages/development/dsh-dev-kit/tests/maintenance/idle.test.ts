import { describe, expect, it } from 'vitest'
import { evaluateDrain, evaluateIdle, type IdlePolicy, type IdleSignals } from '../../src/maintenance/idle.js'

const POLICY: IdlePolicy = { countJobs: true, countTerminals: true, skipIfScheduledWithinMs: 15 }

function signals(overrides: Partial<IdleSignals> = {}): IdleSignals {
  return { runningAgents: 0, runningJobs: 0, liveTerminals: 0, nextScheduledInMs: null, ...overrides }
}

describe('evaluateIdle', () => {
  it('is idle when every signal is quiet', () => {
    expect(evaluateIdle(signals(), POLICY)).toEqual({ idle: true, reasons: [] })
  })

  it('reports each busy signal', () => {
    expect(evaluateIdle(signals({ runningAgents: 1 }), POLICY)).toEqual({ idle: false, reasons: ['agent-running'] })
    expect(evaluateIdle(signals({ runningJobs: 2 }), POLICY)).toEqual({ idle: false, reasons: ['jobs-running'] })
    expect(evaluateIdle(signals({ liveTerminals: 1 }), POLICY)).toEqual({ idle: false, reasons: ['terminals-live'] })
    expect(evaluateIdle(signals({ nextScheduledInMs: 60_000 }), POLICY)).toEqual({
      idle: false,
      reasons: ['schedule-imminent'],
    })
  })

  it('collects every reason at once', () => {
    expect(
      evaluateIdle(signals({ runningAgents: 1, runningJobs: 1, liveTerminals: 1, nextScheduledInMs: 1 }), POLICY)
        .reasons,
    ).toEqual(['agent-running', 'jobs-running', 'terminals-live', 'schedule-imminent'])
  })

  it('ignores disabled optional signals', () => {
    const policy: IdlePolicy = { countJobs: false, countTerminals: false, skipIfScheduledWithinMs: 0 }
    expect(evaluateIdle(signals({ runningJobs: 3, liveTerminals: 3, nextScheduledInMs: 1 }), policy)).toEqual({
      idle: true,
      reasons: [],
    })
  })

  it('treats a delivery beyond the lead time as quiet', () => {
    expect(evaluateIdle(signals({ nextScheduledInMs: 16 * 60_000 }), POLICY).idle).toBe(true)
    expect(evaluateIdle(signals({ nextScheduledInMs: 15 * 60_000 }), POLICY).idle).toBe(false)
  })
})

describe('evaluateDrain', () => {
  it('is drained when no turn and no job is in flight', () => {
    expect(evaluateDrain(signals())).toEqual({ drained: true, reasons: [] })
  })

  it('reports the work a deferred restart must outlive', () => {
    expect(evaluateDrain(signals({ runningAgents: 1 }))).toEqual({ drained: false, reasons: ['agent-running'] })
    expect(evaluateDrain(signals({ runningAgents: 1, runningJobs: 2 }))).toEqual({
      drained: false,
      reasons: ['agent-running', 'jobs-running'],
    })
  })

  // An open terminal never ends on its own, so waiting on one would silently cancel the restart.
  it('ignores terminals and an imminent delivery, which are not work in flight', () => {
    expect(evaluateDrain(signals({ liveTerminals: 4, nextScheduledInMs: 1_000 }))).toEqual({
      drained: true,
      reasons: [],
    })
  })
})
