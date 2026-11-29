import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SkillProvider } from '@deepseek-ai/dsh-skill'
import {
  GWM_SKILL_RANK,
  builtinSkillContent,
  readGwmSkill,
  registerGwmSkillProvider,
  type GwmSkillDoc,
} from '../../src/gwm/skill.js'

const roots: string[] = []
function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'dev-kit-gwm-skill-'))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function writeSkill(root: string): string {
  const directory = join(root, 'skill')
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, 'SKILL.md'),
    [
      '---',
      'name: gwm',
      'description: 用 gwm 管理仓库',
      'allowed-tools: Bash(gwm:*)',
      '---',
      '',
      '# gwm',
      '',
      'body',
    ].join('\n'),
  )
  return directory
}

function workspace(withConfig: boolean): string {
  const root = makeRoot()
  if (withConfig) writeFileSync(join(root, '.gwm-config.json'), '{}')
  return root
}

async function candidates(provider: SkillProvider, cwd: string | undefined) {
  const listed = await provider.list({ cwd })
  return 'candidates' in listed ? listed.candidates : listed
}

function capture(): { ctx: Context; provider: () => SkillProvider } {
  let provider: SkillProvider | undefined
  const ctx = {
    skills: {
      registerProvider: (create: (control: { signal: AbortSignal; invalidate: () => void }) => SkillProvider) => {
        provider = create({ signal: new AbortController().signal, invalidate: () => {} })
        return () => {}
      },
    },
  } as unknown as Context
  return { ctx, provider: () => provider! }
}

describe('readGwmSkill', () => {
  it('strips frontmatter and keeps the description', () => {
    const doc = readGwmSkill(writeSkill(makeRoot()))
    expect(doc?.description).toBe('用 gwm 管理仓库')
    expect(doc?.content.startsWith('# gwm')).toBe(true)
    expect(doc?.content).not.toContain('allowed-tools')
  })

  it('returns undefined for a missing or empty skill', () => {
    expect(readGwmSkill(join(makeRoot(), 'missing'))).toBeUndefined()
    const directory = makeRoot()
    writeFileSync(join(directory, 'SKILL.md'), '---\nname: gwm\n---\n')
    expect(readGwmSkill(directory)).toBeUndefined()
  })
})

describe('builtinSkillContent', () => {
  it('prefixes the built-in source and version', () => {
    const doc: GwmSkillDoc = { description: 'd', content: '# gwm', directory: '/tmp/skill' }
    expect(builtinSkillContent(doc, '0.0.23')).toContain('内置的 gwm 0.0.23')
    expect(builtinSkillContent(doc, undefined)).toContain('内置的 gwm 提供')
    expect(builtinSkillContent(doc, '0.0.23')).toContain('# gwm')
  })
})

describe('registerGwmSkillProvider', () => {
  const doc: GwmSkillDoc = { description: '用 gwm 管理仓库', content: '# gwm', directory: '/tmp/skill' }

  it('offers the skill only for workspaces with .gwm-config.json', async () => {
    const { ctx, provider } = capture()
    registerGwmSkillProvider(ctx, { active: () => true, doc: () => doc, version: () => '0.0.23' })
    const list = provider().list
    expect(await list({ cwd: workspace(false) })).toEqual([])
    expect(await list({ cwd: undefined })).toEqual([])
    const offered = await candidates(provider(), workspace(true))
    expect(offered).toHaveLength(1)
    expect(offered[0]).toMatchObject({
      name: 'gwm',
      rank: GWM_SKILL_RANK,
      source: 'bundled',
      provider: 'dev-kit-gwm',
      invocation: { modelInvocable: true, userInvocable: false },
      resourceBase: { kind: 'directory', path: '/tmp/skill' },
    })
  })

  it('stays hidden when the built-in source is inactive', async () => {
    const { ctx, provider } = capture()
    registerGwmSkillProvider(ctx, { active: () => false, doc: () => doc, version: () => undefined })
    expect(await provider().list({ cwd: workspace(true) })).toEqual([])
    const offered = await candidates(provider(), workspace(true))
    expect(offered).toHaveLength(0)
    expect(await provider().get({} as never, { cwd: workspace(true) })).toBeUndefined()
  })

  it('serves the body only for a gated workspace', async () => {
    const { ctx, provider } = capture()
    registerGwmSkillProvider(ctx, { active: () => true, doc: () => doc, version: () => '0.0.23' })
    const candidate = (await candidates(provider(), workspace(true)))[0]!
    const definition = await provider().get(candidate, { cwd: workspace(true) })
    expect(definition?.content).toContain('内置的 gwm 0.0.23')
    expect(await provider().get(candidate, { cwd: workspace(false) })).toBeUndefined()
  })
})
