/* Test-only plugin for an isolated DSH Host. It drives real public tools without a model. */
import { createRequire } from 'node:module'
import { mkdir, writeFile, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
const host =
  process.env.DSH_PREVIEW_INSTALL ?? join(tmpdir(), 'dsh-lab-npm-runtime', 'node_modules', '@deepseek-ai', 'dsh')
const req = createRequire(join(host, 'package.json'))
const { SessionId } = await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-session')).href)
const { ToolCallId, createUserMessage, createAssistantMessage } = await import(
  pathToFileURL(req.resolve('@deepseek-ai/dsh-llm')).href
)
export const name = 'dev-kit-preview-fixture'
export const inject = ['sessionController', 'workspaceRegistry', 'agents', 'tools', 'workingDirectory', 'devKit']
const ROOT = '/tmp/dsh-dev-kit-preview-workspace'
const FILE = '/tmp/dsh-dev-kit-preview-result.json'
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}
async function makeRepo(dir, file, content) {
  await mkdir(dir, { recursive: true })
  try {
    await access(join(dir, '.git'))
  } catch {
    git(dir, ['init', '-b', 'main'])
    await writeFile(join(dir, file), content)
    git(dir, ['add', '.'])
    git(dir, [
      '-c',
      'user.name=Dev Kit preview',
      '-c',
      'user.email=preview@invalid.local',
      'commit',
      '-m',
      'Isolated preview fixture',
    ])
  }
}
async function makeWorktree(primary, target, branch) {
  try {
    await access(join(target, '.git'))
  } catch {
    git(primary, ['worktree', 'add', '-b', branch, target])
  }
}
export async function apply(ctx) {
  let cancelled = false
  ctx.effect(() => () => {
    cancelled = true
  })
  // devKit is a declared dependency; no guessed delay or model request is needed.
  await (async () => {
    const home = resolve(process.env.DSH_HOME ?? '')
    const isolated = home.startsWith(resolve(tmpdir())) || /(^|\/)\.dsh-(preview|test)/u.test(home)
    if (!isolated || cancelled)
      throw new Error('fixture only runs in an isolated DSH_HOME (a temp directory or a .dsh-preview/.dsh-test home)')
    await mkdir(ROOT, { recursive: true })
    const primary = join(ROOT, 'frontend'),
      api = join(ROOT, 'api'),
      ui = join(ROOT, 'frontend@ui-fix'),
      test = join(ROOT, 'frontend@ui-test')
    await makeRepo(primary, 'overview.txt', 'Frontend primary checkout\n')
    await makeRepo(api, 'endpoint.txt', 'API primary checkout\n')
    await makeWorktree(primary, ui, 'feat/ui-fix')
    await makeWorktree(primary, test, 'feat/ui-test')
    await writeFile(join(ui, 'ui-only.txt'), 'Only in UI worktree\n')
    await writeFile(join(test, 'test-only.txt'), 'Only in test worktree\n')
    const workspace = await ctx.workspaceRegistry.create(ROOT, 'Dev Kit · 隔离验收工作区')
    const id = SessionId('dev-kit-directory-preview-v6')
    await ctx.sessionController.create({ sessionId: id, workspaceId: workspace.id })
    const resolved = await ctx.sessionController.resolveAgent(id)
    if ('error' in resolved) throw new Error('fixture Agent unavailable')
    const agent = resolved.agent
    async function ensurePreviewChild() {
      const childId = SessionId('dev-kit-api-child-v6')
      if (agent.session.snapshotEvents().some((e) => e.type === 'subagent/catalog' && e.data.childId === childId))
        return
      const handle = await ctx.agents.create({
        sessionId: childId,
        parentAgent: agent,
        meta: { cwd: api, parentSession: id, origin: 'subagent' },
        setup: async (agentCtx) => {
          const native = await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-tool-executor-native')).href)
          await agentCtx.plugin(native)
          const readOnly = await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-tool-fs')).href)
          await agentCtx.plugin(readOnly)
        },
      })
      const child = handle.agent
      ctx.effect(() => () => handle.dispose())
      child.session.append('turn/start', { turn: 1 })
      child.session.append('subagent/descriptor', {
        version: 3,
        mode: 'one-shot',
        provider: 'preview-fixture',
        label: 'API 验收 Agent',
      })
      agent.session.append('subagent/catalog', {
        version: 0,
        childId,
        childCreatedAt: child.session.header.createdAt,
        mode: 'one-shot',
        label: 'API 验收 Agent',
      })
      child.session.append(
        'user/message',
        {
          turn: 1,
          ...createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'text', text: '真实子 Agent 会话的只读工具验收，无模型请求。' }],
          }),
        },
        { surfaceOp: 'append' },
      )
      child.session.append('step/start', { turn: 1, step: 1 })
      const calls = [
        {
          type: 'tool-call',
          id: ToolCallId('preview-child-read'),
          name: 'read',
          arguments: JSON.stringify({ file_path: join(api, 'endpoint.txt') }),
        },
      ]
      child.session.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            source: { kind: 'model', provider: 'preview-fixture', model: 'deterministic' },
            content: calls,
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      const output = await ctx.tools.execute({
        agent: child,
        calls,
        signal: AbortSignal.timeout(20000),
        log: { turn: 1, step: 1 },
      })
      child.session.append('step/end', { turn: 1, step: 1 })
      child.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      if (output.results.some((x) => x.result.isError))
        throw new Error(
          'Child read fixture failed: ' +
            JSON.stringify(output.results.map((x) => x.result.error?.info ?? x.result.content)),
        )
    }
    if (agent.session.snapshotEvents().some((e) => e.type === 'user/message')) {
      await ensurePreviewChild()
      await writeFile(FILE, JSON.stringify({ sessionId: id, workspaceRoot: ROOT, reused: true }))
      return
    }
    const sourceSeq = agent.session.seq
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append(
      'user/message',
      {
        turn: 1,
        ...createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Dev Kit 隔离验收：下面的目录足迹来自宿主真实只读工具执行，无模型请求。' }],
        }),
      },
      { surfaceOp: 'append' },
    )
    let step = 0
    const results = []
    async function call(tool, args) {
      step++
      agent.session.append('step/start', { turn: 1, step })
      const calls = [
        { type: 'tool-call', id: ToolCallId(`preview-${step}`), name: tool, arguments: JSON.stringify(args) },
      ]
      agent.session.append(
        'assistant/message',
        {
          turn: 1,
          step,
          message: createAssistantMessage({
            source: { kind: 'model', provider: 'preview-fixture', model: 'deterministic' },
            content: calls,
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      const output = await ctx.tools.execute({
        agent,
        calls,
        signal: AbortSignal.timeout(20000),
        log: { turn: 1, step },
      })
      agent.session.append('step/end', { turn: 1, step })
      results.push({ tool, success: !output.results.some((x) => x.result.isError) })
      if (output.results.some((x) => x.result.isError)) throw new Error(`fixture tool ${tool} failed`)
    }
    await call('read', { file_path: join(primary, 'overview.txt') })
    await call('working_directory', { cd: ui })
    await call('read', { file_path: join(ui, 'ui-only.txt') })
    await call('bash', { description: 'Read isolated API checkout identity', command: 'pwd', workdir: api })
    await call('read', { file_path: join(api, 'endpoint.txt') })
    await call('working_directory', { cd: test })
    await call('read', { file_path: join(test, 'test-only.txt') })
    await call('working_directory', { cd: ui })
    await call('read', { file_path: join(ui, 'overview.txt') })
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await ensurePreviewChild()
    await writeFile(
      FILE,
      JSON.stringify({
        sessionId: id,
        workspaceRoot: ROOT,
        currentCwd: ctx.workingDirectory.get(agent.session),
        sourceSeq,
        results,
      }),
    )
  })().catch(async (error) => {
    await writeFile(FILE, JSON.stringify({ error: String(error) }))
    ctx.logger.warn('Dev Kit isolated fixture failed; inspect its result file')
  })
}
