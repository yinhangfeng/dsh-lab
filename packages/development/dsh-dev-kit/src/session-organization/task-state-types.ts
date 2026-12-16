/**
 * Pure task-state vocabulary shared by the Host store and the browser controller.
 *
 * Five states, in lifecycle order:
 * - `running`          a turn is executing (the official loading spinner)
 * - `waiting`          the turn is blocked on an approval or a human answer
 * - `unviewed`         the turn finished and nobody has opened the Session yet (green)
 * - `unacknowledged`   the turn finished, the Session was opened, nobody pressed done (hollow green)
 * - `idle`             nothing outstanding: a fresh Session, a pre-feature Session, or an acknowledged one
 *
 * `idle` is the internal name for "其余/空闲"; the list draws nothing for it.
 */
export type SessionTaskState = 'running' | 'waiting' | 'unviewed' | 'unacknowledged' | 'idle'
export interface SessionTaskStateDTO {
  readonly sessionId: string
  readonly state: SessionTaskState
  readonly updatedAt: number
}
export interface SessionTaskStateListResponse {
  readonly states: readonly SessionTaskStateDTO[]
}
/**
 * Header that carries the browser's engagement claim on the ordinary poll. Shared by the
 * route that reads it and the client that sends it, so the wire name has one home.
 */
export const ENGAGED_HEADER = 'x-dev-kit-engaged'
