/** Owned task-set data; workspace and Session identities remain native opaque ids. */
export const ORGANIZATION_ROUTE = '/dev-kit/api/session-organization'

/** Pure policy DTO shared by Host execution and browser configuration; no Host imports. */
export interface OrganizationExecutionConfig {
  readonly maxInputBytes: number
  readonly maxOutputBytes: number
  readonly maxOutputTokens: number
  readonly timeoutMs: number
  readonly provider?: string
  readonly model?: string
}
export const ORGANIZATION_LIMITS = Object.freeze({
  taskSets: 200,
  assignments: 10_000,
  id: 256,
  name: 80,
  description: 1200,
  prompt: 4000,
  reason: 240,
  bodyBytes: 16 * 1024,
  snapshotBytes: 8 * 1024 * 1024,
})

export interface TaskSet {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly createdAt: number
  readonly updatedAt: number
  /** Entry prompt a Session started from this category adopts as its draft. */
  readonly prompt?: string
  /** Agent preset a Session started from this category runs; the Host default when absent. */
  readonly agentPreset?: string
}
export interface TaskSetDraft {
  readonly name: string
  readonly description: string
  readonly prompt?: string
  readonly agentPreset?: string
}
/** Workspace-wide fallback for the same two fields; a category overrides it per field. */
export interface WorkspaceDefaults {
  readonly prompt?: string
  readonly agentPreset?: string
}
export interface SessionAssignment {
  readonly workspaceId: string
  readonly sessionId: string
  /** null is explicitly uncategorized, and may still be manually locked. */
  readonly taskSetId: string | null
  readonly source: 'manual' | 'automatic'
  readonly locked: boolean
  readonly reason: string
  readonly revision: number
  readonly updatedAt: number
  readonly inputSeq?: number
}
export interface OrganizationSnapshot {
  readonly schemaVersion: 1
  readonly workspaceId: string
  /** Missing in legacy schema-1 snapshots means enabled; new Host snapshots always include a boolean. */
  readonly classificationEnabled?: boolean
  /** Server-minted durable record token; never resets to a small counter on restart. */
  readonly revision: string
  readonly rosterRevision: number
  readonly taskSets: readonly TaskSet[]
  readonly assignments: readonly SessionAssignment[]
  /** Native Session order is not mutated; this owned order projects within task sets. */
  readonly sessionOrder: readonly string[]
  /** Absent when neither field is configured; a category still overrides either one. */
  readonly defaults?: WorkspaceDefaults
}

export type OrganizationMutation = { readonly requestId: string } & (
  | {
      /**
       * File the next Session created in this Workspace into one category.
       *
       * A category's "+" cannot create a Session itself, and creating one and then
       * moving it leaves a window where the classifier may file it elsewhere. The
       * Host therefore holds the intent and applies it when the Session appears.
       */
      readonly action: 'reserve-category'
      readonly workspaceId: string
      readonly taskSetId: string
    }
  | {
      readonly action: 'set-workspace-classification'
      readonly workspaceId: string
      readonly enabled: boolean
      readonly expectedRevision: string
    }
  | {
      readonly action: 'create'
      readonly workspaceId: string
      readonly draft: TaskSetDraft
      readonly expectedRosterRevision: number
    }
  | {
      readonly action: 'update'
      readonly workspaceId: string
      readonly taskSetId: string
      readonly draft: TaskSetDraft
      readonly expectedRosterRevision: number
      /** Full Workspace record token captured with the draft; optional for legacy roster-only clients. */
      readonly expectedRevision?: string
    }
  | {
      readonly action: 'delete'
      readonly workspaceId: string
      readonly taskSetId: string
      readonly expectedRosterRevision: number
    }
  | {
      readonly action: 'reorder'
      readonly workspaceId: string
      readonly taskSetIds: readonly string[]
      readonly expectedRosterRevision: number
    }
  | {
      readonly action: 'move'
      readonly workspaceId: string
      readonly sessionId: string
      readonly taskSetId: string | null
      readonly expectedAssignmentRevision: number
      /**
       * Optional placement inside the destination: the Session goes before this one, or to
       * the end when null. Carrying it here keeps a drag to another category one write, so
       * the row cannot flash at its old order position or lose the placement to a conflict.
       */
      readonly beforeSessionId?: string | null
    }
  | {
      readonly action: 'unlock'
      readonly workspaceId: string
      readonly sessionId: string
      readonly expectedAssignmentRevision: number
    }
  | {
      readonly action: 'order-session'
      readonly workspaceId: string
      readonly sessionId: string
      readonly beforeSessionId: string | null
      readonly expectedRevision: string
    }
  | {
      /**
       * Replace the Workspace-wide entry defaults. Independent of classification: a
       * Workspace with categories switched off still starts Sessions from its "+".
       */
      readonly action: 'set-defaults'
      readonly workspaceId: string
      readonly defaults: WorkspaceDefaults
      readonly expectedRevision: string
    }
)

