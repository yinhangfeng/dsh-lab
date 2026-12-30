import { describe, expect, it } from 'vitest'

const helpers = await import(new URL('../e2e-preview.mjs', import.meta.url).href)
const {
  buildUnderTestVersions,
  cases,
  chromePath,
  classifyNotRun,
  EXIT,
  EXPECTED_NOT_RUN,
  onlyVersionBumps,
  releaseTagsForHead,
  workspaceRootFromStorage,
} = helpers

describe('preview E2E launch contract', () => {
  it('honours an explicit browser override', () => {
    expect(chromePath({ DSH_E2E_CHROME: process.execPath })).toBe(process.execPath)
  })

  it('refuses an override that does not exist instead of falling back silently', () => {
    expect(() => chromePath({ DSH_E2E_CHROME: '/nonexistent/chrome' })).toThrow('DSH_E2E_CHROME')
  })

  it('separates a pass, a failure and a partial provider run', () => {
    expect(EXIT).toEqual({ pass: 0, fail: 1, partial: 3 })
  })
})

describe('preview workspace storage resolution', () => {
  it('resolves Host 0.4 workspaces through their default environment resources', () => {
    const data = {
      global: { defaultWorkspaceId: 'ws-1' },
      tables: {
        workspaces: { 'ws-1': { title: 'demo', defaultEnvironmentId: 'env-1' } },
        environments: {
          'env-1': {
            resources: [
              { kind: 'dir', path: '/work/demo' },
              { kind: 'dir', path: '/work/extra' },
            ],
          },
        },
      },
    }
    expect(workspaceRootFromStorage(data)).toBe('/work/demo')
  })

  it('keeps reading legacy Host 0.3 workspace paths and rejects malformed records', () => {
    expect(
      workspaceRootFromStorage({
        global: { defaultWorkspaceId: 'ws-1' },
        tables: { workspaces: { 'ws-1': { path: '/legacy/demo' } } },
      }),
    ).toBe('/legacy/demo')
    expect(
      workspaceRootFromStorage({ global: { defaultWorkspaceId: 'ws-1' }, tables: { workspaces: {} } }),
    ).toBeUndefined()
    expect(workspaceRootFromStorage({ global: {}, tables: { workspaces: {}, environments: {} } })).toBeUndefined()
  })
})

describe('preview E2E NOT RUN classification', () => {
  type Item = { id: string; status: string; detail: string }
  const classify = (results: Item[]) => classifyNotRun(results) as { known: Item[]; unexpected: Item[] }

  it('accepts only the registered fixture gaps and keeps a new NOT RUN visible', () => {
    const expected = Object.entries(EXPECTED_NOT_RUN) as Array<[string, string]>
    const results: Item[] = [
      ...expected.map(([id, detail]) => ({ id, status: 'NOT RUN', detail })),
      { id: 'X1', status: 'NOT RUN', detail: 'something new' },
      { id: 'D2', status: 'PASS', detail: 'fixed' },
    ]
    const { known, unexpected } = classify(results)
    expect(known.map((item) => item.id).sort()).toEqual(Object.keys(EXPECTED_NOT_RUN).sort())
    expect(unexpected.map((item) => item.id)).toEqual(['X1'])
  })

  it('does not accept a registered id that now stops for a different reason', () => {
    const { known, unexpected } = classify([{ id: 'D2', status: 'NOT RUN', detail: 'a new failure' }])
    expect(known).toEqual([])
    expect(unexpected.map((item) => item.id)).toEqual(['D2'])
  })

  it('registers only case ids that exist in the suite', () => {
    const ids = new Set((cases() as Array<{ id: string }>).map((item) => item.id))
    for (const id of Object.keys(EXPECTED_NOT_RUN)) expect(ids.has(id)).toBe(true)
  })
})

