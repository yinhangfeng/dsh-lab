import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const helpers = await import(new URL('../host-compat-watch.mjs', import.meta.url).href)
const {
  analyze,
  evaluate,
  formatReport,
  latestWindow,
  readBaseline,
  readSupported,
  EXIT,
  AUTO_CHANNELS,
  REPORT_CHANNELS,
} = helpers

const scratch: string[] = []
afterEach(() => {
  for (const root of scratch.splice(0)) {
    const absolute = resolve(root)
    if (dirname(absolute) !== realpathSync(tmpdir()) || !absolute.split('/').at(-1)?.startsWith('host-compat-test-'))
      throw new Error('unsafe fixture cleanup')
    rmSync(absolute, { recursive: true, force: true })
  }
})

/** Minimal workspace: one exact-pinned plugin, one range plugin, one private package. */
function fixture({ baseline = '0.2.2-rc.5', exact = '0.2.2-rc.5', range = '^0.2.2-rc.1' } = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'host-compat-test-'))
  scratch.push(root)
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ devDependencies: { '@deepseek-ai/dsh-agent': baseline, '@deepseek-ai/dsh-llm': baseline } }),
  )
  const rows: Array<[string, string | undefined, Record<string, unknown>]> = [
    ['exact-kit', exact, {}],
    ['range-kit', range, { peerDependencies: { '@deepseek-ai/dsh-agent': range } }],
    ['internal', undefined, { private: true }],
  ]
  for (const [name, engines, extra] of rows) {
    mkdirSync(join(root, 'packages', 'development', name), { recursive: true })
    writeFileSync(
      join(root, 'packages', 'development', name, 'package.json'),
      JSON.stringify({
        name: `@vuact/${name}`,
        version: '1.0.0',
        ...extra,
        ...(engines ? { engines: { dsh: engines } } : {}),
      }),
    )
  }
  return root
}

const baseline = {
  workspace: { versions: ['0.2.2-rc.5'], baseline: '0.2.2-rc.5' },
  packages: [
    {
      name: '@vuact/exact-kit',
      version: '1.0.0',
      directory: 'packages/development/exact-kit',
      enginesDsh: '0.2.2-rc.5',
      peers: {},
    },
    {
      name: '@vuact/range-kit',
      version: '1.0.0',
      directory: 'packages/development/range-kit',
      enginesDsh: '^0.2.2-rc.1',
      peers: {},
    },
  ],
}

describe('baseline discovery', () => {
  it('reads the workspace devDependencies baseline and every publishable package', async () => {
    const read = await readBaseline(fixture())
    expect(read.workspace).toEqual({ versions: ['0.2.2-rc.5'], baseline: '0.2.2-rc.5' })
    expect(read.packages.map((pkg: { name: string }) => pkg.name)).toEqual(['@vuact/exact-kit', '@vuact/range-kit'])
    expect(read.packages[0].enginesDsh).toBe('0.2.2-rc.5')
  })

  it('keeps the highest workspace baseline when compiler pins drift', async () => {
    const root = fixture()
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        devDependencies: { '@deepseek-ai/dsh-agent': '0.2.2-rc.1', '@deepseek-ai/dsh-llm': '0.2.2-rc.5' },
      }),
    )
    const read = await readBaseline(root)
    expect(read.workspace.versions).toEqual(['0.2.2-rc.1', '0.2.2-rc.5'])
    expect(read.workspace.baseline).toBe('0.2.2-rc.5')
  })
})