export type OrganizationErrorCode =
  | 'invalid-request'
  | 'input-limit'
  | 'not-found'
  | 'conflict'
  | 'name-exists'
  | 'capacity'
  | 'locked'
  | 'cancelled'
  | 'unavailable'

/** Internal acceptance token. Manual intent invalidates it even if the later write fails. */
export interface OrganizationFence {
  readonly assignmentRevision: number
  readonly rosterRevision: number
  readonly assignmentIntent: number
  readonly rosterIntent: number
}
export interface AutomaticAssignmentInput {
  readonly workspaceId: string
  readonly sessionId: string
  readonly taskSetId: string | null
  readonly reason: string
  readonly inputSeq: number
  readonly fence: OrganizationFence
  /** Checked in the store's serial mutation slot, immediately before durable write. */
  readonly isCurrent: () => boolean
}
export type AutomaticAssignmentResult =
  | { readonly status: 'applied' | 'unchanged'; readonly assignment: SessionAssignment }
  | { readonly status: 'skipped'; readonly reason: 'stale' | 'missing-task-set' | 'cancelled' }

/** No Context/Agent/Session is placed in the browser wire contract. */
export interface OrganizationClientState {
  readonly status: 'loading' | 'ready' | 'failed' | 'unavailable' | 'invalid'
  readonly snapshot?: OrganizationSnapshot
  readonly pending: boolean
  readonly error?: OrganizationErrorCode
}
export interface OrganizationClientController {
  readonly getSnapshot: (workspaceId: string) => OrganizationClientState
  readonly subscribe: (workspaceId: string, listener: () => void) => () => void
  readonly retain: (workspaceId: string) => { readonly dispose: () => void }
  readonly mutate: (operation: OrganizationMutation) => Promise<boolean>
  readonly refresh: (workspaceId: string) => void
  readonly dispose: () => void
}

/**
 * Opaque organization id. `~` is admitted because a remote Session's virtual id
 * (`zr~<serverId>~<sessionId>`, minted by dsh-zen-remote) is a legitimate Session
 * key for the task-state routes; ids are storage keys, never path segments, and
 * are never split on this character.
 */
export function validOrganizationId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:@~-]{1,256}$/.test(value)
}
export function normalizedTaskSetName(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ')
}
export function taskSetNameKey(value: string): string {
  return normalizedTaskSetName(value).toLowerCase()
}
/**
 * One entry prompt: plain text, bounded, no NUL. Blank-only text is treated as "not
 * configured" by the caller, so a cleared field removes the key instead of storing spaces.
 */
export function validEntryPrompt(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= ORGANIZATION_LIMITS.prompt &&
    !value.includes('\0') &&
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)
  )
}
/** A preset is referenced by its roster id; existence is checked where the roster is read. */
export function validAgentPresetId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:@-]{1,256}$/.test(value)
}
export function validWorkspaceDefaults(value: unknown): value is WorkspaceDefaults {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  return (
    Object.keys(item).every((key) => key === 'prompt' || key === 'agentPreset') &&
    (!Object.hasOwn(item, 'prompt') || validEntryPrompt(item.prompt)) &&
    (!Object.hasOwn(item, 'agentPreset') || validAgentPresetId(item.agentPreset))
  )
}
export function validTaskSetDraft(value: unknown): value is TaskSetDraft {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  return (
    Object.keys(item).every(
      (key) => key === 'name' || key === 'description' || key === 'prompt' || key === 'agentPreset',
    ) &&
    typeof item.name === 'string' &&
    normalizedTaskSetName(item.name).length > 0 &&
    normalizedTaskSetName(item.name).length <= ORGANIZATION_LIMITS.name &&
    !item.name.includes('\0') &&
    typeof item.description === 'string' &&
    item.description.length <= ORGANIZATION_LIMITS.description &&
    !item.description.includes('\0') &&
    (!Object.hasOwn(item, 'prompt') || validEntryPrompt(item.prompt)) &&
    (!Object.hasOwn(item, 'agentPreset') || validAgentPresetId(item.agentPreset))
  )
}
