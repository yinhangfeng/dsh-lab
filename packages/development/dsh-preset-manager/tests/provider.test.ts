import { describe, expect, it, vi, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import * as AgentPlugin from '@deepseek-ai/dsh-agent'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import * as PromptPlugin from '@deepseek-ai/dsh-system-prompt'
import * as ToolsPlugin from '@deepseek-ai/dsh-tools'
import * as SkillPlugin from '@deepseek-ai/dsh-skill'
import * as ProjectionPlugin from '@deepseek-ai/dsh-session-projection'
import * as PresetPlugin from '@deepseek-ai/dsh-agent-preset-registry'
import * as DirectoryPlugin from '@deepseek-ai/dsh-working-directory'
import * as NativePlugin from '@deepseek-ai/dsh-tool-executor-native'
import * as SkillTool from '@deepseek-ai/dsh-tool-skill'
import * as FileSystem from '@deepseek-ai/dsh-fs-local'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import {
  checkSessionLog,
  SessionId,
  SessionLogOffset,
  SESSION_FORMAT_VERSION,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import { ToolCallId, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import * as provider from '../src/provider.js'
import { PresetSourceService } from '../src/index.js'
import { normalizeConfig } from '../src/config.js'
import { RepositoryCache } from '../src/repository-cache.js'
import { cacheFixture, skillText } from './helpers/cache-fixture.js'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

async function nativeFixture(existing?: Awaited<ReturnType<typeof cacheFixture>>) {
  const f = existing ?? (await cacheFixture())
  if (!existing) {
    await f.put('skills/review/SKILL.md', skillText('review', 'Review body'))
    await f.commit('review skill')
  }
  const ctx = new Context()
  const cwd = join(f.root, 'workspace'),
    dshHome = join(f.root, 'isolated-dsh'),
    agentsHome = join(f.root, 'isolated-agents')
  await Promise.all([cwd, dshHome, agentsHome].map((path) => mkdir(path, { recursive: true })))
  // Mark the workspace as its own project root. The skill provider resolves the project root
  // by walking up to the first ancestor holding `.git`, and this fixture lives under the
  // system temp directory: any unrelated process that leaves a `.git` in that directory would
  // otherwise be adopted as the project root, moving the project skill roots out of the
  // workspace and making these assertions depend on machine state rather than on the code.
  await mkdir(join(cwd, '.git'), { recursive: true })
  ctx.baseUrl = pathToFileURL(join(f.root, 'configuration.json')).href
  await ctx.plugin(Loader)
  await ctx.plugin(ProjectionPlugin.default)
  await ctx.plugin(AgentPlugin.default)
  await ctx.plugin(PromptPlugin.default)
  await ctx.plugin(ToolsPlugin.default)
  await ctx.plugin(FileSystem.default, { cwd })
  await ctx.plugin(DirectoryPlugin.default, { defaultDirectory: cwd })
  await ctx.plugin(SkillPlugin.default)
  await ctx.plugin(PresetPlugin.default, { default: 'standard' })
  await ctx.plugin(NativePlugin)
  let service: PresetSourceService | undefined
  await ctx.plugin({
    apply(owner: Context) {
      service = new PresetSourceService(
        owner,
        normalizeConfig(
          { repository: f.remote, cacheRoot: f.cacheRoot, autoSync: false },
          { allowLocalRepository: true },
        ),
        {
          options: { allowLocalRepository: true },
          createCache: (config) => new RepositoryCache({ ...config, allowLocalRepository: true, run: f.run }),
        },
      )
    },
  })
  await service!.controller.initialize()
  if (!existing) await service!.controller.sync({})
  // Loader builtins preserve actual static peer module identity; no runtime package copying or profile installation.
  ctx.loader.builtins['preset-provider'] = provider
  ctx.loader.builtins['skill-tool'] = SkillTool
  const config = { dshHome, agentsHome, bundledSkillDir: join(f.root, 'empty-bundled'), watch: false }
  const register = async (id: string, selectedSkills: string[], repositorySourceKey?: string) =>
    ctx.agentPresets.register({
      id,
      plugins: [
        {
          id: 'skills',
          name: 'cordis:preset-provider',
          config: { ...config, selectedSkills, ...(repositorySourceKey === undefined ? {} : { repositorySourceKey }) },
        },
        { id: 'skill-tool', name: 'cordis:skill-tool' },
      ],
    })
  const disposers = [
    await register('development', ['sample']),
    await register('review', ['review']),
    await register('blank', []),
  ]
  const scopes: Awaited<ReturnType<typeof createScope>>[] = []
  onTestFinished(async () => {
    for (const scope of scopes.reverse()) await scope.ctx.fiber.dispose()
    for (const dispose of disposers.reverse()) await dispose()
    await service!.dispose()
    await ctx.fiber.dispose()
  })
  const signal = new AbortController().signal
  let count = 0
  async function agentFixture(preset: string, seed = [] as ReturnType<Session['snapshotEvents']>) {
    const id = SessionId(`fixture-${++count}`)
    const agent = {} as Agent // Non-driving native seam fixture: only fields used by skill/executor/pre-step are supplied.
    const scope = createScope(ctx, agent)
    scopes.push(scope)
    await ctx.agentPresets.mount(scope.ctx, preset)
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id,
      createdAt: Date.now(),
      cwd,
      isSeeded: seed.length > 0,
      agentPreset: preset,
    }
    const log = checkSessionLog(id, header, seed, SessionLogOffset(seed.length), 'detached')
    const session = Session.fromData(new ArraySessionData(log, undefined as never), { mode: 'create' })
    const inject = vi.fn(),
      followup = vi.fn()
    Object.assign(agent, { id, ctx: scope.ctx, session, inject, followup })
    const step = async () => {
      const decision = await ctx.waterfall(
        scopeTarget(agent, agent),
        'agent/pre-step',
        { agent, messages: [], turn: 1, step: 1, signal, modelSelection: {} as ModelSelection },
        async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [], startsRequestSeries: true }),
      )
      if (decision.kind === 'enter')
        for (const message of decision.messages) session.append('user/message', message, { surfaceOp: 'append' })
      return decision
    }
    const invoke = async (name: string) =>
      (
        await ctx.tools.execute({
          agent,
          signal,
          log: { turn: 1, step: 1 },
          calls: [
            {
              type: 'tool-call',
              id: ToolCallId(`call-${++count}`),
              name: 'skill',
              arguments: JSON.stringify({ name }),
            },
          ],
        })
      ).results[0]!.result
    return { agent, scope, session, invoke, step, inject, followup }
  }
  return { f, ctx, cwd, service: service!, register, disposers, agentFixture }
}
async function sourceStatus(ctx: Context, agent: Agent, extra: Record<string, unknown> = {}) {
  const batch = await ctx.tools.execute({
    agent,
    signal: new AbortController().signal,
    calls: [
      {
        type: 'tool-call',
        id: ToolCallId('caller-docs-status'),
        name: 'preset_source',
        arguments: JSON.stringify({ action: 'status', ...extra }),
      },
    ],
  })
  return batch.results[0]!.result
}
type DocsStatus = {
  sessionDocs: {
    available: boolean
    workspaceRoot: string | null
    sessionId: string
    directory: string | null
    indexPath: string | null
    source: string | null
    reason: string | null
    existenceChecked: false
  }
}