describe('per-package admission', () => {
  it('lets an own engines.dsh range decide alone', () => {
    expect(evaluate(baseline.packages[0], '0.2.2-rc.5')).toEqual({ admitted: true, unmet: [] })
    expect(evaluate(baseline.packages[0], '0.2.3-alpha.2').admitted).toBe(false)
  })

  it('falls back to DSH peers when engines.dsh is absent', () => {
    const pkg = { enginesDsh: undefined, peers: { '@deepseek-ai/dsh-agent': '0.2.2-rc.5' } }
    expect(evaluate(pkg, '0.2.2-rc.5').admitted).toBe(true)
    expect(evaluate(pkg, '0.2.3-alpha.2').unmet).toEqual([
      { requirement: '@deepseek-ai/dsh-agent', range: '0.2.2-rc.5' },
    ])
  })

  it('admits a prerelease inside a caret range, as DSH does', () => {
    expect(evaluate({ enginesDsh: '^0.2.2-rc.1', peers: {} }, '0.2.3-alpha.2').admitted).toBe(true)
    expect(evaluate({ enginesDsh: '^0.2.2-rc.1', peers: {} }, '0.3.0').admitted).toBe(false)
  })

  it('treats an empty or invalid range as unmet', () => {
    expect(evaluate({ enginesDsh: '', peers: {} }, '0.2.2-rc.5').admitted).toBe(false)
    expect(evaluate({ enginesDsh: 'workspace:^', peers: {} }, '0.2.2-rc.5').admitted).toBe(false)
  })

  it('admits the whole declared Host line but not the next line prerelease', () => {
    const pkg = { enginesDsh: '>=0.4.0-rc.1 <0.5.0-0', peers: {} }
    expect(evaluate(pkg, '0.4.0-rc.1').admitted).toBe(true)
    expect(evaluate(pkg, '0.4.0').admitted).toBe(true)
    expect(evaluate(pkg, '0.4.1-rc.1').admitted).toBe(true)
    expect(evaluate(pkg, '0.5.0-next.0').admitted).toBe(false)
  })
})

describe('range-compatible automation', () => {
  const rangeBaseline = {
    workspace: { versions: ['0.4.0-rc.2'], baseline: '0.4.0-rc.2' },
    packages: [
      {
        name: '@vuact/range-kit',
        version: '1.0.0',
        directory: 'packages/development/range-kit',
        enginesDsh: '>=0.4.0-rc.1 <0.5.0-0',
        peers: {},
      },
    ],
  }

  it('only moves the compile baseline when the release already lies inside the range', () => {
    const report = analyze({ baseline: rangeBaseline, tags: { latest: '0.4.0-rc.2', next: '0.4.1' } })
    expect(report.action).toBe('adapt')
    expect(report.reasons).toEqual([{ kind: 'baseline', version: '0.4.1', current: '0.4.0-rc.2' }])
  })

  it('asks for a range update once the release leaves the declared line', () => {
    const report = analyze({ baseline: rangeBaseline, tags: { next: '0.5.0-next.0' } })
    expect(report.action).toBe('adapt')
    expect(report.reasons).toEqual([
      { kind: 'range', version: '0.5.0-next.0', packages: ['@vuact/range-kit'] },
      { kind: 'baseline', version: '0.5.0-next.0', current: '0.4.0-rc.2' },
    ])
  })
})

