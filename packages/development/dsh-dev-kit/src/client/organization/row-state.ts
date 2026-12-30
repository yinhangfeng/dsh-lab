import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionAssignment } from '../../session-organization/types.ts'
import type { SessionTaskState } from '../../session-organization/task-state-types.ts'

export type PendingKind = 'approval' | 'plan-review' | 'question'
export interface OrganizationRow {
  summary: SessionSummary
  assignment?: SessionAssignment | undefined
  status: 'pending' | 'running' | 'unread' | 'idle'
  pendingKind?: PendingKind | undefined
  /** The live finished turn failed; only then does the unviewed dot turn into an error. */
  failed?: boolean | undefined
  archived: boolean
  pinned: boolean
  runningSubagents: number
}

/** Opening a completion changes its marker, not its attention tier. */
export const STATE_PRIORITY: Readonly<Record<SessionTaskState, number>> = Object.freeze({
  waiting: 0,
  unviewed: 1,
  unacknowledged: 1,
  running: 2,
  idle: 3,
})

/** One effective state for both lists; stale durable working states are not live evidence. */
export function taskStateOf(row: OrganizationRow, taskStates: ReadonlyMap<string, SessionTaskState>): SessionTaskState {
  if (row.status === 'pending') return 'waiting'
  if (row.status === 'running' || row.runningSubagents > 0) return 'running'
  if (row.status === 'unread') return 'unviewed'
  const host = taskStates.get(row.summary.id)
  return host === 'unviewed' || host === 'unacknowledged' ? host : 'idle'
}

/**
 * Needs-attention first: the state tier leads, so everything waiting for the user stays
 * contiguous. A pin only leads inside its own tier; it never pushes an idle Session above
 * one that needs a decision. Newest update leads within a tier and identity breaks ties.
 */
export function attentionOrder(
  a: OrganizationRow,
  b: OrganizationRow,
  states: ReadonlyMap<string, SessionTaskState>,
): number {
  return (
    STATE_PRIORITY[taskStateOf(a, states)] - STATE_PRIORITY[taskStateOf(b, states)] ||
    Number(b.pinned) - Number(a.pinned) ||
    b.summary.updatedAt - a.summary.updatedAt ||
    a.summary.id.localeCompare(b.summary.id)
  )
}