/**
 * `dsh-tool-executor-native` registers through `ctx.tools.setExecutor`, which this Host
 * line's tools service no longer exposes; the package also lags one patch behind the rest
 * of the runtime (`0.2.3-alpha.2` while every other DSH package is `0.2.3-alpha.3`).
 * Probing the real service keeps this file honest in both directions: it skips with a
 * stated reason now, and re-enables itself the moment a compatible release ships.
 */
const executorAvailable = await (async (): Promise<boolean> => {
  const probe = new Context()
  try {
    await probe.plugin(ToolsPlugin.default)
    const tools = (probe as unknown as { tools?: { setExecutor?: unknown } }).tools
    return typeof tools?.setExecutor === 'function'
  } catch {
    return false
  } finally {
    await probe.fiber.dispose()
  }
})()

describe.skipIf(!executorAvailable)('caller-only session docs status', () => {
  it('isolates caller paths and uses the registered Host workspace rather than current Agent cwd', async () => {
    const { f, ctx, cwd, agentFixture } = await nativeFixture()
    const first = await agentFixture('development'),
      second = await agentFixture('blank')
    const workspaceRoot = join(f.root, 'host-workspace'),
      otherRoot = join(f.root, 'other-workspace')
    ctx.provide('workspaceRegistry', {
      list: () => [
        { id: 'other', path: otherRoot, sessionIds: [second.session.id] },
        { id: 'host', path: workspaceRoot, sessionIds: [first.session.id] },
      ],
    })
    expect(await ctx.workingDirectory.ensure(first.agent, new AbortController().signal)).toBe(cwd)
    const firstResult = await sourceStatus(ctx, first.agent),
      secondResult = await sourceStatus(ctx, second.agent)
    expect(firstResult.isError).toBe(false)
    expect(secondResult.isError).toBe(false)
    expect((firstResult.value as unknown as DocsStatus).sessionDocs).toMatchObject({
      available: true,
      workspaceRoot,
      sessionId: first.session.id,
      source: 'workspace-registry',
      reason: null,
      directory: join(workspaceRoot, '.dsh', first.session.id, 'docs'),
      indexPath: join(workspaceRoot, '.dsh', first.session.id, 'docs/index.md'),
      existenceChecked: false,
    })
    expect((secondResult.value as unknown as DocsStatus).sessionDocs.workspaceRoot).toBe(otherRoot)
    expect(JSON.stringify((firstResult.value as unknown as DocsStatus).sessionDocs)).not.toContain(otherRoot)
    expect((await sourceStatus(ctx, first.agent, { sessionId: second.session.id })).isError).toBe(true)
  })
  it('falls back only to the caller public Session header when no workspace is registered', async () => {
    const { f, ctx, cwd, agentFixture } = await nativeFixture()
    const caller = await agentFixture('blank')
    ctx.provide('workspaceRegistry', {
      list: () => [{ id: 'foreign', path: join(f.root, 'foreign'), sessionIds: ['not-caller'] }],
    })
    const result = await sourceStatus(ctx, caller.agent)
    expect(result.isError).toBe(false)
    expect((result.value as unknown as DocsStatus).sessionDocs).toMatchObject({
      available: true,
      workspaceRoot: cwd,
      sessionId: caller.session.id,
      source: 'session-header',
      reason: null,
      directory: join(cwd, '.dsh', caller.session.id, 'docs'),
    })
  })
  it('reports missing Host root without substituting the live working directory', async () => {
    const { ctx, cwd, agentFixture } = await nativeFixture()
    const caller = await agentFixture('blank')
    const header = { ...caller.session.header }
    delete header.cwd
    Object.assign(caller.agent, { session: { id: caller.session.id, header } })
    const result = await sourceStatus(ctx, caller.agent)
    expect(result.isError).toBe(false)
    expect((result.value as unknown as DocsStatus).sessionDocs).toMatchObject({
      available: false,
      workspaceRoot: null,
      directory: null,
      indexPath: null,
      reason: 'workspace-root-unavailable',
    })
    expect(JSON.stringify((result.value as unknown as DocsStatus).sessionDocs)).not.toContain(cwd)
  })
  it('keeps header fallback optional and rejects unsafe caller/session root locators', async () => {
    const { ctx, cwd, agentFixture } = await nativeFixture()
    const caller = await agentFixture('blank')
    ctx.provide('workspaceRegistry', {
      list: () => {
        throw new Error('registry unavailable')
      },
    })
    expect(((await sourceStatus(ctx, caller.agent)).value as unknown as DocsStatus).sessionDocs).toMatchObject({
      available: true,
      workspaceRoot: cwd,
      source: 'session-header',
    })
    ctx.set('workspaceRegistry', { list: () => [{ id: 'invalid', path: 'relative', sessionIds: [caller.session.id] }] })
    expect(((await sourceStatus(ctx, caller.agent)).value as unknown as DocsStatus).sessionDocs).toMatchObject({
      available: false,
      directory: null,
      reason: 'invalid-workspace-root',
    })
    Object.assign(caller.agent, { session: { id: '../another-session', header: caller.session.header } })
    expect(((await sourceStatus(ctx, caller.agent)).value as unknown as DocsStatus).sessionDocs).toMatchObject({
      available: false,
      directory: null,
      reason: 'invalid-session-id',
    })
  })
})

