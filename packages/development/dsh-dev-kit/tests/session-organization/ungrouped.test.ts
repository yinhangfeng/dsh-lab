import { describe, expect, it } from 'vitest'
import {
  isUngroupedScope,
  ORGANIZATION_UNGROUPED_SCOPE,
  ungroupedSessionIds,
} from '../../src/session-organization/ungrouped.ts'

describe('reserved ungrouped scope', () => {
  it('recognises only the reserved id', () => {
    expect(isUngroupedScope(ORGANIZATION_UNGROUPED_SCOPE)).toBe(true)
    expect(isUngroupedScope('workspace-1')).toBe(false)
    expect(isUngroupedScope('')).toBe(false)
  })
  it('keeps exactly the Sessions no Workspace claims, in catalog order', () => {
    const workspaces = [{ sessionIds: ['a', 'c'] }, { sessionIds: ['e'] }]
    expect(ungroupedSessionIds(workspaces, ['a', 'b', 'c', 'd', 'e'])).toEqual(['b', 'd'])
  })
  it('claims nothing when no Workspace exists, so every Session is ungrouped', () => {
    expect(ungroupedSessionIds([], ['a', 'b'])).toEqual(['a', 'b'])
  })
  it('never duplicates a Session claimed twice or repeated in the catalog', () => {
    const workspaces = [{ sessionIds: ['a'] }, { sessionIds: ['a'] }]
    expect(ungroupedSessionIds(workspaces, ['a', 'a', 'b'])).toEqual(['b'])
  })
})
