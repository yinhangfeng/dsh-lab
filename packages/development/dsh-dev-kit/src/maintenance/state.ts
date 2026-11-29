/**
 * Idle-restart decision machine.
 *
 * Pure state transitions over window membership, idleness, grace, the daily cap and the
 * cooldown. The caller owns the clock, persistence and execution, which keeps every rule
 * here table-testable and keeps a restart from depending on a wall-clock mock.
 */

import type { OccurrenceWindow } from './timing.js'
import type { IdleVerdict } from './idle.js'

export interface DecisionState {
  /** Epoch milliseconds of the last restart this process knows about. */
  lastRestartAt: number | null
  /** Epoch milliseconds when the current idle streak began. */
  idleSince: number | null
  /** Plan written before a restart that has not been reconciled yet. */
  pendingPlanId: string | null
  /** Occurrence already restarted; one occurrence restarts at most once. */
  lastOccurrenceId: string | null
}

export interface DecisionPolicy {
  graceMs: number
  cooldownMs: number
  oncePerDay: boolean
  /** Zone used for the calendar-day comparison. */
  timeZone: string
}

export interface DecisionInput {
  now: number
  window: OccurrenceWindow
  idle: IdleVerdict
  state: DecisionState
  policy: DecisionPolicy
  /** Local calendar day of `lastRestartAt`; the caller resolves it with the same zone. */
  lastRestartDayKey: string | null
  todayKey: string
  /** Identity of the occurrence window `window` was computed for, if any. */
  occurrenceId: string | null
}

export type Decision =
  | { action: 'restart'; reason: string }
  | { action: 'wait'; reason: string }
  | { action: 'skip'; reason: string }

/**
 * Advance one decision step.
 * @param input - current window, idle verdict, prior state and policy limits.
 * @returns the decision plus the state the caller must persist for the next step.
 */
export function decide(input: DecisionInput): { decision: Decision; state: DecisionState } {
  const { now, window, idle, policy, state } = input

  if (state.pendingPlanId !== null) return { decision: { action: 'wait', reason: 'plan-pending' }, state }

  if (!window.open)
    return { decision: { action: 'skip', reason: 'outside-window' }, state: { ...state, idleSince: null } }

  if (!idle.idle) {
    return {
      decision: { action: 'wait', reason: `busy:${idle.reasons.join(',')}` },
      state: { ...state, idleSince: null },
    }
  }

  const idleSince = state.idleSince ?? now
  const next: DecisionState = { ...state, idleSince }

  if (now - idleSince < policy.graceMs) return { decision: { action: 'wait', reason: 'grace' }, state: next }

  if (input.occurrenceId !== null && state.lastOccurrenceId === input.occurrenceId) {
    return { decision: { action: 'skip', reason: 'already-restarted-for-occurrence' }, state: next }
  }

  if (policy.oncePerDay && input.lastRestartDayKey !== null && input.lastRestartDayKey === input.todayKey) {
    return { decision: { action: 'skip', reason: 'already-restarted-today' }, state: next }
  }

  if (policy.cooldownMs > 0 && state.lastRestartAt !== null && now - state.lastRestartAt < policy.cooldownMs) {
    return { decision: { action: 'wait', reason: 'cooldown' }, state: next }
  }

  return { decision: { action: 'restart', reason: 'idle-window' }, state: next }
}