describe.skipIf(!executorAvailable)('native preset skill registry/executor/projection', () => {
  it('advertises independent preset subsets, [] has no fallback, default ranks preserve same-name project overrides', async () => {
    const fixture = await nativeFixture()
    const { f, ctx, cwd, service, agentFixture } = fixture
    await f.put('dsh/skills/sample/SKILL.md', skillText('sample', 'DSH body'))
    await f.commit('DSH source override')
    await service.controller.sync({})
    const development = await agentFixture('development'),
      review = await agentFixture('review'),
      blank = await agentFixture('blank')
    expect((await ctx.skills.list({ scope: development.agent, cwd })).map((item) => item.name)).toEqual([
      'sample',
      'workspace-execution',
    ])
    expect((await ctx.skills.list({ scope: review.agent, cwd })).map((item) => item.name)).toEqual([
      'review',
      'workspace-execution',
    ])
    expect((await ctx.skills.snapshot({ scope: blank.agent, cwd })).complete).toBe(true)
    expect((await ctx.skills.list({ scope: blank.agent, cwd })).map((item) => item.name)).toEqual([
      'workspace-execution',
    ])
    expect(await ctx.skills.get('sample', { cwd })).toBeUndefined()
    expect(ctx.tools.get('preset_source')).toBeUndefined()
    expect(ctx.tools.get('preset_source', development.agent)).toBeDefined()
    expect((await development.invoke('sample')).isError).toBe(false)
    expect((await ctx.skills.get('sample', { scope: development.agent, cwd }))?.content).toBe('DSH body')
    expect(service.currentForSkills(['sample'])?.skills[0]?.source).toBe('dsh/skills/sample')
    expect((await development.invoke('review')).isError).toBe(true)
    await mkdir(join(cwd, '.dsh', 'skills', 'sample'), { recursive: true })
    await writeFile(join(cwd, '.dsh', 'skills', 'sample', 'SKILL.md'), skillText('sample', 'Project body'))
    fixture.service.controller.emit()
    expect((await ctx.skills.get('sample', { scope: development.agent, cwd }))?.content).toBe('Project body')
    expect((await ctx.agentPresets.list()).every((row) => row.broken === undefined)).toBe(true)
    expect(ctx.agentPresets.inspectCompositions().every((row) => row.leakedServices.length === 0)).toBe(true)
  }, 30000)
  it('invalid DSH override retains a previously loaded valid bundle rather than falling back or retiring it', async () => {
    const { f, ctx, cwd, service, agentFixture } = await nativeFixture()
    const main = await agentFixture('development')
    await main.invoke('sample')
    const old = service.currentForSkills(['sample'])!
    await f.put('dsh/skills/sample/README.md', 'override exists but SKILL.md is missing')
    await f.commit('invalid DSH override')
    await service.controller.sync({})
    expect(service.controller.current()!.available.find(({ name }) => name === 'sample')!.valid).toBe(false)
    expect((await ctx.skills.get('sample', { scope: main.agent, cwd }))?.content).toBe('Original')
    expect(service.currentForSkills(['sample'])!.id).toBe(old.id)
    expect(service.currentForSkills(['sample'])!.skills[0]!.source).toBe('skills/sample')
    const status = await ctx.tools.execute({
      agent: main.agent,
      signal: new AbortController().signal,
      calls: [
        {
          type: 'tool-call',
          id: ToolCallId('invalid-status'),
          name: 'preset_source',
          arguments: JSON.stringify({ action: 'status' }),
        },
      ],
    })
    const value = status.results[0]!.result.value as {
      currentPreset: { invalidSelectedSkills: { name: string; source: string }[]; skills: { source: string }[] }
    }
    expect(value.currentPreset.invalidSelectedSkills).toEqual([
      expect.objectContaining({ name: 'sample', source: 'dsh/skills/sample' }),
    ])
    expect(value.currentPreset.skills[0]!.source).toBe('skills/sample')
    const decision = await main.step()
    expect(
      decision.kind === 'enter' && decision.messages.some((message) => message.source.kind === 'preset-source-update'),
    ).toBe(false)
  }, 30000)

  it('cold mixed deletion and invalid override retains exact resources but advertises only present names in native scope', async () => {
    const warm = await nativeFixture()
    const { f } = warm
    await f.put('skills/alpha/SKILL.md', skillText('alpha', 'Original alpha'))
    await f.put('skills/alpha/references/guide.md', 'Original alpha resource')
    await f.put('skills/beta/SKILL.md', skillText('beta', 'Original beta'))
    await f.commit('original alpha beta')
    await warm.service.controller.sync({})
    warm.disposers.push(await warm.register('combined', ['alpha', 'beta']))
    const main = await warm.agentFixture('combined')
    expect((await main.invoke('alpha')).isError).toBe(false)
    expect((await main.invoke('beta')).isError).toBe(false)
    const original = warm.service.currentForSkills(['alpha', 'beta'])!
    await f.git(['rm', '-r', 'skills/beta'])
    await f.put('skills/alpha/SKILL.md', skillText('alpha', 'New root must not be used'))
    await f.put('dsh/skills/alpha/README.md', 'Invalid DSH override without SKILL.md')
    await f.commit('mixed invalid alpha and deleted beta')
    await warm.service.controller.sync({})
    expect((await warm.ctx.skills.get('alpha', { scope: main.agent, cwd: warm.cwd }))?.content).toBe('Original alpha')
    expect((await main.invoke('beta')).isError).toBe(true)
    expect(warm.service.currentForSkills(['alpha', 'beta'])?.id).toBe(original.id)
    await warm.service.dispose()
    await warm.ctx.fiber.dispose()

    const calls = f.calls.length
    const cold = await nativeFixture(f)
    cold.disposers.push(await cold.register('combined', ['alpha', 'beta']))
    const restored = await cold.agentFixture('combined')
    expect((await cold.ctx.skills.list({ scope: restored.agent, cwd: cold.cwd })).map(({ name }) => name)).toEqual([
      'alpha',
      'workspace-execution',
    ])
    expect(cold.service.currentForSkills(['alpha', 'beta'])?.id).toBe(original.id)
    expect((await cold.ctx.skills.get('alpha', { scope: restored.agent, cwd: cold.cwd }))?.content).toBe(
      'Original alpha',
    )
    expect((await restored.invoke('alpha')).isError).toBe(false)
    expect((await restored.invoke('beta')).isError).toBe(true)
    const status = (await sourceStatus(cold.ctx, restored.agent)).value as {
      currentPreset: {
        generation: string
        skills: { name: string }[]
        invalidSelectedSkills: { name: string; source: string }[]
        unavailableSelectedSkills: string[]
      }
    }
    expect(status.currentPreset.generation).toBe(original.id)
    expect(status.currentPreset.skills.map(({ name }) => name)).toEqual(['alpha'])
    expect(status.currentPreset.invalidSelectedSkills).toEqual([
      expect.objectContaining({ name: 'alpha', source: 'dsh/skills/alpha' }),
    ])
    expect(status.currentPreset.unavailableSelectedSkills).toEqual(['beta'])
    expect(f.calls.length).toBe(calls)
    for (const item of original.skills)
      expect(await cold.service.describeResource(item.resourceBase.path)).toMatchObject({
        id: original.id,
        name: item.name,
      })

    await f.put('dsh/skills/alpha/SKILL.md', skillText('alpha', 'Repaired DSH alpha'))
    await f.commit('repair alpha override')
    await cold.service.controller.sync({})
    expect((await cold.ctx.skills.get('alpha', { scope: restored.agent, cwd: cold.cwd }))?.content).toBe(
      'Repaired DSH alpha',
    )
    expect(cold.service.currentForSkills(['alpha', 'beta'])?.id).not.toBe(original.id)
    expect(cold.service.currentForSkills(['alpha', 'beta'])?.skills.map(({ name }) => name)).toEqual(['alpha'])
    expect((await restored.invoke('beta')).isError).toBe(true)
    const blank = await cold.agentFixture('blank')
    expect((await blank.invoke('alpha')).isError).toBe(true)
    expect((await blank.invoke('beta')).isError).toBe(true)
    await f.git(['rm', '-r', 'skills/alpha', 'dsh/skills/alpha'])
    await f.commit('all combined skills deleted')
    await cold.service.controller.sync({})
    expect((await cold.ctx.skills.list({ scope: restored.agent, cwd: cold.cwd })).map(({ name }) => name)).toEqual([
      'workspace-execution',
    ])
    expect((await restored.invoke('alpha')).isError).toBe(true)
    expect((await restored.invoke('beta')).isError).toBe(true)
    expect(cold.service.currentForSkills(['alpha', 'beta'])?.skills).toEqual([])
  }, 30000)

  it('model-facing status distinguishes the current preset subset from full source and compatibility metadata', async () => {
    const { f, ctx, cwd, agentFixture } = await nativeFixture()
    const development = await agentFixture('development'),
      blank = await agentFixture('blank')
    await ctx.skills.list({ scope: development.agent, cwd })
    const calls = f.calls.length
    const status = async (agent: Agent) => {
      const batch = await ctx.tools.execute({
        agent,
        signal: new AbortController().signal,
        calls: [
          {
            type: 'tool-call',
            id: ToolCallId('status-fixture'),
            name: 'preset_source',
            arguments: JSON.stringify({ action: 'status' }),
          },
        ],
      })
      expect(batch.results[0]?.result.isError).toBe(false)
      return batch.results[0]!.result.value as {
        currentPreset: {
          selectedSkills: string[]
          skills: { name: string }[]
          commit: string | null
          generation: string | null
        }
        available: { name: string }[]
        scopeNote: string
      }
    }
    const devStatus = await status(development.agent),
      blankStatus = await status(blank.agent)
    expect(devStatus.available.map((skill) => skill.name)).toContain('review')
    expect(devStatus.currentPreset.selectedSkills).toEqual(['sample'])
    expect(devStatus.currentPreset.skills.map((skill) => skill.name)).toEqual(['sample'])
    expect(blankStatus.currentPreset.selectedSkills).toEqual([])
    expect(blankStatus.currentPreset.skills).toEqual([])
    expect(blankStatus.currentPreset.commit).toBeNull()
    expect(blankStatus.scopeNote).toContain('不代表当前预设可加载范围')
    expect(devStatus.scopeNote).toContain('不是快照不一致')
    expect(f.calls.length).toBe(calls)
  }, 30000)
  it('native successful loads emit hot update once from committed history, replay deduplicates and old revision survives retirement', async () => {
    const { f, ctx, cwd, service, agentFixture, register, disposers } = await nativeFixture()
    const main = await agentFixture('development')
    await main.invoke('sample')
    const oldBody = await ctx.skills.get('sample', { scope: main.agent, cwd })
    const originalEvents = main.session.snapshotEvents()
    await f.put('skills/sample/SKILL.md', skillText('sample', 'Original changed body'))
    await f.commit('body updated')
    await service.controller.sync({})
    const decision = await main.step()
    expect(decision.kind).toBe('enter')
    if (decision.kind !== 'enter') throw new Error('unexpected rejection')
    expect(decision.startsRequestSeries).toBe(true)
    const notice = decision.messages.find((message) => message.source.kind === 'preset-source-update')
    expect(notice?.source).toMatchObject({
      changes: [
        {
          name: 'sample',
          status: 'changed',
          oldBase: oldBody?.resourceBase?.kind === 'directory' ? oldBody.resourceBase.path : '',
        },
      ],
    })
    const second = await main.step()
    expect(
      second.kind === 'enter' && second.messages.some((message) => message.source.kind === 'preset-source-update'),
    ).toBe(false)
    expect(main.inject).not.toHaveBeenCalled()
    expect(main.followup).not.toHaveBeenCalled()
    const replay = await agentFixture('development', main.session.snapshotEvents())
    const replayStep = await replay.step()
    expect(
      replayStep.kind === 'enter' &&
        replayStep.messages.some((message) => message.source.kind === 'preset-source-update'),
    ).toBe(false)
    const restoredLoad = await agentFixture('development', originalEvents)
    const restoredStep = await restoredLoad.step()
    expect(
      restoredStep.kind === 'enter' &&
        restoredStep.messages.some((message) => message.source.kind === 'preset-source-update'),
    ).toBe(true)
    expect(
      await service.describeResource(oldBody?.resourceBase?.kind === 'directory' ? oldBody.resourceBase.path : ''),
    ).toMatchObject({ name: 'sample' })
    await disposers[0]!()
    disposers[0] = await register('development', ['review'])
    const latest = await agentFixture('development')
    expect((await ctx.skills.list({ scope: latest.agent, cwd })).map((item) => item.name)).toContain('review')
    expect((await ctx.skills.list({ scope: main.agent, cwd })).map((item) => item.name)).toContain('sample')
    expect((await ctx.skills.list({ scope: main.agent, cwd })).map((item) => item.name)).not.toContain('review')
  }, 30000)
  it('retires deleted repository skills from stale name-set snapshots and notifies loaded sessions without substitution', async () => {
    const { f, ctx, cwd, service, agentFixture } = await nativeFixture()
    const main = await agentFixture('development')
    await main.invoke('sample')
    const old = service.currentForSkills(['sample'])
    f.manifest.skills = []
    await f.put('dsh/skills.json', JSON.stringify(f.manifest))
    await f.git(['rm', '-r', 'skills/sample'])
    await f.commit('skill retired')
    await service.controller.sync({})
    const decision = await main.step()
    expect(
      decision.kind === 'enter' &&
        decision.messages.some(
          (message) =>
            message.source.kind === 'preset-source-update' &&
            message.source.changes.some((change) => change.name === 'sample' && change.status === 'removed'),
        ),
    ).toBe(true)
    expect(await ctx.skills.get('sample', { scope: main.agent, cwd })).toBeUndefined()
    expect(service.currentForSkills(['sample'])?.skills).toEqual([])
    expect(service.currentForSkills(['sample'])?.commit).not.toBe(old?.commit)
    const next = await main.step()
    expect(
      next.kind === 'enter' && next.messages.some((message) => message.source.kind === 'preset-source-update'),
    ).toBe(false)
  }, 30000)
  it('rejects a branch change missing any leased preset skill and never advertises same-named foreign repository bytes', async () => {
    const { f, ctx, cwd, service, agentFixture } = await nativeFixture()
    const main = await agentFixture('development')
    await main.invoke('sample')
    await f.git(['checkout', '-b', 'feature'])
    await f.git(['rm', '-r', 'skills/sample'])
    f.manifest.skills = [{ name: 'review', source: 'skills/review' }]
    await f.put('dsh/skills.json', JSON.stringify(f.manifest))
    await f.commit('feature lacks development skill', 'feature')
    const requested = normalizeConfig(
      { ...service.controller.config, branch: 'feature' },
      { allowLocalRepository: true },
    )
    service.controller.config = requested
    service.controller.candidate = service.controller.createCache(requested)
    await service.controller.candidate.initialize()
    await expect(service.controller.sync({})).rejects.toThrow('remains pending')
    expect(service.controller.effectiveConfig.branch).toBe('master')
    expect((await ctx.skills.get('sample', { scope: main.agent, cwd }))?.content).toBe('Original')
    const decision = await main.step()
    expect(
      decision.kind === 'enter' && decision.messages.some((message) => message.source.kind === 'preset-source-update'),
    ).toBe(false)
    const foreign = await cacheFixture()
    await foreign.put('skills/review/SKILL.md', skillText('review', 'Foreign review'))
    await foreign.put('skills/sample/scripts/unsupported.js', 'export default 42')
    await foreign.put('skills/sample/package.json', JSON.stringify({ type: 'module' }))
    foreign.manifest.skills = [{ name: 'review', source: 'skills/review' }]
    await foreign.put('dsh/skills.json', JSON.stringify(foreign.manifest))
    await foreign.commit('foreign bytes')
    const config = normalizeConfig(
      {
        repository: foreign.remote,
        cacheRoot: foreign.cacheRoot,
        autoSync: false,
      },
      { allowLocalRepository: true },
    )
    const cache = new RepositoryCache({
      ...config,
      allowLocalRepository: true,
      run: foreign.run,
    })
    await cache.sync()
    service.controller.cacheOff?.()
    await service.controller.cache?.dispose()
    service.controller.cache = cache
    service.controller.config = config
    service.controller.effectiveConfig = config
    service.controller.emit()
    expect((await ctx.skills.list({ scope: main.agent, cwd })).some((skill) => skill.name === 'sample')).toBe(false)
    expect(await ctx.skills.get('sample', { scope: main.agent, cwd })).toBeUndefined()
    expect(service.currentForSkills(['sample'])).toBeNull()
  }, 30000)
  it('keeps last successful advertising after failed metadata refresh and updates survivors of a deleted selected skill', async () => {
    const { f, ctx, cwd, service, agentFixture, register, disposers } = await nativeFixture()
    f.manifest.skills.push({ name: 'review', source: 'skills/review' })
    await f.put('dsh/skills.json', JSON.stringify(f.manifest))
    await f.commit('both globally selected')
    await service.controller.sync({})
    disposers.push(await register('combined', ['sample', 'review']))
    const main = await agentFixture('combined')
    await main.invoke('sample')
    await main.invoke('review')
    const original = service.currentForSkills(['sample', 'review'])!
    await f.put('skills/review/SKILL.md', 'invalid skill metadata')
    await f.commit('invalid metadata refresh')
    await service.controller.sync({})
    await expect(service.ensureForSkills(['sample', 'review'])).rejects.toThrow('Invalid repository skills')
    expect(service.currentForSkills(['sample', 'review'])?.id).toBe(original.id)
    expect(service.controller.cache?.available().some((skill) => skill.name === 'review' && !skill.valid)).toBe(true)
    expect((await ctx.skills.get('review', { scope: main.agent, cwd }))?.content).toBe('Review body')
    const failedStep = await main.step()
    expect(
      failedStep.kind === 'enter' &&
        failedStep.messages.some((message) => message.source.kind === 'preset-source-update'),
    ).toBe(false)
    await f.git(['rm', '-r', 'skills/sample'])
    f.manifest.skills = [{ name: 'review', source: 'skills/review' }]
    await f.put('dsh/skills.json', JSON.stringify(f.manifest))
    await f.put('skills/review/SKILL.md', skillText('review', 'Review body c2'))
    await f.commit('A removed and B updated')
    await service.controller.sync({})
    expect((await ctx.skills.get('review', { scope: main.agent, cwd }))?.content).toBe('Review body c2')
    expect(await ctx.skills.get('sample', { scope: main.agent, cwd })).toBeUndefined()
    const step = await main.step()
    expect(
      step.kind === 'enter' &&
        step.messages.some(
          (message) =>
            message.source.kind === 'preset-source-update' &&
            message.source.changes.some((change) => change.name === 'sample' && change.status === 'removed') &&
            message.source.changes.some((change) => change.name === 'review' && change.status === 'changed'),
        ),
    ).toBe(true)
    await main.invoke('review')
    await f.put('skills/review/SKILL.md', skillText('review', 'Review body c3'))
    await f.commit('B updated again')
    await service.controller.sync({})
    expect((await ctx.skills.get('review', { scope: main.agent, cwd }))?.content).toBe('Review body c3')
    const next = await main.step()
    expect(
      next.kind === 'enter' &&
        next.messages.some(
          (message) =>
            message.source.kind === 'preset-source-update' &&
            message.source.changes.some((change) => change.name === 'review' && change.status === 'changed'),
        ),
    ).toBe(true)
  }, 30000)
  it('binds imported presets to their repository identity while an independent local copy follows a new same-named source', async () => {
    const { ctx, cwd, service, agentFixture, register, disposers } = await nativeFixture()
    disposers.push(await register('imported', ['sample'], service.controller.effectiveConfig.repository))
    const imported = await agentFixture('imported'),
      local = await agentFixture('development')
    expect((await ctx.skills.get('sample', { scope: imported.agent, cwd }))?.content).toBe('Original')
    const foreign = await cacheFixture()
    await foreign.put('skills/sample/SKILL.md', skillText('sample', 'Original foreign'))
    await foreign.commit('foreign same name')
    const config = normalizeConfig(
      { repository: foreign.remote, cacheRoot: foreign.cacheRoot, autoSync: false },
      { allowLocalRepository: true },
    )
    const cache = new RepositoryCache({
      ...config,
      allowLocalRepository: true,
      run: foreign.run,
    })
    await cache.sync()
    service.controller.cacheOff?.()
    await service.controller.cache?.dispose()
    service.controller.cache = cache
    service.controller.config = config
    service.controller.effectiveConfig = config
    service.controller.emit()
    expect(await ctx.skills.get('sample', { scope: imported.agent, cwd })).toBeUndefined()
    expect((await ctx.skills.get('sample', { scope: local.agent, cwd }))?.content).toBe('Original foreign')
    const decision = await imported.step()
    expect(
      decision.kind === 'enter' &&
        decision.messages.some((message) => message.source.kind === 'preset-source-unavailable'),
    ).toBe(true)
  }, 30000)
  it('fold ignores irrelevant/failed results and explicit skill invocation uses the native wrapper', async () => {
    const { ctx, cwd, agentFixture } = await nativeFixture()
    const main = await agentFixture('development')
    await main.invoke('missing')
    const state = main.session.snapshotEvents().reduce(provider.foldSkillHistory, provider.emptySkillHistory())
    expect(state.loaded).toEqual({})
    const body = await ctx.skills.get('sample', { scope: main.agent, cwd })
    expect(body).toBeDefined()
    const message = createUserMessage({
      source: { kind: 'skill-invocation', name: 'sample', form: 'instructions' },
      content: [{ type: 'text', text: SkillPlugin.renderSkillContent(body!) }],
    })
    const event = main.session.append('user/message', message, { surfaceOp: 'append' })
    expect(provider.foldSkillHistory(state, event).loaded.sample?.base).toBe(
      body?.resourceBase?.kind === 'directory' ? body.resourceBase.path : '',
    )
    expect(provider.foldSkillHistory(state, main.session.append('turn/start', { turn: 1 }))).toBe(state)
  }, 30000)
})
