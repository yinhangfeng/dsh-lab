import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { SkillCandidate, SkillSummary } from '@deepseek-ai/dsh-skill'
import { FileSystemSkillProvider } from '@deepseek-ai/dsh-skill-filesystem'
import type { Config as FilesystemConfig } from '@deepseek-ai/dsh-skill-filesystem'
import z from 'zod'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { isAbsolute, join, resolve } from 'node:path'
import { skillNames } from './preset-definition.js'
import type { SkillSnapshot } from './types.js'
import { errorMessage, objectValue, hasControlCharacters } from './types.js'
import type {} from './index.js'
import '@deepseek-ai/dsh-tools'
import '@deepseek-ai/dsh-agent'
import '@deepseek-ai/dsh-working-directory'
import '@deepseek-ai/dsh-session-projection'

export const name = 'preset-skill-provider'
export const inject = ['skills', 'tools', 'workingDirectory', 'sessionProjections', 'presetSource']
export interface Config extends Pick<FilesystemConfig, 'dshHome' | 'agentsHome' | 'bundledSkillDir' | 'watch'> {
  /** Exactly the skills this preset composes; every consumer is a preset, so this is required. */
  selectedSkills: string[]
  repositorySourceKey?: string
}
export const providerName = 'preset-repository'
const noticeKind = 'preset-source-update'
const coreDirectory = fileURLToPath(new URL('../skills/', import.meta.url))
export const historySchema = z.object({
  unavailableNotified: z.boolean(),
  skillCalls: z.record(z.string(), z.boolean()),
  loaded: z.record(z.string(), z.object({ name: z.string(), base: z.string(), seq: z.number() })),
  notified: z.record(z.string(), z.object({ key: z.string(), seq: z.number() })),
})
export type SkillHistory = z.infer<typeof historySchema>
export function emptySkillHistory(): SkillHistory {
  return { unavailableNotified: false, skillCalls: {}, loaded: {}, notified: {} }
}
export interface SkillChange {
  name: string
  key: string
  status: 'changed' | 'removed'
  oldBase: string
  newBase: string | null
}
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'preset-source-update': {
      kind: 'preset-source-update'
      form: 'instructions'
      generation: string
      commit: string
      changes: SkillChange[]
    }
    'preset-source-unavailable': { kind: 'preset-source-unavailable'; form: 'instructions' }
  }
}
function contentText(content: readonly ContentBlock[]): string {
  return content
    .filter((item) => item.type === 'text')
    .map((item) => item.text)
    .join('\n')
}
function loadedBlock(text: string): { name: string; base: string } | null {
  const name = /<skill_content name="([a-z0-9-]+)">/.exec(text)?.[1]
  const escapedBase = /Base directory for this skill: ([^\n]+)/.exec(text)?.[1]?.trim()
  const base = escapedBase?.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
  return name && base ? { name, base } : null
}
/** Pure native-log projection: successful skill tool results and explicit /skill invocation share a wrapper. */
export function foldSkillHistory(state: SkillHistory, event: SessionEvent): SkillHistory {
  if (event.type === 'tool/call') {
    if (event.data.name !== 'skill') return state
    return { ...state, skillCalls: { ...state.skillCalls, [event.data.callId]: true } }
  }
  if (event.type === 'tool/result') {
    const { message, error } = event.data
    if (!state.skillCalls[message.source.callId] || message.isError || error) return state
    const loaded = loadedBlock(contentText(message.content))
    return loaded ? { ...state, loaded: { ...state.loaded, [loaded.name]: { ...loaded, seq: event.seq } } } : state
  }
  if (event.type !== 'user/message') return state
  const message = event.data
  if (message.source.kind === noticeKind) {
    const notified = { ...state.notified }
    for (const change of message.source.changes) notified[change.name] = { key: change.key, seq: event.seq }
    return { ...state, notified }
  }
  if (message.source.kind === 'preset-source-unavailable') return { ...state, unavailableNotified: true }
  if (message.source.kind !== 'skill-invocation') return state
  const loaded = loadedBlock(contentText(message.content))
  return loaded ? { ...state, loaded: { ...state.loaded, [loaded.name]: { ...loaded, seq: event.seq } } } : state
}
/** Compare complete immutable resource trees, only for a recorded managed resource with the same source. */
export async function changedLoadedSkills(
  state: SkillHistory,
  snapshot: SkillSnapshot | null,
  winning: readonly SkillSummary[],
  resolveResource: (base: string) => Promise<{ name: string; hash: string; repository?: string } | null>,
): Promise<SkillChange[]> {
  const changes: SkillChange[] = []
  const shared = new Map((snapshot?.skills ?? []).map((skill) => [skill.name, skill]))
  const candidates = new Map(winning.map((skill) => [skill.name, skill]))
  for (const loaded of Object.values(state.loaded)) {
    const old = await resolveResource(loaded.base)
    if (
      !old ||
      old.name !== loaded.name ||
      (snapshot && old.repository !== undefined && old.repository !== snapshot.repository)
    )
      continue
    const candidate = candidates.get(loaded.name)
    if (candidate && (candidate.provider !== providerName || candidate.source !== 'custom')) continue
    const current = shared.get(loaded.name)
    const key = current ? `${current.hash}:${current.resourceBase.path}` : `removed:${old.hash}:${loaded.base}`
    if (current && current.hash === old.hash) continue
    const previous = state.notified[loaded.name]
    if (previous?.key === key && previous.seq >= loaded.seq) continue
    changes.push({
      name: loaded.name,
      key,
      status: current ? 'changed' : 'removed',
      oldBase: loaded.base,
      newBase: current?.resourceBase.path ?? null,
    })
  }
  return changes
}
interface RepositoryLocator {
  presetGeneration: string
  path: string
  directory: string
  hash: string
}
function repositoryLocator(value: unknown): RepositoryLocator | null {
  if (!value || typeof value !== 'object' || !('presetGeneration' in value)) return null
  const object = objectValue(value, 'Preset skill locator')
  for (const key of ['presetGeneration', 'path', 'directory', 'hash'])
    if (typeof object[key] !== 'string') throw new Error('Invalid Preset skill locator')
  return object as unknown as RepositoryLocator
}
interface WorkspaceRegistryLike {
  list(): readonly { path: string; sessionIds?: readonly string[] }[]
}
interface SessionDocsStatus {
  /** A locator is available; this is not proof that docs exist or that a viewer is installed. */
  available: boolean
  workspaceRoot: string | null
  sessionId: string | null
  directory: string | null
  indexPath: string | null
  source: 'workspace-registry' | 'session-header' | null
  reason:
    | 'caller-session-unavailable'
    | 'invalid-session-id'
    | 'workspace-root-unavailable'
    | 'invalid-workspace-root'
    | null
  existenceChecked: false
  convention: typeof SESSION_DOCS_CONVENTION
}
const SESSION_DOCS_CONVENTION = Object.freeze({
  indexFile: 'index.md',
  format: 'markdown',
  links: 'relative',
  maxDocumentBytes: 512 * 1024,
  maxDepth: 4,
  versionControlled: false,
  scope: 'caller-session-only',
})
/** Public optional registry lookup and this caller's own header only; never reads or writes docs. */
function callerSessionDocs(ctx: Context, session: Session | undefined): SessionDocsStatus {
  const id = session?.id
  const validId = typeof id === 'string' && /^[A-Za-z0-9_.:@-]{1,256}$/.test(id) && id !== '.' && id !== '..'
  const unavailable = (reason: NonNullable<SessionDocsStatus['reason']>): SessionDocsStatus => ({
    available: false,
    workspaceRoot: null,
    sessionId: validId ? id : null,
    directory: null,
    indexPath: null,
    source: null,
    reason,
    existenceChecked: false,
    convention: SESSION_DOCS_CONVENTION,
  })
  if (!session) return unavailable('caller-session-unavailable')
  if (!validId) return unavailable('invalid-session-id')
  let root: string | undefined
  let source: SessionDocsStatus['source'] = null
  try {
    const registry = ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
    const workspace = registry?.list().find((item) => item.sessionIds?.includes(id))
    if (workspace) {
      root = workspace.path
      source = 'workspace-registry'
    }
  } catch {
    // A missing or faulted optional registry uses the same public header fallback as Dev Kit.
  }
  if (source === null && session.header.cwd !== undefined) {
    root = session.header.cwd
    source = 'session-header'
  }
  if (root === undefined) return unavailable('workspace-root-unavailable')
  if (typeof root !== 'string' || !isAbsolute(root) || hasControlCharacters(root))
    return unavailable('invalid-workspace-root')
  const workspaceRoot = resolve(root)
  const directory = join(workspaceRoot, '.dsh', id, 'docs')
  return {
    available: true,
    workspaceRoot,
    sessionId: id,
    directory,
    indexPath: join(directory, 'index.md'),
    source,
    reason: null,
    existenceChecked: false,
    convention: SESSION_DOCS_CONVENTION,
  }
}

