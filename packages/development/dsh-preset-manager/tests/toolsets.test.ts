import { describe, expect, it } from 'vitest'
import { capabilityExpanded, compileTools, flattenRows, parseComponent, TOOLSET_BASELINE } from '../src/toolsets.js'

describe('controlled toolsets', () => {
  it('mirrors the DSH standard preset and never embeds code', () => {
    const tools = compileTools('standard', [], 'linux')
    expect(TOOLSET_BASELINE).toBe('0.3.0-rc.1')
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
