/**
 * Idle judgement.
 *
 * Every signal is read from live Host services rather than sampled from the operating
 * system, so a "busy" verdict means work is genuinely in flight instead of "CPU moved".
 * Unknown optional services contribute nothing; an absent signal never fabricates idleness
 * beyond the signals that exist.
 */

export interface IdleSignals {
  /** Agents whose lifecycle status is `running`. */
  runningAgents: number
  /** Background jobs in `running` or `stopping`. */
  runningJobs: number
  /** Live terminal sessions owned by any Agent. */
  liveTerminals: number
  /** Milliseconds until the next Schedule delivery, or null when none is known. */
  nextScheduledInMs: number | null
}

export interface IdlePolicy {
  countJobs: boolean
  countTerminals: boolean
  skipIfScheduledWithinMs: number
}

export type IdleReason = 'agent-running' | 'jobs-running' | 'terminals-live' | 'schedule-imminent'

export interface IdleVerdict {
  idle: boolean
  reasons: IdleReason[]
}

/**
 * Judge whether the Host is idle enough to restart.
 * @param signals - live counts gathered from Host services.
 * @param policy - which optional signals participate.
 * @returns the verdict plus every reason that made it busy.
 */
export function evaluateIdle(signals: IdleSignals, policy: IdlePolicy): IdleVerdict {
  const reasons: IdleReason[] = []
  if (signals.runningAgents > 0) reasons.push('agent-running')
  if (policy.countJobs && signals.runningJobs > 0) reasons.push('jobs-running')
  if (policy.countTerminals && signals.liveTerminals > 0) reasons.push('terminals-live')
  if (
    signals.nextScheduledInMs !== null &&
    policy.skipIfScheduledWithinMs > 0 &&
    signals.nextScheduledInMs <= policy.skipIfScheduledWithinMs * 60_000
  )
    reasons.push('schedule-imminent')
  return { idle: reasons.length === 0, reasons }
}
