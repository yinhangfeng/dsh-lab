import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { render } from '../scripts/host-rows.mjs'
import { HOST_PRESET_ROWS, HOST_ROW_ALLOWLIST } from '../src/host-rows.generated.js'
import { compileTools, flattenRows } from '../src/toolsets.js'

const generated = readFileSync(new URL('../src/host-rows.generated.ts', import.meta.url), 'utf8')

describe('vendored Host preset rows', () => {
  it('keeps the generated table in step with the snapshots', () => {
    // The snapshots are verbatim copies of `@deepseek-ai/dsh-web-app/presets/*.patch.yml`; this is
    // the guard that a Host release reached the table instead of being edited by hand somewhere.
    expect(generated).toBe(render())
  })
  it('never carries a Host expression into a mounted row', () => {
    // `!!js` in the snapshots is either the platform pair, a profile flag, or the Host's own skill
    // root — all three are resolved or dropped by the generator, never passed through.
    expect(JSON.stringify(HOST_PRESET_ROWS)).not.toContain('expression')
    expect(generated).not.toContain('!!js')
  })
  it('mirrors the generation that removed the workflow engine', () => {
    const names = (generation: '0.3' | '0.4', toolset: 'standard' | 'ptc') =>
      new Set(flattenRows(compileTools(toolset, [], 'linux', undefined, generation)).map((row) => row.name))
    const retired = ['@deepseek-ai/dsh-workflow-ptc', '@deepseek-ai/dsh-tool-workflow']
    for (const name of retired) {
      expect(names('0.3', 'standard').has(name)).toBe(true)
      expect(names('0.4', 'standard').has(name)).toBe(false)
    }
    // 0.3 keeps them inside the delegation group; 0.4 has neither the children nor the group.
    const legacy = HOST_PRESET_ROWS['0.3'].standard.find((row) => row.id === 'preset-delegation')
    if (!legacy || !('group' in legacy)) throw new Error('Missing 0.3 delegation group')
    expect(legacy.children.map((row) => row.name)).toEqual(expect.arrayContaining(retired))
    expect(HOST_PRESET_ROWS['0.4'].standard.some((row) => row.id === 'preset-delegation')).toBe(false)
    expect(names('0.4', 'standard').has('@deepseek-ai/dsh-progress-updates')).toBe(true)
    expect(names('0.3', 'standard').has('@deepseek-ai/dsh-progress-updates')).toBe(false)
  })
  it('mounts the runtime inspector in every standard preset and the executor in every PTC one', () => {
    for (const generation of ['0.3', '0.4'] as const) {
      const standard = flattenRows(compileTools('standard', [], 'linux', undefined, generation))
      const ptc = flattenRows(compileTools('ptc', [], 'linux', undefined, generation))
      expect(standard.some((row) => row.name === '@deepseek-ai/dsh-tool-cordis')).toBe(true)
      // PTC swaps the inspector for its executor, exactly as the Host does.
      expect(ptc.some((row) => row.name === '@deepseek-ai/dsh-tool-cordis')).toBe(false)
      expect(ptc.some((row) => row.name === '@deepseek-ai/dsh-tool-registry-ptc')).toBe(true)
      // A standard preset may still ask for the executor.
      const requested = flattenRows(
        compileTools(
          'standard',
          [{ id: 'ptc', component: 'ptc-executor', config: {}, enabled: true }],
          'linux',
          undefined,
          generation,
        ),
      )
      expect(requested.some((row) => row.name === '@deepseek-ai/dsh-tool-registry-ptc')).toBe(true)
    }
  })
  it('turns the terminal pair into one row that renames itself on Windows', () => {
    for (const generation of ['0.3', '0.4'] as const) {
      const posix = flattenRows(compileTools('standard', [], 'linux', undefined, generation))
      const windows = flattenRows(compileTools('standard', [], 'win32', undefined, generation))
      expect(posix.some((row) => row.name === '@deepseek-ai/dsh-tool-bash')).toBe(true)
      expect(posix.some((row) => row.name === '@deepseek-ai/dsh-tool-pwsh')).toBe(false)
      expect(windows.some((row) => row.name === '@deepseek-ai/dsh-tool-pwsh')).toBe(true)
      expect(windows.some((row) => row.name === '@deepseek-ai/dsh-tool-bash')).toBe(false)
    }
  })
  it('keeps the market row off and the profile-manager row on, as the Host composes them', () => {
    for (const generation of ['0.3', '0.4'] as const) {
      const rows = flattenRows(compileTools('standard', [], 'linux', undefined, generation))
      const market = rows.find((row) => row.name === '@deepseek-ai/dsh-plugin-market/tools')
      const manager = rows.find((row) => row.name === '@deepseek-ai/dsh-plugin-manager/tools')
      expect(market?.disabled).toBe(true)
      // The Host disables it outside a profile; this plugin is always one.
      expect(manager?.disabled).toBe(false)
    }
  })
  it('admits only Host-owned rows a stored definition can carry', () => {
    // Readback accepts these ids without a component; a repository author still cannot choose them.
    for (const id of ['preset-progress-updates', 'preset-tool-subagent-control', 'preset-tool-subagent-fork'])
      expect(HOST_ROW_ALLOWLIST[id]).toBeDefined()
    expect(HOST_ROW_ALLOWLIST['preset-agent-instructions']).toBeUndefined()
  })
})