describe('decision policy', () => {
  it('does nothing when the auto channels match the baseline and every package admits it', () => {
    const report = analyze({ baseline, tags: { latest: '0.2.2-rc.5', next: '0.2.2-rc.5' } })
    expect(report.action).toBe('none')
    expect(report.reasons).toEqual([])
    expect(EXIT[report.action]).toBe(0)
  })

  it('adapts when any package range excludes the auto channel release', () => {
    const report = analyze({
      baseline,
      tags: { latest: '0.2.3-alpha.2', next: '0.2.2-rc.5' },
      autoChannels: ['latest', 'next'],
    })
    expect(report.action).toBe('adapt')
    expect(report.reasons).toEqual([
      { kind: 'range', version: '0.2.3-alpha.2', packages: ['@vuact/exact-kit'] },
      { kind: 'baseline', version: '0.2.3-alpha.2', current: '0.2.2-rc.5' },
    ])
    expect(EXIT[report.action]).toBe(10)
  })

  it('adapts when the ranges admit a release that the compile baseline does not use', () => {
    const rangeOnly = { ...baseline, packages: baseline.packages.slice(1) }
    const report = analyze({ baseline: rangeOnly, tags: { latest: '0.2.2', next: '0.2.2' } })
    expect(report.action).toBe('adapt')
    expect(report.reasons).toEqual([{ kind: 'baseline', version: '0.2.2', current: '0.2.2-rc.5' }])
  })

  it('only reports an alpha release that the baseline has not qualified', () => {
    const report = analyze({ baseline, tags: { latest: '0.2.2-rc.5', next: '0.2.2-rc.5', alpha: '0.2.3-alpha.2' } })
    expect(report.action).toBe('report')
    expect(report.reports).toEqual([{ channel: 'alpha', version: '0.2.3-alpha.2', packages: ['@vuact/exact-kit'] }])
    expect(EXIT[report.action]).toBe(11)
  })

  it('ignores invalid tags and keeps the declared channel policy', () => {
    const report = analyze({ baseline, tags: { latest: 'not-a-version', next: '0.2.2-rc.5' } })
    expect(report.channels).toEqual({ next: '0.2.2-rc.5' })
    expect(report.action).toBe('none')
    expect(AUTO_CHANNELS).toEqual(['next'])
    expect(REPORT_CHANNELS).toEqual(['alpha'])
  })
})

describe('release channel mapping', () => {
  it('mirrors each auto channel independently when both point at one version', () => {
    const report = analyze({
      baseline,
      tags: { latest: '0.2.2-rc.5', next: '0.2.2-rc.5', alpha: '0.2.3-alpha.2' },
      autoChannels: ['latest', 'next'],
    })
    expect(report.triggers).toEqual([{ version: '0.2.2-rc.5', channels: ['latest', 'next'] }])
  })

  it('keeps the older channel when next is ahead of latest', () => {
    // The regression this guards: taking only the newest target silently dropped
    // the `latest` release whenever `next` had moved further ahead.
    const report = analyze({
      baseline,
      tags: { latest: '0.2.3', next: '0.2.4-next.0' },
      supported: ['0.2.3'],
      autoChannels: ['latest', 'next'],
    })
    expect(report.triggers).toEqual([
      { version: '0.2.4-next.0', channels: ['next'] },
      { version: '0.2.3', channels: ['latest'] },
    ])
  })

  it('reports no trigger without an auto channel', () => {
    const report = analyze({ baseline, tags: { alpha: '0.2.3-alpha.2' } })
    expect(report.triggers).toEqual([])
    expect(report.action).toBe('report')
  })
})

