import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import { organizationWorkspaceMembers } from '../../src/client/organization/model.ts'
const summary = (id: string, extra: Partial<SessionSummary> = {}): SessionSummary =>
  ({
    id,
    title: id,
    displayTitle: id,
    blank: false,
    origin: 'main',
    running: false,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  }) as unknown as SessionSummary
describe('native Workspace membership projection', () => {
  it('keeps different Workspaces separate even when all Session cwd metadata is the same', () => {
    const catalog = new Map(['a', 'b', 'loose'].map((id) => [id, summary(id, { cwd: '/same-repository' })]))
    const projected = organizationWorkspaceMembers(
      [
        { workspaceId: 'one', sessionIds: ['a'] },
        { workspaceId: 'two', sessionIds: ['b'] },
      ],
      catalog,
    )
    expect(projected.byWorkspace.get('one')?.map((item) => item.id)).toEqual(['a'])
    expect(projected.byWorkspace.get('two')?.map((item) => item.id)).toEqual(['b'])
    expect(projected.ungrouped.map((item) => item.id)).toEqual(['loose'])
  })
  it('uses first native ownership for transient duplicate membership and skips missing summaries', () => {
    const catalog = new Map([['a', summary('a')]])
    const projected = organizationWorkspaceMembers(
      [
        { workspaceId: 'one', sessionIds: ['a', 'missing', 'a'] },
        { workspaceId: 'two', sessionIds: ['a'] },
      ],
      catalog,
    )
    expect(projected.byWorkspace.get('one')?.map((item) => item.id)).toEqual(['a'])
    expect(projected.byWorkspace.get('two')).toEqual([])
    expect(projected.ungrouped).toEqual([])
  })
  it('retains Workspace blanks as creation metadata but does not expose generated children or loose blanks as root rows', () => {
    const catalog = new Map([
      ['blank', summary('blank', { blank: true })],
      ['child', summary('child', { origin: 'subagent' })],
      ['side', summary('side', { origin: 'side' })],
      ['looseBlank', summary('looseBlank', { blank: true })],
      ['loose', summary('loose')],
      ['looseSide', summary('looseSide', { origin: 'side' })],
    ])
    const projected = organizationWorkspaceMembers(
      [{ workspaceId: 'one', sessionIds: ['blank', 'child', 'side'] }],
      catalog,
    )
    expect(projected.byWorkspace.get('one')?.map((item) => item.id)).toEqual(['blank'])
    // Side conversations open from their source Session's panel, never as loose root rows.
    expect(projected.ungrouped.map((item) => item.id)).toEqual(['loose'])
  })
})
