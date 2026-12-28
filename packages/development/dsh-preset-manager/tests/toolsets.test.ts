import { describe, expect, it } from 'vitest'
import {
  capabilityExpanded,
  compileTools,
  flattenRows,
  parseComponent,
  TOOLSET_BASELINE,
  TOOLSET_BASELINE_0_4,
  toolsetBaseline,
} from '../src/toolsets.js'

describe('controlled toolsets', () => {
  it('mirrors the DSH standard preset and never embeds code', () => {
    const tools = compileTools('standard', [], 'linux')
    // Each baseline carries a fingerprint of its row table, so a changed composition still rebuilds
    // stored versions while the Host stays on the same release line.
    expect(TOOLSET_BASELINE).toMatch(/^0\.3\.0-rc\.1\+[0-9a-f]{8}$/u)
    expect(TOOLSET_BASELINE_0_4).toMatch(/^0\.4\.0-rc\.1\+[0-9a-f]{8}$/u)
    expect(tools.some((tool) => tool.name === '@deepseek-ai/dsh-tool-bash')).toBe(true)
    // The baseline is the standard preset: plan mode, compaction, delegation, schedule and office.
    const leaves = flattenRows(tools)
    for (const name of [
      '@deepseek-ai/dsh-tool-schedule',
      '@deepseek-ai/dsh-plan-mode',
      '@deepseek-ai/dsh-compaction-basic',
      '@deepseek-ai/dsh-tool-subagent',
      '@deepseek-ai/dsh-tool-workflow',
      '@deepseek-ai/dsh-tool-document',
    ])
      expect(leaves.some((row) => row.name === name && !row.disabled)).toBe(true)
    // The Office row is the consumer the Host's own standard preset mounts. `dsh-office-kit` is
    // the provider every profile composition already registers, so a preset that mounts it a
    // second time fails with `service "officeKit" has been registered`.
    expect(leaves.some((row) => row.name === '@deepseek-ai/dsh-office-kit')).toBe(false)
    // No sandbox or code-execution escape hatches ride along with it.
    expect(leaves.some((tool) => /sandbox|code-runner/.test(tool.name))).toBe(false)
    expect(JSON.stringify(tools)).not.toMatch(/__jsExpr|!!js/)
    expect(compileTools('standard', [], 'win32').some((tool) => tool.name === '@deepseek-ai/dsh-tool-pwsh')).toBe(true)
    expect(compileTools('ptc', []).some((tool) => tool.name.endsWith('tool-registry-ptc'))).toBe(true)
  })
  it('compiles the 0.4 composition when the Host dropped the workflow engine', () => {
    const rows = compileTools('standard', [], 'linux', undefined, '0.4')
    const leaves = flattenRows(rows)
    // 0.4 retired both workflow plugins; a preset that still named them failed to activate with
    // `never started`, because the Loader never mounted the row it could not import.
    expect(leaves.some((row) => row.name.includes('workflow'))).toBe(false)
    // …and added the progress-update section ahead of the instruction rows.
    expect(rows[0]?.id).toBe('preset-progress-updates')
    expect(leaves.some((row) => row.name === '@deepseek-ai/dsh-progress-updates')).toBe(true)
    // Everything else the 0.3 baseline mounts is still there, including delegation.
    for (const name of [
      '@deepseek-ai/dsh-tool-schedule',
      '@deepseek-ai/dsh-plan-mode',
      '@deepseek-ai/dsh-compaction-basic',
      '@deepseek-ai/dsh-tool-subagent',
      '@deepseek-ai/dsh-tool-subagent-control',
      '@deepseek-ai/dsh-tool-document',
    ])
      expect(leaves.some((row) => row.name === name && !row.disabled)).toBe(true)
    // The PTC executor is still added for the PTC toolset and nothing becomes repo-configurable.
    const ptc = flattenRows(compileTools('ptc', [], 'linux', undefined, '0.4'))
    expect(ptc.some((row) => row.name === '@deepseek-ai/dsh-tool-registry-ptc')).toBe(true)
    expect(toolsetBaseline('0.3')).toBe(TOOLSET_BASELINE)
    expect(toolsetBaseline('0.4')).toBe(TOOLSET_BASELINE_0_4)
    // Capability comparison runs against the same generation, so delegation is not "new".
    const base = { toolset: 'standard' as const, plugins: [] }
    expect(capabilityExpanded(base, base, '0.4')).toBe(false)
  })
  it('keeps the 0.4 rows equal to the 0.3 rows minus the retired engine plus progress updates', () => {
    // The reported failure was a Loader that could not import a retired package: the row stayed
    // without a fiber and activation reported `never started`. Pinning the exact delta keeps a
    // future row edit from reintroducing a package 0.4 does not publish.
    const packages = (generation: '0.3' | '0.4') =>
      new Set(flattenRows(compileTools('standard', [], 'linux', undefined, generation)).map((row) => row.name))
    const legacy = packages('0.3')
    const current = packages('0.4')
    const retired = ['@deepseek-ai/dsh-workflow-ptc', '@deepseek-ai/dsh-tool-workflow']
    for (const name of retired) {
      expect(legacy.has(name)).toBe(true)
      expect(current.has(name)).toBe(false)
    }
    const added = [...current].filter((name) => !legacy.has(name))
    expect(added).toEqual(['@deepseek-ai/dsh-progress-updates'])
    expect([...legacy].filter((name) => !current.has(name)).sort()).toEqual([...retired].sort())
  })
  it('bounds only known basic component configs', () => {
    expect(parseComponent({ id: 'files', component: 'filesystem', config: { applyPatch: true } })).toEqual({
      id: 'files',
      component: 'filesystem',
      config: { applyPatch: true },
      enabled: true,
    })
    expect(parseComponent({ id: 'clock', component: 'time-context', enabled: false }).enabled).toBe(false)
    for (const value of [
      null,
      [],
      { id: '../x', component: 'jobs' },
      { id: 'x', component: 'https://a' },
      { id: 'x', component: 'jobs', enabled: 'yes' },
      { id: 'x', component: 'jobs', config: { __jsExpr: 'evil()' } },
      { id: 'x', component: 'filesystem', config: { applyPatch: 'true' } },
      { id: 'x', component: 'web', config: { searchTimeoutMs: 60001 } },
      { id: 'x', component: 'jobs', extra: true },
    ])
      expect(() => parseComponent(value)).toThrow()
    expect(
      parseComponent({ id: 'web', component: 'web', config: { searchTimeoutMs: 1000, fetch: false } }).config,
    ).toEqual({ searchTimeoutMs: 1000, fetch: false })
  })
  it('requires confirmation for executable expansion, not prompt/budget changes', () => {
    const base = { toolset: 'standard' as const, plugins: [] }
    expect(capabilityExpanded(base, { toolset: 'ptc', plugins: [] })).toBe(true)
    expect(
      capabilityExpanded(base, {
        ...base,
        plugins: [parseComponent({ id: 'files', component: 'filesystem', config: { applyPatch: true } })],
      }),
    ).toBe(true)
    expect(
      capabilityExpanded(base, {
        ...base,
        plugins: [parseComponent({ id: 'web', component: 'web', config: { fetch: false, searchTimeoutMs: 3000 } })],
      }),
    ).toBe(false)
    const disabled = { ...base, plugins: [parseComponent({ id: 'terminal', component: 'terminal', enabled: false })] }
    expect(capabilityExpanded(disabled, base)).toBe(true)
    const terminal = flattenRows(compileTools('standard', disabled.plugins)).find(
      (tool) => tool.key === 'preset-terminal',
    )
    expect(terminal?.disabled).toBe(true)
    expect(capabilityExpanded(base, base)).toBe(false)
  })
})