describe('build-under-test qualification', () => {
  it('accepts the version in the working tree', () => {
    expect(buildUnderTestVersions('0.4.4-next.0')).toEqual(['0.4.4-next.0'])
  })

  it('accepts the release tag pointing at HEAD, because it only bumps the version', () => {
    expect(buildUnderTestVersions('0.4.4-next.0', ['v0.4.4-next.23'])).toContain('0.4.4-next.23')
  })

  it('ignores tags that carry no version', () => {
    expect(buildUnderTestVersions('0.4.4-next.0', ['snapshot', 'wip'])).toEqual(['0.4.4-next.0'])
  })

  it('reports no tags instead of throwing outside a git checkout', () => {
    expect(releaseTagsForHead('/nonexistent-checkout')).toEqual([])
    expect(onlyVersionBumps('/nonexistent-checkout', 'HEAD')).toBe(false)
  })
})

describe('preview E2E better-sidebar phase contract', () => {
  it('marks adapter-only cases and provides a degraded branch for the default sidebar', () => {
    const list = cases() as Array<{
      id: string
      fallback?: unknown
      requiresAdapter?: boolean
    }>
    expect(new Set(list.map((item) => item.id)).size).toBe(list.length)
    for (const id of ['D1', 'D2', 'D11', 'D16']) {
      const item = list.find((entry) => entry.id === id)
      expect(typeof item?.fallback).toBe('function')
      expect(item?.requiresAdapter).toBeUndefined()
    }
    expect(list.some((item) => item.requiresAdapter === true)).toBe(false)
  })
})

describe('preview E2E preset-manager write phase contract', () => {
  it('keeps P6-P8 opt-in behind the preset-writes phase', () => {
    const list = cases() as Array<{ id: string; section: string; phase?: string }>
    for (const id of ['P1', 'P2', 'P4', 'P5']) {
      const item = list.find((entry) => entry.id === id)
      expect(item?.section).toBe('preset-manager')
      expect(item?.phase).toBeUndefined()
    }
    for (const id of ['P6', 'P7', 'P8']) {
      const item = list.find((entry) => entry.id === id)
      expect(item?.section).toBe('preset-manager')
      expect(item?.phase).toBe('preset-writes')
    }
  })
})

describe('preview E2E phase restart outcome', () => {
  const route = '/dev-kit/api/maintenance'

  /** A context whose route answers the queued payloads in order, failing when queued an Error. */
  function scriptedContext(answers: Array<unknown | Error>) {
    let index = 0
    return {
      request: {
        get: async () => {
          const answer = answers[Math.min(index++, answers.length - 1)]
          if (answer instanceof Error) throw answer
          return { status: () => 200, text: async () => JSON.stringify(answer) }
        },
      },
    }
  }

  it('reads a withdrawn plan as an answer instead of waiting it out', async () => {
    const { waitForPlanOutcome } = helpers
    const context = scriptedContext([{ lastRestart: { planId: 'p1', status: 'abandoned' } }])
    const outcome = await waitForPlanOutcome(context, 'http://127.0.0.1:3090/', route, 'p1', {
      timeoutMs: 5_000,
      intervalMs: 1,
    })
    expect(outcome.state).toBe('abandoned')
  })

  it('keeps polling while the Host is down and accepts the reconciled plan', async () => {
    const { waitForPlanOutcome } = helpers
    const context = scriptedContext([
      new Error('connect ECONNREFUSED'),
      { lastRestart: { planId: 'p1', status: 'planned' } },
      { lastRestart: { planId: 'p1', status: 'completed' } },
    ])
    const outcome = await waitForPlanOutcome(context, 'http://127.0.0.1:3090/', route, 'p1', {
      timeoutMs: 5_000,
      intervalMs: 1,
    })
    expect(outcome.state).toBe('completed')
  })

  it('never treats a fresh plan id as the plan this request committed', async () => {
    const { waitForPlanOutcome } = helpers
    const context = scriptedContext([{ lastRestart: { planId: 'older', status: 'abandoned' } }])
    const outcome = await waitForPlanOutcome(context, 'http://127.0.0.1:3090/', route, 'p1', {
      timeoutMs: 50,
      intervalMs: 10,
    })
    expect(outcome.state).toBe('timeout')
  })
})
