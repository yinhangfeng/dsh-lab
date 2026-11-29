import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-skill'

export const GWM_SKILL_PROVIDER = 'dev-kit-gwm'
/**
 * Lower ranks win duplicate names. 300 (`custom`) outranks a user-installed
 * global gwm skill (400/500) but never a project-level skill (100/200).
 */
export const GWM_SKILL_RANK = 300
/** The workspace marker that makes the built-in skill visible to an Agent. */
export const GWM_CONFIG_FILE = '.gwm-config.json'

export interface GwmSkillDoc {
  description: string
  /** Body with the source frontmatter removed. */
  content: string
  /** Directory used as the skill's resource base. */
  directory: string
}

function splitFrontmatter(text: string): { fields: Record<string, string>; body: string } {
  if (!text.startsWith('---')) return { fields: {}, body: text }
  const end = text.indexOf('\n---', 3)
  if (end === -1) return { fields: {}, body: text }
  const fields: Record<string, string> = {}
  for (const line of text.slice(3, end).split('\n')) {
    const colon = line.indexOf(':')
    if (colon === -1) continue
    const key = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    if (key !== '' && value !== '') fields[key] = value
  }
  return { fields, body: text.slice(end + 4).replace(/^(?:\r?\n)+/, '') }
}

/** Read the packaged skill, or `undefined` when it is missing or unreadable. */
export function readGwmSkill(skillDir: string): GwmSkillDoc | undefined {
  try {
    const text = readFileSync(join(skillDir, 'SKILL.md'), 'utf8')
    const { fields, body } = splitFrontmatter(text)
    if (body.trim() === '') return undefined
    return {
      description: fields.description ?? '用内置 gwm 定位仓库、管理任务 worktree 与工作区配置。',
      content: body,
      directory: skillDir,
    }
  } catch {
    return undefined
  }
}

/** Built-in header plus the packaged body; the CLI itself is already on PATH. */
export function builtinSkillContent(doc: GwmSkillDoc, version: string | undefined): string {
  const label = version === undefined ? '内置的 gwm' : `内置的 gwm ${version}`
  return `> 本 skill 由 Dev Kit ${label} 提供。\`gwm\` 已由 Dev Kit 注入 PATH，直接执行即可；不要寻找、安装或切换到全局 gwm。\n\n${doc.content}`
}

export interface GwmSkillDeps {
  /** Whether the built-in source is enabled and resolvable right now. */
  active(): boolean
  doc(): GwmSkillDoc | undefined
  version(): string | undefined
}

/**
 * Register the built-in gwm skill for workspaces that carry `.gwm-config.json`.
 * Discovery is cwd-sensitive: the candidate exists only for those workspaces,
 * and only while the built-in source is the selected one.
 */
export function registerGwmSkillProvider(ctx: Context, deps: GwmSkillDeps): () => void {
  return ctx.skills.registerProvider(() => ({
    name: GWM_SKILL_PROVIDER,
    async list(options) {
      const cwd = options.cwd
      if (!deps.active() || cwd === undefined || !existsSync(join(cwd, GWM_CONFIG_FILE))) return []
      const doc = deps.doc()
      if (doc === undefined) return []
      return [
        {
          name: 'gwm',
          description: doc.description,
          invocation: { modelInvocable: true, userInvocable: false },
          source: 'bundled',
          provider: GWM_SKILL_PROVIDER,
          rank: GWM_SKILL_RANK,
          locator: { kind: 'gwm-skill' },
          resourceBase: { kind: 'directory' as const, path: doc.directory },
        },
      ]
    },
    async get(_candidate, options) {
      const cwd = options.cwd
      if (!deps.active() || cwd === undefined || !existsSync(join(cwd, GWM_CONFIG_FILE))) return undefined
      const doc = deps.doc()
      if (doc === undefined) return undefined
      return {
        name: 'gwm',
        description: doc.description,
        invocation: { modelInvocable: true, userInvocable: false },
        source: 'bundled',
        provider: GWM_SKILL_PROVIDER,
        content: builtinSkillContent(doc, deps.version()),
      }
    },
  }))
}
