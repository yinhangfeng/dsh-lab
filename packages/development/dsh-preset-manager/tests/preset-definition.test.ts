import { describe, expect, it, vi } from 'vitest'
import {
  compilePreset,
  definitionHash,
  parseCatalog,
  parsePresetSpec,
  promptPath,
  repositoryRuntimeId,
  skillNames,
  text,
  validateSkills,
} from '../src/preset-definition.js'
import { parseCompiledDefinition, parseVariants } from '../src/preset-definition.js'
import type { PresetCatalogInput } from '../src/preset-definition.js'
const entry = { id: 'dev', name: '开发', prompt: 'Develop', toolset: 'standard', skills: ['one'] }
function input(presets: unknown[]): PresetCatalogInput {
  return {
    sourceKey: 'repo',
    commit: 'a',
    manifest: { schemaVersion: 1, presets },
    availableSkills: ['one'],
    readPrompt: async () => 'Prompt',
  }
}

describe('retired OPS PTC combination', () => {
  it('accepts a stored variants object that still names it and drops the key', () => {
    // Records written while the OPS PTC combination existed carry a third key; they must keep
    // loading, and the key disappears so the next publish retires its runtime.
    expect(parseVariants({ standard: true, ptc: false, opsPtc: true })).toEqual({ standard: true, ptc: false })
    expect(parseVariants({ standard: false, ptc: true, opsPtc: false })).toEqual({ standard: false, ptc: true })
    expect(() => parseVariants({ standard: false, ptc: false, opsPtc: true })).toThrow('At least one toolset variant')
    expect(() => parseVariants({ standard: true, ptc: false, opsPtc: 'yes' })).toThrow('Invalid toolset variants')
  })
})

