import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as SkillPlugin from '@deepseek-ai/dsh-skill'
import { SKILL_BODY, SKILL_NAME, registerDocsSkill } from '../../src/session-docs/site.js'

/** Registry double whose catalog reflects what was registered. */
function registry(names: string[] = []) {
  const catalog = [...names]
  const registered: unknown[] = []
  return {
    catalog,
    registered,
    register: vi.fn((skill: unknown) => {
      registered.push(skill)
      catalog.push((skill as { name: string }).name)
      return () => undefined
    }),
    list: () => catalog.map((name) => ({ name })),
  }
}

describe('registerDocsSkill', () => {
  it('registers the namespaced skill and hands back its disposer', () => {
    const skills = registry(),
      release = vi.fn()
    skills.register.mockImplementation((skill: unknown) => {
      skills.registered.push(skill)
      skills.catalog.push((skill as { name: string }).name)
      return release
    })
    const result = registerDocsSkill(skills, true)
    expect(result).toMatchObject({ registered: true })
    expect(skills.registered[0]).toMatchObject({ name: SKILL_NAME })
    // The settings switch re-applies this registration, so the disposer must be returned.
    result.dispose?.()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('hides the skill from the model catalog but keeps it loadable', () => {
    const skills = registry()
    registerDocsSkill(skills, true)
    expect(skills.registered[0]).toMatchObject({ invocation: { modelInvocable: false, userInvocable: true } })
  })

  it('uses a neutral description with no usage trigger', () => {
    const skills = registry()
    registerDocsSkill(skills, true)
    const description = (skills.registered[0] as { description: string }).description
    expect(description).not.toMatch(/when|use this|使用场景|当需要/)
    expect(description).toContain('规范')
  })

  it('namespaces the skill name to avoid collisions', () => {
    expect(SKILL_NAME).toBe('dsh-dev-kit-docs')
  })

  it('states the path convention in the body', () => {
    expect(SKILL_BODY).toContain('.dsh/<根会话 ID>/docs/')
    expect(SKILL_BODY).toContain('*.md')
  })

  it('points a subagent at the conversation root instead of its own session', () => {
    // The viewer resolves a tree root on the Host; the Agent can only learn the
    // same answer from the published variable, so the body has to name it.
    expect(SKILL_BODY).toContain('DSH_DEV_KIT_DOCS_SESSION')
    expect(SKILL_BODY).toContain('子代理')
  })

  it('does not require a main document', () => {
    // The viewer lists the directory and opens the first document, so a
    // convention that demanded index.md would describe a file nothing reads.
    expect(SKILL_BODY).not.toContain('index.md')
  })

  it('does nothing when disabled', () => {
    const skills = registry()
    expect(registerDocsSkill(skills, false)).toEqual({ registered: false, reason: 'disabled' })
    expect(skills.register).not.toHaveBeenCalled()
  })

  it('reports an unavailable registry instead of throwing', () => {
    expect(registerDocsSkill(undefined, true)).toEqual({ registered: false, reason: 'unavailable' })
  })

  it('reports a throwing registry', () => {
    const skills = {
      register: vi.fn(() => {
        throw new Error('boom')
      }),
    }
    expect(registerDocsSkill(skills, true)).toEqual({ registered: false, reason: 'boom' })
  })
})

/**
 * The double above only records what was registered, so it cannot observe the
 * registry's own contract: `register()` accepts an entry that `get()` later
 * rejects. These cases run the real registry, where an omitted field is a
 * registration that succeeds and a load that throws.
 */
describe('registerDocsSkill against the real registry', () => {
  async function registry() {
    const ctx = new Context()
    await ctx.plugin(SkillPlugin.default)
    return ctx
  }

  it('loads the registered skill body instead of failing validation', async () => {
    const ctx = await registry()
    try {
      expect(registerDocsSkill(ctx.skills, true)).toMatchObject({ registered: true })
      // `get()` validates the loaded definition; a missing `source` throws here.
      const loaded = await ctx.skills.get(SKILL_NAME)
      expect(loaded?.content).toBe(SKILL_BODY)
      expect(loaded?.invocation).toEqual({ modelInvocable: false, userInvocable: true })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reports a string source on the catalog entry', async () => {
    const ctx = await registry()
    try {
      registerDocsSkill(ctx.skills, true)
      const [summary] = await ctx.skills.list()
      expect(summary?.name).toBe(SKILL_NAME)
      expect(typeof summary?.source).toBe('string')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