describe('supported set', () => {
  it('reports the most recent releases as context only', () => {
    const recent = latestWindow(
      {
        tags: { latest: '0.2.2-rc.5' },
        times: {
          '0.2.2-rc.1': '2026-11-04T09:20:32.310Z',
          '0.2.2-rc.2': '2026-11-12T02:16:12.076Z',
          '0.2.2-rc.3': '2026-11-13T08:05:45.455Z',
          '0.2.2-rc.4': '2026-11-17T17:03:03.170Z',
          '0.2.2-rc.5': '2026-11-18T13:17:23.604Z',
          '0.2.3-alpha.2': '2026-11-25T00:00:00.000Z',
        },
        versions: ['0.2.2-rc.1', '0.2.2-rc.2', '0.2.2-rc.3', '0.2.2-rc.4', '0.2.2-rc.5', '0.2.3-alpha.2'],
      },
      3,
    )
    expect(recent).toEqual(['0.2.2-rc.3', '0.2.2-rc.4', '0.2.2-rc.5'])
  })

  it('ignores versions without a publish time and an unknown latest', () => {
    expect(latestWindow({ tags: {}, times: {}, versions: ['0.2.2-rc.5'] })).toEqual([])
    expect(latestWindow({ tags: { latest: '0.2.2-rc.5' }, times: {}, versions: ['0.2.2-rc.5'] })).toEqual([])
  })

  it('keeps every recorded version required alongside the target', () => {
    const report = analyze({
      baseline,
      tags: { latest: '0.2.2-rc.5', next: '0.2.2-rc.5' },
      supported: ['0.2.2-rc.5'],
    })
    expect(report.required).toEqual(['0.2.2-rc.5'])
    expect(report.action).toBe('none')
  })

  it('adapts when a package drops a version the record still claims', () => {
    const report = analyze({
      baseline,
      tags: { latest: '0.2.2-rc.5', next: '0.2.2-rc.5' },
      supported: ['0.2.2-rc.4', '0.2.2-rc.5'],
    })
    expect(report.action).toBe('adapt')
    expect(report.reasons).toEqual([{ kind: 'range', version: '0.2.2-rc.4', packages: ['@vuact/exact-kit'] }])
  })

  it('reports pending instead of adapting when the target branch already exists', () => {
    const report = analyze({
      baseline,
      tags: { latest: '0.2.3-alpha.2', next: '0.2.3-alpha.2' },
      branches: ['main', 'chore/host-0.2.3-alpha.2'],
    })
    expect(report.action).toBe('pending')
    expect(report.inFlight).toEqual([{ version: '0.2.3-alpha.2', branch: 'chore/host-0.2.3-alpha.2' }])
    expect(EXIT[report.action]).toBe(12)
  })

  it('does not treat an already merged branch as in flight', () => {
    const report = analyze({
      baseline,
      tags: { latest: '0.2.3-alpha.2', next: '0.2.3-alpha.2' },
      branches: ['chore/host-0.2.3-alpha.2'],
      mergedBranches: ['chore/host-0.2.3-alpha.2'],
    })
    expect(report.action).toBe('adapt')
    expect(report.inFlight).toEqual([])
    expect(report.mergedBranches).toEqual(['chore/host-0.2.3-alpha.2'])
  })

  it('still adapts when only an unrelated branch exists', () => {
    const report = analyze({
      baseline,
      tags: { latest: '0.2.3-alpha.2', next: '0.2.3-alpha.2' },
      branches: ['main', 'chore/host-0.2.2-rc.4'],
    })
    expect(report.action).toBe('adapt')
    expect(report.inFlight).toEqual([])
  })

  it('reads the committed record and treats a missing file as empty', async () => {
    const root = fixture()
    expect(await readSupported(root)).toEqual([])
    writeFileSync(join(root, 'host-compat.json'), JSON.stringify({ supported: ['0.2.2-rc.5', 'bogus', '0.2.2-rc.1'] }))
    expect(await readSupported(root)).toEqual(['0.2.2-rc.1', '0.2.2-rc.5'])
  })
})

describe('human report', () => {
  it('names every package verdict and the decision', () => {
    const text = formatReport(
      analyze({
        baseline,
        tags: { latest: '0.2.3-alpha.2', next: '0.2.3-alpha.2', alpha: '0.2.3-alpha.2' },
        supported: ['0.2.2-rc.5'],
      }),
      { registry: 'https://registry.example' },
    )
    expect(text).toContain('registry: https://registry.example')
    expect(text).toContain('supported: 0.2.2-rc.5')
    expect(text).toContain('@vuact/exact-kit@1.0.0 engines.dsh=0.2.2-rc.5 0.2.3-alpha.2:NO 0.2.2-rc.5:yes')
    expect(text).toContain('decision: adapt 0.2.3-alpha.2 — excluded by @vuact/exact-kit')
  })

  it('says no adaptation is needed without inventing reasons', () => {
    const text = formatReport(analyze({ baseline, tags: { latest: '0.2.2-rc.5', next: '0.2.2-rc.5' } }))
    expect(text).toContain('decision: no adaptation needed')
    expect(text).not.toContain('report-only')
  })
})