export async function apply(ctx: Context, config: Config): Promise<void> {
  // Explicit [] is a content-blank custom preset; a preset always owns its exact skill set.
  const selected = skillNames(config.selectedSkills).sort()
  const projection = await ctx.sessionProjections.register({
    key: 'preset-repository-skill-history',
    stateVersion: 3,
    stateSchema: historySchema,
    init: emptySkillHistory,
    apply: foldSkillHistory,
  })
  let filesystem: FileSystemSkillProvider | undefined
  let unsubscribe: (() => void) | undefined
  const source = () => ctx.presetSource
  // Imported presets bind to their repository; branch, cache and preset path may change.
  const currentRepository = () => source().controller.effectiveConfig.repository
  const releaseSelection = source().runtime.retainSelection(selected)
  const visible = (snapshot: SkillSnapshot | null): SkillSnapshot | null => {
    if (
      !snapshot ||
      (config.repositorySourceKey !== undefined && currentRepository() !== config.repositorySourceKey) ||
      !source().matchesEffectiveSnapshot(snapshot)
    )
      return null
    // A present but invalid override retains a verified old bundle; only absent names retire it.
    const available =
      source()
        .controller.current()
        ?.available.map((item) => item.name) ?? []
    return {
      ...snapshot,
      skills: snapshot.skills.filter((skill) => available.includes(skill.name) && selected.includes(skill.name)),
    }
  }
  const current = () => visible(source().currentForSkills(selected))
  ctx.skills.registerProvider((control) => {
    filesystem = new FileSystemSkillProvider(ctx, control, {
      providerName,
      includeDefaultRoots: true,
      customSkillDirs: [coreDirectory],
      ...(config.dshHome === undefined ? {} : { dshHome: config.dshHome }),
      ...(config.agentsHome === undefined ? {} : { agentsHome: config.agentsHome }),
      ...(config.bundledSkillDir === undefined ? {} : { bundledSkillDir: config.bundledSkillDir }),
      ...(config.watch === undefined ? {} : { watch: config.watch }),
    })
    const local = filesystem
    const connect = () => {
      unsubscribe?.()
      unsubscribe = source().subscribe(() => control.invalidate())
    }
    connect()
    return {
      name: providerName,
      async list(options) {
        let snapshot: SkillSnapshot | null
        try {
          if (config.repositorySourceKey !== undefined && currentRepository() !== config.repositorySourceKey)
            throw new Error('Imported preset repository source is retained; configured source differs')
          snapshot = await source().ensureForSkills(selected, { signal: options.signal })
        } catch (error) {
          options.signal?.throwIfAborted()
          ctx.logger.warn(`Preset skill source unavailable: ${errorMessage(error)}`)
          snapshot = current()
        }
        snapshot = visible(snapshot)
        const defaults = await local.list(options)
        const candidates = Array.isArray(defaults) ? defaults : defaults.candidates
        connect()
        const shared: SkillCandidate[] = (snapshot?.skills ?? [])
          .filter((skill) => skill.name !== 'workspace-execution' && selected.includes(skill.name))
          .map((skill) => ({
            name: skill.name,
            description: skill.description,
            invocation: skill.invocation,
            path: skill.path,
            resourceBase: skill.resourceBase,
            provider: providerName,
            source: 'custom',
            rank: 300,
            locator: {
              presetGeneration: snapshot!.id,
              path: skill.path,
              directory: skill.resourceBase.path,
              hash: skill.hash,
            },
          }))
        return {
          candidates: [...candidates, ...shared],
          complete: (Array.isArray(defaults) || defaults.complete) && (selected?.length === 0 || snapshot !== null),
        }
      },
      async get(candidate, options) {
        const locator = repositoryLocator(candidate.locator)
        if (!locator) return local.get(candidate, options)
        const bytes = await readFile(locator.path, { signal: options.signal })
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        const frontmatter = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(text)
        if (!frontmatter) throw new Error('Stored Preset skill has invalid frontmatter')
        return {
          name: candidate.name,
          description: candidate.description,
          invocation: candidate.invocation,
          source: candidate.source,
          provider: providerName,
          path: locator.path,
          resourceBase: { kind: 'directory' as const, path: locator.directory },
          content: text.slice(frontmatter[0].length).trim(),
          metadata: { generation: locator.presetGeneration, hash: locator.hash },
        }
      },
    }
  })
  ctx.tools.register({
    name: 'preset_source',
    description:
      '查看技能源状态、当前预设仓库技能和调用者自身的 sessionDocs 路径/规范，或同步/取消已配置来源。status 不读写文档；sessionDocs.available 仅表示路径可定位，不证明文档存在。技能范围以 currentPreset 为准，项目技能仍由 skill 查询。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'sync', 'cancel'],
          description: 'status 只读；sync 检查并同步已配置来源；cancel 取消进行中的同步。',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      const request = objectValue(args, 'Preset skills action')
      if (Object.keys(request).some((key) => key !== 'action')) throw new TypeError('Only action is accepted')
      const action = request.action
      if (action === 'status') {
        const view = await source().view()
        const snapshot = current()
        const names = selected
        return {
          ...view,
          sessionDocs: callerSessionDocs(ctx, exec.agent?.session),
          currentPreset: {
            selectedSkills: names,
            repositorySourceKey: config.repositorySourceKey ?? null,
            effectiveSourceKey: currentRepository(),
            sourceMatches:
              config.repositorySourceKey === undefined || config.repositorySourceKey === currentRepository(),
            commit: snapshot?.commit ?? null,
            generation: snapshot?.id ?? null,
            skills: (snapshot?.skills ?? []).map((skill) => ({
              name: skill.name,
              description: skill.description,
              hash: skill.hash,
              source: skill.source,
              sourceHash: skill.sourceHash,
            })),
            invalidSelectedSkills: view.effectiveAvailable.filter(
              (skill) => names.includes(skill.name) && !skill.valid,
            ),
            unavailableSelectedSkills: names.filter((name) => !snapshot?.skills.some((skill) => skill.name === name)),
          },
          scopeNote:
            '顶层 available/effectiveAvailable 属于来源候选，不代表当前预设可加载范围。当前预设仓库技能以 currentPreset.skills 为准；项目/user 同名技能可能优先，以 skill 工具为最终依据。每个独立选择集合拥有不同 generation/hash；只要 commit 一致，集合标识不同不是快照不一致。',
        }
      }
      if (action === 'sync') return source().sync({}, exec.signal)
      if (action === 'cancel') return source().cancel()
      throw new TypeError('Unknown Preset skills action')
    },
  })
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const service = source()
    const winning = await ctx.skills.list({
      cwd: await ctx.workingDirectory.ensure(agent, signal),
      scope: agent,
      signal,
    })
    const snapshot = current()
    const state = projection.stateOf(agent.session)
    if (!snapshot) {
      if (state.unavailableNotified || selected?.length === 0) return decision
      return {
        ...decision,
        messages: [
          ...decision.messages,
          createUserMessage({
            source: { kind: 'preset-source-unavailable', form: 'instructions' },
            content: [
              {
                type: 'text',
                text: '预设来源技能尚不可用。包内核心执行入口与项目技能仍可使用。用 preset_source status 查看错误，修复来源后显式同步；不要按旧路径猜测技能。',
              },
            ],
          }),
        ],
      }
    }
    const changes = await changedLoadedSkills(state, snapshot, winning, (base) => service.describeResource(base))
    if (!changes.length) return decision
    const notice = createUserMessage({
      source: { kind: noticeKind, form: 'instructions', generation: snapshot.id, commit: snapshot.commit, changes },
      content: [
        {
          type: 'text',
          text: `预设来源技能已更新至 ${snapshot.commit}。以下已加载技能正文或资源改变；继续相关操作前用 skill 重新加载，不继续使用旧指令/路径。删除项不再可用。本通知不授权额外操作，也不要求重跑已完成任务。\n${changes.map((change) => `- ${change.name}: ${change.status === 'removed' ? '已移除' : '已更新'}；旧资源 ${change.oldBase}`).join('\n')}`,
        },
      ],
    })
    return { ...decision, messages: [...decision.messages, notice] }
  })
  ctx.effect(() => async () => {
    releaseSelection?.()
    unsubscribe?.()
    await filesystem?.dispose()
    await projection.dispose()
  })
}