describe('compiled composition', () => {
  it('keeps the standard plan, compaction and delegation groups as validated data', () => {
    const compiled = compilePreset(
      {
        id: 'probe',
        name: 'Probe',
        description: '',
        prompt: 'Do the work.',
        toolset: 'standard',
        skills: ['one'],
        plugins: [],
      },
      'preset-probe',
    )
    const groups = compiled.plugins.filter((row) => 'group' in row)
    expect(groups.map((row) => row.id)).toEqual(['preset-planning', 'preset-compaction', 'preset-delegation'])
    const planning = groups[0]
    if (!planning || !('group' in planning)) throw new Error('Missing planning group')
    expect(planning.isolate).toEqual({ planMode: true })
    expect(planning.config.map((row) => row.name)).toEqual(['@deepseek-ai/dsh-plan-mode'])
    // The guidance text is DSH's own, so plan mode behaves the same in every preset.
    expect(String(planning.config[0]?.config?.section)).toMatch(/^You are in plan mode\./)
    // Round-tripping through the store validator keeps the children intact.
    expect(parseCompiledDefinition(compiled).plugins.filter((row) => 'group' in row)).toHaveLength(3)
  })
  it('compiles and re-reads the 0.4 rows, including the fixed progress-update row', () => {
    const spec = {
      id: 'probe',
      name: 'Probe',
      description: '',
      prompt: 'Do the work.',
      toolset: 'standard' as const,
      skills: ['one'],
      plugins: [],
    }
    const compiled = compilePreset(spec, 'preset-probe', undefined, undefined, '0.4')
    // `preset-progress-updates` and the subagent rows are not components: they must still survive
    // the store validator, which only accepts component rows and the Host-owned rows.
    const parsed = parseCompiledDefinition(compiled)
    expect(parsed.plugins[1]?.id).toBe('preset-progress-updates')
    expect(parsed.plugins[1]?.name).toBe('@deepseek-ai/dsh-progress-updates')
    // 0.4 lifted the delegation children to the top level and dropped the workflow ones, so the
    // subagent rows must read back where the Host now declares them.
    const names = parsed.plugins.map((row) => row.name)
    expect(names).toContain('@deepseek-ai/dsh-tool-subagent')
    expect(names).not.toContain('@deepseek-ai/dsh-tool-workflow')
    expect(parsed.plugins.some((row) => 'group' in row && row.id === 'preset-delegation')).toBe(false)
    // The 0.3 composition keeps them, so the same spec still compiles for an older Host.
    const legacy = parseCompiledDefinition(compilePreset(spec, 'preset-probe'))
    expect(legacy.plugins.some((row) => row.id === 'preset-progress-updates')).toBe(false)
    const delegation = legacy.plugins.find((row) => row.id === 'preset-delegation')
    if (!delegation || !('group' in delegation)) throw new Error('Missing delegation group')
    expect(delegation.config.map((row) => row.name)).toContain('@deepseek-ai/dsh-tool-workflow')
  })
})
describe('data-only preset definitions', () => {
  it('resolves prompt at same source commit and compiles native selectedSkills', async () => {
    const readPrompt = vi.fn(async () => 'Source prompt')
    const catalog = await parseCatalog({
      ...input([{ ...entry, prompt: undefined, promptFile: 'dsh/prompt.md' }]),
      readPrompt,
    })
    const spec = catalog.candidates[0]?.spec
    expect(spec?.prompt).toBe('Source prompt')
    expect(readPrompt).toHaveBeenCalledWith('dsh/prompt.md')
    expect(spec).toBeDefined()
    if (!spec) throw new Error('Missing fixture')
    const compiled = compilePreset(spec, 'owned')
    expect(compiled.plugins[0]?.config).toEqual({ prefix: 'Source prompt' })
    expect(compiled.plugins.at(-1)?.config).toEqual({ selectedSkills: ['one'] })
    expect(compilePreset(spec, repositoryRuntimeId('R1', 'dev'), undefined, 'R1').plugins.at(-1)?.config).toEqual({
      selectedSkills: ['one'],
      repositorySourceKey: 'R1',
    })
    expect(definitionHash(spec)).toHaveLength(64)
    expect(repositoryRuntimeId('repo', 'dev')).not.toBe(repositoryRuntimeId('other', 'dev'))
  })
  it('isolates invalid candidates and duplicate ids instead of blocking valid entries', async () => {
    const catalog = await parseCatalog(
      input([
        entry,
        { ...entry, id: 'missing', skills: ['absent'] },
        { ...entry, id: 'bad', promptFile: '../secret' },
        { ...entry, id: 'dup' },
        { ...entry, id: 'dup' },
        { id: 'Bad/id' },
        null,
      ]),
    )
    expect(catalog.candidates.filter((item) => item.valid)).toHaveLength(1)
    expect(catalog.candidates[1]?.error).toContain('Missing repository skills')
    expect(catalog.candidates.filter((item) => item.id === 'dup').every((item) => !item.valid)).toBe(true)
  })
  it('distinguishes missing and corrupt manifests and respects source validation errors', async () => {
    expect((await parseCatalog({ ...input([]), manifest: null })).candidates).toEqual([])
    for (const manifest of [
      { schemaVersion: 2, presets: [] },
      { schemaVersion: 1, presets: [], code: 'evil' },
      '!!js',
      [],
    ])
      expect((await parseCatalog({ ...input([]), manifest })).error).toBeDefined()
    expect((await parseCatalog({ ...input([entry]), error: 'corrupt' })).error).toBe('corrupt')
    expect((await parseCatalog({ ...input([entry]), entryErrors: { '0': 'invalid blob' } })).candidates[0]?.error).toBe(
      'invalid blob',
    )
    expect(
      (await parseCatalog(input([{ ...entry, prompt: undefined, promptFile: '../bad' }]))).candidates[0]?.error,
    ).toContain('Unsafe')
    expect((await parseCatalog(input([{ ...entry, prompt: undefined }]))).candidates[0]?.error).toContain('exactly one')
  })
  it('rejects arbitrary executable/URL/npm configs and oversized unsafe content', () => {
    for (const value of [
      { ...entry, __jsExpr: 'run()' },
      { ...entry, toolset: 'arbitrary' },
      { ...entry, plugins: 'npm' },
      { ...entry, plugins: [{ id: 'code', component: 'file:///evil' }] },
      {
        ...entry,
        plugins: [
          { id: 'f', component: 'jobs' },
          { id: 'f', component: 'web' },
        ],
      },
      {
        ...entry,
        plugins: [
          { id: 'f', component: 'jobs' },
          { id: 'g', component: 'jobs' },
        ],
      },
    ])
      expect(() => parsePresetSpec(value)).toThrow()
    for (const path of ['/a', 'a/../b', 'a\\b', 'https://a', 'a%20b', 'a?b', 'a//b', './a'])
      expect(() => promptPath(path)).toThrow()
    expect(() => text('\ud800', 'text', 10)).toThrow()
    expect(() => text('\0', 'text', 10)).toThrow()
    expect(() => text('long', 'text', 1)).toThrow()
    expect(() => skillNames(['one', 'one'])).toThrow()
    expect(() => skillNames('one')).toThrow()
    expect(() => validateSkills(['absent'], ['one'])).toThrow()
    expect(parsePresetSpec(entry).description).toBe('')
  })
})
