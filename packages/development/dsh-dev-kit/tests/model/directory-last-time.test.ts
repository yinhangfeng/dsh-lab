import { describe, it, expect } from 'vitest'
import { ActivityCollector, initialActivity } from '../../src/directory-activity/activity.js'
import { materializeHistory } from '../../src/directory-activity/history.js'
import type { PathResolution } from '../../src/types.js'

describe('directory timestamps independent of retained history', () => {
  it('keeps each checkout last-use timestamp when the interval window is clipped', async () => {
    const collector = new ActivityCollector(
      initialActivity({
        sessionId: 'seat',
        workspaceRoot: '/work',
        inheritedEventCount: 0,
        sourceThroughSeq: 2,
        events: [],
      }),
    )
    for (const [seq, path, time] of [
      [0, '/work/a', 100],
      [1, '/work/b', 200],
      [2, '/work/c', 300],
    ] as const) {
      collector.accept({ seq, time, type: 'working-directory/change', data: { cwd: path } })
    }
    const resolver = {
      async resolve(use: { path: string; inputPath: string }): Promise<PathResolution> {
        return {
          ...use,
          resolved: true,
          presence: 'present',
          checkout: {
            id: use.path,
            repositoryId: use.path,
            repo: use.path.split('/').at(-1)!,
            branch: 'main',
            kind: 'primary',
            path: use.path,
            presence: 'present',
          },
        }
      },
    }
    const view = await materializeHistory(collector.state, resolver, 1)
    expect(view.history).toHaveLength(1)
    expect(view.directories.map((item) => [item.id, item.lastTime])).toEqual([
      ['/work/a', 100],
      ['/work/b', 200],
      ['/work/c', 300],
    ])
  })
})
