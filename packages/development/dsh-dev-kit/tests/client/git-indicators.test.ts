import { describe, expect, it } from 'vitest'
import { contents, elements, loadClient, snapshot } from './harness.ts'

const t = (key: string) => key

describe('independent file changes and upstream synchronization indicators', () => {
  it.each([
    [0, 0, 'synced'],
    [2, 0, 'ahead'],
    [0, 3, 'behind'],
    [2, 3, 'diverged'],
  ] as const)('shows dirty independently of %s/%s %s', async (ahead, behind, state) => {
    const { client } = await loadClient(),
      tracking = { state, ahead, behind }
    const tree = client.__pure.gitIndicators({ state: 'dirty', tracking }, t)
    expect(elements(tree).filter((e) => e.props['data-git-state'] === 'dirty')).toHaveLength(1)
    expect(elements(tree).filter((e) => e.props['data-git-tracking'] === 'ahead')).toHaveLength(ahead ? 1 : 0)
    expect(elements(tree).filter((e) => e.props['data-git-tracking'] === 'behind')).toHaveLength(behind ? 1 : 0)
    for (const el of elements(tree).filter((e) => e.props['data-git-tracking']))
      expect(el.props['aria-label']).toContain('cachedUpstream')
    expect(contents(tree)).not.toContain('dirty')
  })
  it('keeps a stale reading visible but marks it as an earlier one', async () => {
    const { client } = await loadClient()
    const tracking = { state: 'behind' as const, ahead: 0, behind: 2 }
    const fresh = client.__pure.gitIndicators({ state: 'clean', tracking, checkedAt: 1 }, t)
    const stale = client.__pure.gitIndicators({ state: 'clean', tracking, checkedAt: 1, stale: true }, t)
    // The badge survives expiry: losing it would read as "no state at all".
    expect(elements(stale).filter((e) => e.props['data-git-tracking'] === 'behind')).toHaveLength(1)
    expect(elements(fresh).filter((e) => e.props['data-git-stale'])).toHaveLength(0)
    const staleEl = elements(stale).find((e) => e.props['data-git-tracking'] === 'behind')!
    expect(staleEl.props['data-git-stale']).toBe('true')
    // And it says so, rather than passing itself off as the current state.
    expect(staleEl.props['aria-label']).toContain('staleReading')
    expect(elements(fresh).find((e) => e.props['data-git-tracking'] === 'behind')!.props['aria-label']).not.toContain(
      'staleReading',
    )
  })
  it('stays visually silent for synchronized or inconclusive tracking, not falsely clean', async () => {
    const { client } = await loadClient()
    for (const state of ['no-upstream', 'unknown']) {
      expect(client.__pure.gitIndicators({ state: 'clean', tracking: { state } }, t)).toEqual([])
      expect(
        client.__pure.gitIndicators({ state: 'unknown', tracking: { state: 'ahead', ahead: 3, behind: 0 } }, t),
      ).toEqual([])
    }
  })
  it('warns visibly about the two upstream states that can lose work', async () => {
    const { client } = await loadClient()
    // Detached HEAD and an unborn branch have no base to compare against, and a
    // silent row made them indistinguishable from a healthy one.
    for (const state of ['detached', 'unborn'] as const) {
      const tree = client.__pure.gitIndicators({ state: 'clean', tracking: { state } }, t)
      const risk = elements(tree).filter((e) => e.props['data-git-tracking-risk'] === state)
      expect(risk).toHaveLength(1)
      expect(risk[0]!.props['aria-label']).toBe(state === 'detached' ? 'detachedHead' : 'unbornBranch')
      // The explanation is the Tooltip's label now, not a native title.
      const tip = elements(tree).find(
        (e) => typeof e.props['label'] === 'string' && e.props['label'].includes('cachedUpstream'),
      )
      expect(tip).toBeDefined()
    }
  })
  it('caps visible counts but preserves exact localized tooltip numbers', async () => {
    const { client } = await loadClient(),
      tree = client.__pure.gitIndicators({ state: 'clean', tracking: { state: 'ahead', ahead: 1000, behind: 0 } }, t)
    expect(contents(tree).trim()).toBe('999+')
    const badge = elements(tree).find((e) => e.props['data-git-tracking'] === 'ahead')
    expect(badge!.props['aria-label']).toContain('1000')
  })
  it('validates wire count/state consistency and keeps the previous schema readable', async () => {
    const { client } = await loadClient(),
      data = snapshot()
    const status: any = { state: 'dirty', checkedAt: 1 }
    data.gitStatus = { '/workspace/a': status }
    expect(client.__pure.validSnapshot(data, 'seat')).toBe(true)
    for (const tracking of [
      null,
      [],
      { state: 'ahead', ahead: -1, behind: 0 },
      { state: 'ahead', ahead: 0, behind: 0 },
      { state: 'synced', ahead: 2, behind: 0 },
      { state: 'unknown', ahead: 2 },
      { state: 'behind', ahead: 0, behind: NaN },
    ]) {
      status.tracking = tracking
      expect(client.__pure.validSnapshot(data, 'seat')).toBe(false)
    }
    status.tracking = { state: 'diverged', ahead: 2, behind: 3 }
    expect(client.__pure.validSnapshot(data, 'seat')).toBe(true)
  })
})
