import { describe, expect, it } from 'vitest'
import { snapshot } from './harness.ts'
import type { ClientSnapshot } from '../../src/client/directory-types.ts'

type Loaded = Awaited<ReturnType<typeof import('./harness.ts').loadClient>>
type Pure = Loaded['client']['__pure']

/** The published snapshot shape the strip reads, built from the shared fixture. */
function fixture(): ClientSnapshot {
  return snapshot() as unknown as ClientSnapshot
}

function seat(data: ClientSnapshot) {
  const agent = data.agents.find((candidate) => candidate.sessionId === data.sessionId)
  if (!agent) throw new Error('fixture has no seat agent')
  return agent
}

describe('leading directory rule', () => {
  it('leads with the seat checkout when its shell sits inside one', async () => {
    const { loadClient } = await import('./harness.ts')
    const { client } = await loadClient()
    const pure: Pure = client.__pure
    const result = pure.primaryDirectory(fixture(), null)
    expect(result?.reason).toBe('cwd')
    expect(result?.row.path).toBe('/workspace/a')
  })

  it('never claims a repository for a shell parked at the workspace root', async () => {
    const { loadClient } = await import('./harness.ts')
    const { client } = await loadClient()
    const pure: Pure = client.__pure
    const data = fixture()
    seat(data).currentCwd = '/workspace'
    // No checkout contains the shell, so the rule falls through instead of leading with the bucket.
    const result = pure.primaryDirectory(data, null)
    expect(result?.reason).not.toBe('cwd')
    expect(result?.row.path).not.toBe('/workspace')
  })

  it('leads with the checkout this task confirmed writes to when the shell cannot decide', async () => {
    const { loadClient } = await import('./harness.ts')
    const { client } = await loadClient()
    const pure: Pure = client.__pure
    const data = fixture()
    seat(data).currentCwd = '/workspace'
    const worktree = data.agents[0]!.directories[1]!
    worktree.written = true
    worktree.lastWrittenAt = 9_000
    const result = pure.primaryDirectory(data, null)
    expect(result?.reason).toBe('written')
    expect(result?.row.path).toBe('/workspace/b')
  })

  it('prefers the newest confirmed write when several checkouts were written', async () => {
    const { loadClient } = await import('./harness.ts')
    const { client } = await loadClient()
    const pure: Pure = client.__pure
    const data = fixture()
    seat(data).currentCwd = '/workspace'
    const [primary, worktree] = seat(data).directories
    primary!.written = true
    primary!.lastWrittenAt = 1_000
    worktree!.written = true
    worktree!.lastWrittenAt = 2_000
    expect(pure.primaryDirectory(data, null)?.row.path).toBe('/workspace/b')
  })

  it('falls back to the last directory the Agents touched, then to recent activity', async () => {
    const { loadClient } = await import('./harness.ts')
    const { client } = await loadClient()
    const pure: Pure = client.__pure
    const data = fixture()
    seat(data).currentCwd = '/workspace'
    expect(pure.primaryDirectory(data, null)?.reason).toBe('latest')
    // No latest evidence anywhere: the recent-activity order decides.
    for (const agent of data.agents) agent.latestDirectoryIds = []
    expect(pure.primaryDirectory(data, null)?.reason).toBe('recent')
  })

  it('lets the operator pin win over every derived rule', async () => {
    const { loadClient } = await import('./harness.ts')
    const { client } = await loadClient()
    const pure: Pure = client.__pure
    const data = fixture()
    const result = pure.primaryDirectory(data, '/workspace/b')
    expect(result?.reason).toBe('locked')
    expect(result?.row.path).toBe('/workspace/b')
  })

  it('reports a pin the snapshot no longer carries as stale instead of retargeting it', async () => {
    const { loadClient } = await import('./harness.ts')
    const { client } = await loadClient()
    const pure: Pure = client.__pure
    const data = fixture()
    const rows = pure.aggregateRecentDirectories(data)
    expect(pure.resolveLock(rows, '/workspace/gone')).toEqual({ stale: true })
    expect(pure.resolveLock(rows, null)).toEqual({ stale: false })
    expect(pure.resolveLock(rows, '/workspace/b').locked?.path).toBe('/workspace/b')
    // A stale pin must not change the derived answer.
    expect(pure.primaryDirectory(data, '/workspace/gone')?.reason).toBe('cwd')
  })

  it('drops checkouts outside the workspace by default, and lists them on request', async () => {
    const { loadClient } = await import('./harness.ts')
    const { client } = await loadClient()
    const pure: Pure = client.__pure
    const data = fixture()
    // A repository the Session reached but does not own.
    const outside = {
      ...seat(data).directories[0]!,
      id: 'out',
      path: '/elsewhere/repo',
      repo: 'elsewhere',
      branch: 'dev',
    }
    seat(data).directories = [...seat(data).directories, outside]
    const keys = (rows: ReturnType<Pure['aggregateRecentDirectories']>) => rows.map((row: { path: string }) => row.path)
    expect(keys(pure.aggregateRecentDirectories(data))).not.toContain('/elsewhere/repo')
    expect(keys(pure.aggregateRecentDirectories(data, { workspaceOnly: false }))).toContain('/elsewhere/repo')
    // The strip follows the same switch.
    expect(pure.primaryDirectory(data, null, { workspaceOnly: false })?.row.path).toBeDefined()
  })

  it('keeps the checkout a nested workspace sits inside, and still drops unrelated repositories', async () => {
    const { loadClient } = await import('./harness.ts')
    const { client } = await loadClient()
    const pure: Pure = client.__pure
    const data = fixture()
    // The workspace is a package inside a repository: history records the repository
    // root, which is an *ancestor* of the workspace rather than something inside it.
    data.workspaceRoot = '/repo/packages/app'
    const checkout = { ...seat(data).directories[0]!, id: 'repo', path: '/repo', repo: 'repo', branch: 'main' }
    const unrelated = { ...seat(data).directories[0]!, id: 'out', path: '/elsewhere/repo', repo: 'elsewhere' }
    const inside = { ...seat(data).directories[0]!, id: 'in', path: '/repo/packages/app/src', repo: 'app' }
    seat(data).directories = [checkout, unrelated, inside]
    const keys = (rows: ReturnType<Pure['aggregateRecentDirectories']>) => rows.map((row: { path: string }) => row.path)
    // The ancestor checkout and the in-workspace directory both name where this Session
    // worked; the unrelated repository does not, and stays filtered.
    expect(keys(pure.aggregateRecentDirectories(data))).toContain('/repo')
    expect(keys(pure.aggregateRecentDirectories(data))).toContain('/repo/packages/app/src')
    expect(keys(pure.aggregateRecentDirectories(data))).not.toContain('/elsewhere/repo')
    // A sibling of the workspace is not an ancestor either.
    data.workspaceRoot = '/repo/packages/app'
    seat(data).directories = [{ ...checkout, id: 'sibling', path: '/repo/packages/other', repo: 'other' }]
    expect(keys(pure.aggregateRecentDirectories(data))).not.toContain('/repo/packages/other')
  })

  it('leads with the workspace root itself when it is a checkout and nothing else was used', async () => {
    const { loadClient } = await import('./harness.ts')
    const { client } = await loadClient()
    const pure: Pure = client.__pure
    const data = fixture()
    // A Session that never left the workspace root: the recent list is empty because
    // that path is filtered out, yet it is a real checkout with a branch.
    const root = data.workspaceRoot!
    const agent = seat(data)
    agent.directories = [
      {
        ...agent.directories[0]!,
        id: 'ws',
        path: root,
        repo: 'workspace-repo',
        branch: 'main',
      },
    ]
    agent.history = []
    agent.latestDirectoryIds = []
    agent.currentCwd = root
    // Drop the fixture's teammate: any other checkout would take the chain first.
    data.agents = [agent]
    const result = pure.primaryDirectory(data, null)
    expect(result?.reason).toBe('workspace')
    expect(result?.row.path).toBe(root)
    expect(result?.row.branch).toBe('main')
  })

  it('reports nothing before the snapshot carries a checkout row', async () => {
    const { loadClient } = await import('./harness.ts')
    const { client } = await loadClient()
    const pure: Pure = client.__pure
    expect(pure.primaryDirectory(undefined, null)).toBeUndefined()
    const empty = fixture()
    empty.agents = []
    expect(pure.primaryDirectory(empty, null)).toBeUndefined()
  })
})
