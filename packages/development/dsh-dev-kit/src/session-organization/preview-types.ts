import type { OrganizationDecision } from './prompt.js'
import type { OrganizationFence, OrganizationSnapshot } from './types.js'

/** A fully validated suggestion; no category or assignment has been written yet. */
export interface OrganizationPreviewProposal {
  readonly sessionId: string
  readonly decision: Exclude<OrganizationDecision, { readonly kind: 'keep' } | { readonly kind: 'unclassified' }>
  readonly reason: string
  readonly inputSeq: number
  readonly fence: OrganizationFence
  /** Fingerprint of the bounded input and header, rechecked before applying without a model call. */
  readonly inputFingerprint: string
}
export interface OrganizationPreviewAppliedItem {
  readonly sessionId: string
  readonly taskSetId: string
  readonly taskSetName: string
}
export interface OrganizationPreviewSkippedItem {
  readonly sessionId: string
  readonly reason: 'locked' | 'stale' | 'missing-task-set'
}
export interface OrganizationPreviewApplyInput {
  /** Stable operation id for this preview; stored atomically beside the assignments. */
  readonly requestId: string
  readonly workspaceId: string
  readonly expectedRevision: string
  readonly proposals: readonly OrganizationPreviewProposal[]
  readonly allowCreate: boolean
  readonly isCurrent: () => boolean
}
export interface OrganizationPreviewApplyResult {
  readonly snapshot: OrganizationSnapshot
  readonly applied: readonly OrganizationPreviewAppliedItem[]
  readonly skipped: readonly OrganizationPreviewSkippedItem[]
}
