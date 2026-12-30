import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { KvUnit } from '@deepseek-ai/dsh-storage'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply, name } from '../../src/index.js'
import { DirectoryActivityService } from '../../src/directory-activity/service.js'
import { ORGANIZATION_ROUTE, type OrganizationSnapshot } from '../../src/session-organization/types.js'

/**
 * Activation-level regressions for the failures the review found in `apply()`:
 * one optional capability failing must not take the other modules down, a corrupt
 * derived-index record must not stop the plugin from loading, and a settings toggle
 * must never produce an unhandled rejection.
 */

const contexts: Context[] = []
let home: string
let previousHome: string | undefined

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dev-kit-apply-'))
  previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
})
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

type Tables = Record<string, Record<string, unknown>>
function memoryUnit(seed: Tables = {}): KvUnit & { tables: Tables } {
  const tables: Tables = structuredClone(seed)
  const table = (name: string): Record<string, unknown> => (tables[name] ??= {})
  return {
    tables,
    loadAll: async () => ({ tables: structuredClone(tables), global: null }),
    putRecord: vi.fn(async (name: string, key: string, value: unknown) => {
      table(name)[key] = structuredClone(value)
    }),
    deleteRecord: async (name: string, key: string) => {
      delete table(name)[key]
    },
    deleteRecords: async (name: string, keys: readonly string[]) => {
      keys.forEach((key) => delete table(name)[key])
    },
    setGlobal: async () => {},
    close: vi.fn(async () => {}),
  }
}

interface Options {
  /** Omit KV support entirely, as a storage backend without a KV seam does. */
  withoutKv?: boolean
  /** Make the KV open fail, as an unavailable backend would. */
  kvOpenFails?: boolean
  /** Fail this many directory-observer KV opens before letting later ones through. */
  directoryOpenFailures?: number
  /** Hold a directory-observer KV open, so concurrent callers can arrive mid-start. */
  beforeDirectoryOpen?: () => Promise<void>
  /** Supply the directory observer's own KV unit, e.g. to model an exclusive-open backend. */
  directoryUnitFactory?: () => KvUnit
  unit?: KvUnit
  /** Make the skill registry throw, as a broken optional capability would. */
  skillsThrow?: boolean
  /** Make the maintenance route registration throw. */
  maintenanceFails?: boolean
}

type RouteHandler = (request: unknown, response: unknown) => Promise<void> | void

function harness(options: Options = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  const routes: string[] = []
  const handlers = new Map<string, RouteHandler>()
  let directoryOpens = 0
  const shellContributors: Array<{ resolve: (execution: { agent?: unknown }) => Record<string, string> }> = []
  const unit = options.unit ?? memoryUnit()
  const states = memoryUnit()
  // The repository reference record is a third owned unit; giving it its own medium
  // keeps the one-time failure injections below aimed at the unit they describe.
  const references = memoryUnit()
  for (const key of [
    'sessions',
    'agents',
    'tools',
    'fs',
    'subprocess',
    'storage',
    'sessionQuery',
    'sessionPersistence',
    'webServer',
    'connection',
    'skills',
    'workingDirectory',
    'shellEnv',
  ])
    ctx.provide(key)

  ctx.set('webServer', {
    register: vi.fn((route: { path: string; handler?: RouteHandler }) => {
      if (options.maintenanceFails && route.path.includes('maintenance')) throw new Error('route taken')
      routes.push(route.path)
      if (route.handler !== undefined) handlers.set(route.path, route.handler)
      return () => {
        const index = routes.indexOf(route.path)
        if (index >= 0) routes.splice(index, 1)
        if (route.handler !== undefined && handlers.get(route.path) === route.handler) handlers.delete(route.path)
      }
    }),
    getOrigin: () => 'http://127.0.0.1:3080',
  })
  ctx.set('connection', { admit: () => ({ peer: { principal: { kind: 'owner' } } }) })
  ctx.set('sessions', { get: () => undefined, flush: async () => true })
  ctx.set('agents', { get: () => undefined, list: () => [] })
  ctx.set('tools', { register: vi.fn(() => () => {}) })
  ctx.set('skills', {
    register: vi.fn(() => {
      if (options.skillsThrow) throw new Error('skill registry unavailable')
      return () => {}
    }),
  })
  ctx.set('fs', {
    resolve: async (path: string) => ({ targetKey: path, displayPath: path }),
    processPath: (target: { targetKey: string }) => target.targetKey,
    stat: async () => ({ type: 'directory' }),
  })
  ctx.set('subprocess', {
    resolveExecutable: async () => '/bin/git',
    spawn: () => ({
      done: Promise.resolve({ exitCode: 0, signal: null }),
      collected: {
        stdout: { readFrom: () => ({ text: '', lossy: false }) },
        stderr: { readFrom: () => ({ text: '', lossy: false }) },
      },
      terminate() {},
      waitForExit: async () => true,
    }),
    terminalEnvironment: async () => ({ platform: 'posix', defaultShell: '/bin/bash' }),
    spawnTerminal: async () => {
      throw new Error('not used')
    },
  })
  ctx.set('sessionQuery', {
    observeSession: async () => ({
      header: { id: 'seat', cwd: '/w' },
      inheritedEventCount: 0,
      cursor: -1,
      events: [],
      [Symbol.dispose]() {},
    }),
  })
  ctx.set('sessionPersistence', { stat: async () => undefined, list: async () => [] })
  ctx.set('workingDirectory', { get: () => undefined })
  // The docs convention publishes its directory here; a fake keeps the activation
  // path real without pulling in the real shell environment plugin.
  ctx.set('shellEnv', {
    register: vi.fn((contributor: { resolve: (execution: { agent?: unknown }) => Record<string, string> }) => {
      shellContributors.push(contributor)
      return () => {}
    }),
  })
  ctx.set('storage', {
    backend: {
      get: () =>
        options.withoutKv
          ? {}
          : {
              kv: {
                // Each descriptor owns its own table set: the organization data unit
                // and the Session task-state unit are separate open() results.
                open: async (descriptor: { name?: string }) => {
                  if (options.kvOpenFails) throw new Error('kv unavailable')
                  if (descriptor?.name === 'dev_kit') {
                    directoryOpens += 1
                    if (directoryOpens <= (options.directoryOpenFailures ?? 0)) throw new Error('kv unavailable')
                    if (options.beforeDirectoryOpen) await options.beforeDirectoryOpen()
                    return options.directoryUnitFactory ? options.directoryUnitFactory() : unit
                  }
                  if (descriptor?.name === 'dev_kit_session_task_states') return states
                  if (descriptor?.name === 'dev_kit_repository_references') return references
                  return unit
                },
              },
            },
    },
  })
  return { ctx, routes, handlers, directoryOpens: () => directoryOpens, unit, shellContributors }
}

const activate = async (ctx: Context, config: Parameters<typeof apply>[1] = {}, capture?: (scope: Context) => void) => {
  await ctx.plugin({
    name,
    inject: [
      'sessions',
      'agents',
      'tools',
      'fs',
      'subprocess',
      'storage',
      'sessionQuery',
      'sessionPersistence',
      'webServer',
      'connection',
      'skills',
    ],
    apply: (scope) => {
      capture?.(scope)
      return apply(scope, config)
    },
  })
}

describe('plugin activation is fault isolated', () => {
  it('publishes the boot config table through webserver/index-inject', async () => {
    const { ctx } = harness()
    await activate(ctx)
    const table: unknown[] = []
    ;(ctx as unknown as { emit: (name: string, ...args: unknown[]) => void }).emit('webserver/index-inject', table)
    expect(table).toMatchObject([
      {
        kind: 'global',
        name: '__DSH_DEV_KIT__',
        value: { officialSidebar: false, hideSessionTab: false },
      },
    ])
  })

  it('resolves docs env contributor readers on demand and reports an unavailable directory', async () => {
    const { ctx, shellContributors } = harness()
    await activate(ctx)
    expect(shellContributors).toHaveLength(1)
    const result = shellContributors[0]!.resolve({
      agent: { session: { header: { id: 'agent-session' } } },
    })
    expect(result).toEqual({})
  })

  it('registers the directory and asset routes on a healthy Host', async () => {
    const { ctx, routes } = harness()
    await activate(ctx)
    expect(routes).toContain('/dev-kit/api/directories')
    expect(routes).toContain('/dev-kit/api/directory-summary')
    expect(routes.some((path) => path.startsWith('/dev-kit/assets/'))).toBe(true)
  })

  it('still activates when the storage backend has no KV seam', async () => {
    const { ctx, routes } = harness({ withoutKv: true })
    await expect(activate(ctx)).resolves.toBeUndefined()
    // The directory module degrades, the rest of the plugin still mounts.
    expect(routes.some((path) => path.startsWith('/dev-kit/assets/'))).toBe(true)
  })

  it('survives a KV that refuses to open', async () => {
    const { ctx, routes } = harness({ kvOpenFails: true })
    await expect(activate(ctx)).resolves.toBeUndefined()
    expect(routes.some((path) => path.startsWith('/dev-kit/assets/'))).toBe(true)
  })

  it('keeps the other modules when one optional capability throws', async () => {
    const { ctx, routes } = harness({ maintenanceFails: true })
    await expect(activate(ctx)).resolves.toBeUndefined()
    expect(routes).toContain('/dev-kit/api/directories')
  })

  it('loads despite a corrupt derived-index record', async () => {
    const { ctx, routes } = harness({
      unit: memoryUnit({
        sessions: {
          broken: { schemaVersion: 1, state: { sessionId: 'bad', facts: [], receipts: [], ownership: [] } },
        },
      }),
    })
    await expect(activate(ctx)).resolves.toBeUndefined()
    expect(routes).toContain('/dev-kit/api/directories')
  })
})

describe('settings toggles never reject into the void', () => {
  it('keeps the process alive and retryable when a module cannot mount', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      // The quick-command store throws on a corrupt library, which is exactly the path
      // that used to escape through `void syncQuickCommands()`.
      const { ctx } = harness({
        unit: memoryUnit({ commands: { library: { schemaVersion: 1, commands: [{ bad: true }] } } }),
      })
      let enabled = false
      await activate(ctx, { quickCommands: { get: () => enabled } as never })
      enabled = true
      ctx.emit('loader/volatile-update', [['quickCommands']])
      ctx.emit('loader/volatile-update', [['quickCommands']])
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(unhandled).toEqual([])
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
    }
  })

  it('re-mounts after a failed mount instead of latching the pending flag', async () => {
    const unit = memoryUnit({ commands: { library: { schemaVersion: 1, commands: [{ bad: true }] } } })
    const { ctx, routes } = harness({ unit })
    // The settings form commits volatile leaves as references, so a toggle is a change of
    // the value behind `get()`, not a new configuration object.
    let enabled = false
    await activate(ctx, { quickCommands: { get: () => enabled } as never })
    const reads = vi.spyOn(unit, 'loadAll')
    enabled = true
    ctx.emit('loader/volatile-update', [['quickCommands']])
    await new Promise((resolve) => setTimeout(resolve, 20))
    // A second toggle must reach the same guarded path again: the flag was reset, so the
    // store is read a second time instead of the module latching itself off forever.
    ctx.emit('loader/volatile-update', [['quickCommands']])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(reads.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(routes.some((path) => path.startsWith('/dev-kit/api/commands'))).toBe(false)
  })
})

describe('session organization main-entry lifecycle', () => {
  // Keep unrelated stores and GWM CLI/PATH work off: these cases qualify the
  // assembly's organization callbacks, not another module's side effects.
  const config = (enabled: () => boolean): Parameters<typeof apply>[1] => ({
    directoryMenu: false,
    quickCommands: false,
    sessionDocs: false,
    docsSkill: false,
    modelFavorites: false,
    sessionOrganization: { get: enabled } as never,
    gwm: { enabled: false, source: 'builtin', globalExecutable: '' },
  })
  async function organizationRequest(ctx: Context, payload?: unknown) {
    const registered = vi.mocked(ctx.webServer.register).mock.calls.map(([route]) => route)
    const route = registered.filter((item) => item.path === ORGANIZATION_ROUTE).at(-1)
    if (!route || !('handler' in route)) throw new Error('organization route not registered')
    const request = Readable.from(payload === undefined ? [] : [Buffer.from(JSON.stringify(payload))])
    Object.assign(request, {
      method: payload === undefined ? 'GET' : 'POST',
      url: `${ORGANIZATION_ROUTE}${payload === undefined ? '?workspaceId=ws' : ''}`,
      headers: { 'content-type': 'application/json' },
    })
    const response = Object.assign(new EventEmitter(), {
      status: 0,
      payload: undefined as { snapshot: OrganizationSnapshot } | undefined,
      writableEnded: false,
      destroyed: false,
      setHeader() {},
      writeHead(status: number) {
        this.status = status
      },
      end(value?: string) {
        this.writableEnded = true
        this.payload = value ? JSON.parse(value) : undefined
      },
    })
    await route.handler(request as never, response as never)
    return response
  }

  it('automatically mounts after late registry readiness without a settings toggle', async () => {
    const unit = memoryUnit({ workspaces: {} })
    const reads = vi.spyOn(unit, 'loadAll')
    const { ctx, routes } = harness({ unit })
    await activate(
      ctx,
      config(() => true),
    )
    expect(routes).not.toContain(ORGANIZATION_ROUTE)
    expect(reads).not.toHaveBeenCalled()
    ctx.provide('workspaceRegistry')
    ctx.set('workspaceRegistry', { get: vi.fn(() => ({ sessionIds: ['s'] })) })
    await vi.waitFor(() => expect(routes).toContain(ORGANIZATION_ROUTE))
    expect(reads).toHaveBeenCalledOnce()
    expect((await organizationRequest(ctx)).status).toBe(200)
  })

  it('waits for the registry provider to become active rather than treating a loading provision as ready', async () => {
    const unit = memoryUnit({ workspaces: {} })
    const reads = vi.spyOn(unit, 'loadAll')
    const { ctx, routes } = harness({ unit })
    let ready!: () => void
    const gate = new Promise<void>((resolve) => {
      ready = resolve
    })
    const provider = ctx.plugin({
      name: 'loading-workspace-registry',
      apply: async (scope) => {
        scope.provide('workspaceRegistry', { get: () => ({ sessionIds: ['s'] }) })
        await gate
      },
    })
    try {
      await activate(
        ctx,
        config(() => true),
      )
      expect(routes).not.toContain(ORGANIZATION_ROUTE)
      expect(reads).not.toHaveBeenCalled()
      ready()
      await provider
      await vi.waitFor(() => expect(routes).toContain(ORGANIZATION_ROUTE))
      expect(reads).toHaveBeenCalledOnce()
    } finally {
      ready()
      await provider
    }
  })

  it('retires a lost registry before a replacement can reopen the unit and use new membership', async () => {
    const unit = memoryUnit({ workspaces: {} })
    const reads = vi.spyOn(unit, 'loadAll')
    let releaseClose!: () => void
    vi.mocked(unit.close).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseClose = resolve
        }),
    )
    const { ctx, routes } = harness({ unit })
    try {
      const removeRegistry = ctx.provide('workspaceRegistry', { get: () => ({ sessionIds: ['old'] }) })
      await activate(
        ctx,
        config(() => true),
      )
      expect(routes).toContain(ORGANIZATION_ROUTE)
      const lost = removeRegistry()
      await vi.waitFor(() => expect(routes).not.toContain(ORGANIZATION_ROUTE))
      expect(unit.close).toHaveBeenCalledOnce()
      ctx.provide('workspaceRegistry', { get: () => ({ sessionIds: ['new'] }) })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(reads).toHaveBeenCalledOnce()
      expect(routes).not.toContain(ORGANIZATION_ROUTE)
      releaseClose()
      await lost
      await vi.waitFor(() => expect(routes.filter((path) => path === ORGANIZATION_ROUTE)).toHaveLength(1))
      expect(reads).toHaveBeenCalledTimes(2)
      expect(
        (
          await organizationRequest(ctx, {
            action: 'move',
            workspaceId: 'ws',
            sessionId: 'old',
            taskSetId: null,
            requestId: 'old',
            expectedAssignmentRevision: 0,
          })
        ).status,
      ).toBe(404)
      expect(
        (
          await organizationRequest(ctx, {
            action: 'move',
            workspaceId: 'ws',
            sessionId: 'new',
            taskSetId: null,
            requestId: 'new',
            expectedAssignmentRevision: 0,
          })
        ).status,
      ).toBe(200)
      expect(routes).toContain('/dev-kit/api/directories')
      expect(routes.some((path) => path.startsWith('/dev-kit/assets/'))).toBe(true)
    } finally {
      releaseClose?.()
    }
  })

  it('keeps disabled readiness idle, cancels an on wait on off and resumes only when explicitly enabled', async () => {
    const unit = memoryUnit({ workspaces: {} })
    const reads = vi.spyOn(unit, 'loadAll')
    const { ctx, routes } = harness({ unit })
    let enabled = false
    await activate(
      ctx,
      config(() => enabled),
    )
    enabled = true
    ctx.emit('loader/volatile-update', [['sessionOrganization']])
    enabled = false
    ctx.emit('loader/volatile-update', [['sessionOrganization']])
    ctx.provide('workspaceRegistry', { get: () => ({ sessionIds: ['s'] }) })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(routes).not.toContain(ORGANIZATION_ROUTE)
    expect(reads).not.toHaveBeenCalled()
    enabled = true
    ctx.emit('loader/volatile-update', [['sessionOrganization']])
    await vi.waitFor(() => expect(routes).toContain(ORGANIZATION_ROUTE))
    expect(reads).toHaveBeenCalledOnce()
  })

  it('removes a pending readiness wait on plugin disposal so late registry arrival cannot open storage', async () => {
    const unit = memoryUnit({ workspaces: {} })
    const reads = vi.spyOn(unit, 'loadAll')
    const { ctx, routes } = harness({ unit })
    let pluginScope: Context | undefined
    await activate(
      ctx,
      config(() => true),
      (scope) => {
        pluginScope = scope
      },
    )
    expect(reads).not.toHaveBeenCalled()
    await pluginScope!.fiber.dispose()
    ctx.provide('workspaceRegistry', { get: () => ({ sessionIds: ['s'] }) })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(routes).not.toContain(ORGANIZATION_ROUTE)
    expect(reads).not.toHaveBeenCalled()
    expect(unit.close).not.toHaveBeenCalled()
  })

  it('contains an actual ready-registry storage failure and remains retryable on the next user update', async () => {
    const unit = memoryUnit({ workspaces: {} })
    const reads = vi.spyOn(unit, 'loadAll').mockRejectedValueOnce(new Error('medium unavailable'))
    const { ctx, routes } = harness({ unit })
    ctx.provide('workspaceRegistry', { get: () => ({ sessionIds: ['s'] }) })
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      await expect(
        activate(
          ctx,
          config(() => true),
        ),
      ).resolves.toBeUndefined()
      expect(routes).not.toContain(ORGANIZATION_ROUTE)
      expect(reads).toHaveBeenCalledOnce()
      expect(unit.close).toHaveBeenCalledOnce()
      ctx.emit('loader/volatile-update', [['sessionOrganization']])
      await vi.waitFor(() => expect(routes).toContain(ORGANIZATION_ROUTE))
      expect(reads).toHaveBeenCalledTimes(2)
      expect(unhandled).toEqual([])
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
    }
  })

  it('mounts real owned data routes, withdraws synchronously on off, reopens durable state and drains on unload', async () => {
    const unit = memoryUnit({ workspaces: {} })
    const reads = vi.spyOn(unit, 'loadAll')
    const { ctx, routes } = harness({ unit })
    ctx.provide('workspaceRegistry')
    ctx.set('workspaceRegistry', { get: vi.fn(() => ({ sessionIds: ['s'] })) })
    let enabled = true
    const current = vi.fn(() => enabled)
    await activate(ctx, config(current))
    expect(current).toHaveBeenCalled()
    expect(routes.filter((path) => path === ORGANIZATION_ROUTE)).toHaveLength(1)
    expect(reads).toHaveBeenCalledOnce()
    const moved = await organizationRequest(ctx, {
      action: 'move',
      workspaceId: 'ws',
      sessionId: 's',
      taskSetId: null,
      requestId: 'manual',
      expectedAssignmentRevision: 0,
    })
    expect(moved.status).toBe(200)
    expect(moved.payload?.snapshot.assignments).toMatchObject([{ sessionId: 's', locked: false, source: 'manual' }])
    expect(unit.putRecord).toHaveBeenCalledOnce()

    enabled = false
    ctx.emit('loader/volatile-update', [['sessionOrganization']])
    expect(routes).not.toContain(ORGANIZATION_ROUTE)
    await vi.waitFor(() => expect(unit.close).toHaveBeenCalledOnce())
    // Switching off only owns the category route/store, not the shell assets or
    // the native directory route registration (whose handler remains gated).
    expect(routes).toContain('/dev-kit/api/directories')
    expect(routes.some((path) => path.startsWith('/dev-kit/assets/'))).toBe(true)

    enabled = true
    ctx.emit('loader/volatile-update', [['sessionOrganization']])
    await vi.waitFor(() => expect(routes.filter((path) => path === ORGANIZATION_ROUTE)).toHaveLength(1))
    expect(reads).toHaveBeenCalledTimes(2)
    expect((await organizationRequest(ctx)).payload).toEqual(moved.payload)
    await ctx.fiber.dispose()
    expect(routes).not.toContain(ORGANIZATION_ROUTE)
    expect(unit.close).toHaveBeenCalledTimes(2)
  })

  it('fails closed without optional workspaceRegistry while assets and other routes stay active without unhandled rejections', async () => {
    const unit = memoryUnit({ workspaces: {} })
    const reads = vi.spyOn(unit, 'loadAll')
    const { ctx, routes } = harness({ unit })
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      let enabled = true
      await expect(
        activate(
          ctx,
          config(() => enabled),
        ),
      ).resolves.toBeUndefined()
      expect(routes).not.toContain(ORGANIZATION_ROUTE)
      expect(reads).not.toHaveBeenCalled()
      expect(routes).toContain('/dev-kit/api/directories')
      expect(routes.some((path) => path.startsWith('/dev-kit/assets/'))).toBe(true)
      enabled = false
      ctx.emit('loader/volatile-update', [['sessionOrganization']])
      enabled = true
      ctx.emit('loader/volatile-update', [['sessionOrganization']])
      // One event-loop barrier settles the rejected mount and its contained
      // report callback; no fixed sleep, actual CLI, or background service work.
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(routes).not.toContain(ORGANIZATION_ROUTE)
      expect(reads).not.toHaveBeenCalled()
      expect(unit.close).not.toHaveBeenCalled()
      expect(unhandled).toEqual([])
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
    }
  })
})

describe('常用模型 module', () => {
  it('serves the usage route only while its switch is on', async () => {
    const { ctx, routes } = harness()
    let enabled = true
    await activate(ctx, { modelFavorites: { get: () => enabled } as never })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(routes).toContain('/dev-kit/api/model-usage')
    expect(routes).toContain('/dev-kit/api/model-usage/remove')

    enabled = false
    ctx.emit('loader/volatile-update', [['modelFavorites']])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(routes).not.toContain('/dev-kit/api/model-usage')
    expect(routes).not.toContain('/dev-kit/api/model-usage/remove')

    enabled = true
    ctx.emit('loader/volatile-update', [['modelFavorites']])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(routes).toContain('/dev-kit/api/model-usage')
    expect(routes).toContain('/dev-kit/api/model-usage/remove')
  })

  it('keeps the route mounted when only the shown count changes', async () => {
    const { ctx, unit } = harness()
    await activate(ctx, { modelFavorites: { get: () => true } as never })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const opens = vi.spyOn(unit, 'loadAll')
    ctx.emit('loader/volatile-update', [['modelFavoritesCount']])
    await new Promise((resolve) => setTimeout(resolve, 20))
    // The route reads the count per request, so a count edit must not reopen the store.
    expect(opens).not.toHaveBeenCalled()
  })

  it('starts no module and no route when the switch is off at activation', async () => {
    const { ctx, routes } = harness()
    await activate(ctx, { modelFavorites: { get: () => false } as never })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(routes).not.toContain('/dev-kit/api/model-usage')
    expect(routes).not.toContain('/dev-kit/api/model-usage/remove')
  })
})

describe('directory observer single-flight', () => {
  const mockClock = () => {
    const base = Date.now()
    let current = base
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => current)
    return {
      advanceTo: (offsetMs: number) => {
        current = base + offsetMs
      },
      restore: () => spy.mockRestore(),
    }
  }
  const request = async (handler: RouteHandler) => {
    const response = { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() }
    await handler({ method: 'GET', url: '/dev-kit/api/directories?sessionId=seat' }, response)
    return response
  }
  const mockSnapshot = () => {
    const snapshot = vi.spyOn(DirectoryActivityService.prototype, 'snapshot').mockResolvedValue({
      revision: 'a'.repeat(24),
    } as never)
    const encode = vi.spyOn(DirectoryActivityService.prototype, 'encode').mockReturnValue('{}')
    return () => {
      snapshot.mockRestore()
      encode.mockRestore()
    }
  }

  it('shares one in-flight start between concurrent requests and stays reusable after a failed start', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered!: () => void
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve
    })
    const { ctx, handlers, directoryOpens } = harness({
      // The boot warm-up fails once, so no observer is retained when the routes arrive.
      directoryOpenFailures: 1,
      beforeDirectoryOpen: async () => {
        entered()
        await gate
      },
    })
    const clock = mockClock()
    const restoreSnapshot = mockSnapshot()
    try {
      await activate(ctx)
      expect((ctx.get('devKit') as DirectoryActivityService).isObserving).toBe(true)
      const warmupOpens = directoryOpens()
      expect(warmupOpens).toBe(1)
      const handler = handlers.get('/dev-kit/api/directories')
      expect(handler).toBeDefined()
      let settled = 0
      const send = async () => {
        const response = await request(handler!)
        settled += 1
        return response
      }
      clock.advanceTo(2_000)
      const first = send()
      const second = send()
      // Wait until the shared attempt is actually inside KV open before releasing it.
      await enteredPromise
      expect(settled).toBe(0)
      // Both requests wait on one observer start instead of opening two services.
      expect(directoryOpens()).toBe(warmupOpens + 1)
      release()
      const [one, two] = await Promise.all([first, second])
      expect(one.writeHead.mock.calls[0]![0]).toBe(200)
      expect(two.writeHead.mock.calls[0]![0]).toBe(200)
      expect(directoryOpens()).toBe(warmupOpens + 1)
      // The retry reused the already-registered service instead of colliding on provide().
      expect((ctx.get('devKit') as DirectoryActivityService).isObserving).toBe(true)
      expect(vi.mocked(DirectoryActivityService.prototype.snapshot).mock.calls).toHaveLength(2)
      // Once started, later requests reuse the same service.
      await request(handler!)
      expect(directoryOpens()).toBe(warmupOpens + 1)
      expect(vi.mocked(DirectoryActivityService.prototype.snapshot).mock.calls).toHaveLength(3)
    } finally {
      release()
      restoreSnapshot()
      clock.restore()
    }
  })

  it('backs off repeated failed starts until the retry window passes', async () => {
    const clock = mockClock()
    const restoreSnapshot = mockSnapshot()
    const { ctx, handlers, directoryOpens } = harness({
      // Warm-up and the first on-demand retry fail; the third open succeeds.
      directoryOpenFailures: 2,
    })
    try {
      await activate(ctx)
      expect(directoryOpens()).toBe(1)
      const handler = handlers.get('/dev-kit/api/directories')!
      // Inside the failure window a request is rejected without attempting KV again.
      expect((await request(handler)).writeHead.mock.calls[0]![0]).toBe(503)
      expect(directoryOpens()).toBe(1)
      clock.advanceTo(2_000)
      expect((await request(handler)).writeHead.mock.calls[0]![0]).toBe(503)
      expect(directoryOpens()).toBe(2)
      clock.advanceTo(2_500)
      expect((await request(handler)).writeHead.mock.calls[0]![0]).toBe(503)
      expect(directoryOpens()).toBe(2)
      clock.advanceTo(4_000)
      expect((await request(handler)).writeHead.mock.calls[0]![0]).toBe(200)
      expect(directoryOpens()).toBe(3)
      expect((ctx.get('devKit') as DirectoryActivityService).isObserving).toBe(true)
    } finally {
      restoreSnapshot()
      clock.restore()
    }
  })

  it('closes an opened unit when loading fails so a later retry can reopen', async () => {
    const clock = mockClock()
    const restoreSnapshot = mockSnapshot()
    let failLoad = true
    let openUnit: KvUnit | undefined
    const closes: Array<ReturnType<typeof vi.fn>> = []
    const factory = () => {
      if (openUnit) throw new Error('dev_kit unit already open')
      const base = memoryUnit()
      const failThisLoad = failLoad
      failLoad = false
      const close = vi.fn(async () => {
        openUnit = undefined
        await base.close()
      })
      const unit: KvUnit = {
        ...base,
        loadAll: vi.fn(async () => {
          if (failThisLoad) throw new Error('derived index unreadable')
          return base.loadAll()
        }),
        close,
      }
      openUnit = unit
      closes.push(close)
      return unit
    }
    const { ctx, handlers, directoryOpens } = harness({ directoryUnitFactory: factory })
    try {
      await activate(ctx)
      expect(directoryOpens()).toBe(1)
      expect(closes).toHaveLength(1)
      // The failed load closes its unit immediately so the next open is not rejected.
      expect(closes[0]).toHaveBeenCalledOnce()
      clock.advanceTo(2_000)
      const response = await request(handlers.get('/dev-kit/api/directories')!)
      expect(response.writeHead.mock.calls[0]![0]).toBe(200)
      expect(directoryOpens()).toBe(2)
      expect(closes).toHaveLength(2)
      expect(closes[0]).toHaveBeenCalledOnce()
      expect(closes[1]).not.toHaveBeenCalled()
    } finally {
      restoreSnapshot()
      clock.restore()
    }
  })

  it('keeps observation off when the switch turns off while the first start is in flight', async () => {
    let enabled = true
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered!: () => void
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve
    })
    const { ctx } = harness({
      beforeDirectoryOpen: async () => {
        entered()
        await gate
      },
    })
    const activation = activate(ctx, { directoryMenu: { get: () => enabled } as never })
    try {
      await enteredPromise
      enabled = false
      release()
      await activation
      const service = ctx.get('devKit') as DirectoryActivityService
      expect(service.isObserving).toBe(false)
    } finally {
      release()
    }
  })

  it('applies a toggle off that arrives before a retry start completes', async () => {
    let enabled = false
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered!: () => void
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve
    })
    const { ctx } = harness({
      beforeDirectoryOpen: async () => {
        entered()
        await gate
      },
    })
    try {
      await activate(ctx, { directoryMenu: { get: () => enabled } as never })
      enabled = true
      ctx.emit('loader/volatile-update', [['directoryMenu']])
      await enteredPromise
      enabled = false
      ctx.emit('loader/volatile-update', [['directoryMenu']])
      release()
      const service = ctx.get('devKit') as DirectoryActivityService
      await service.start()
      expect(service.isObserving).toBe(false)
    } finally {
      release()
    }
  })

  it('refuses to retry through a stale route handler after disposal', async () => {
    const clock = mockClock()
    const { ctx, handlers, directoryOpens } = harness({ directoryOpenFailures: 1 })
    try {
      await activate(ctx)
      const handler = handlers.get('/dev-kit/api/directories')!
      await ctx.fiber.dispose()
      clock.advanceTo(2_000)
      const response = { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() }
      await handler({ method: 'GET', url: '/dev-kit/api/directories?sessionId=seat' }, response)
      expect(response.writeHead.mock.calls[0]![0]).toBe(503)
      expect(directoryOpens()).toBe(1)
    } finally {
      clock.restore()
    }
  })

  it('closes the opened unit when disposal races a pending retry', async () => {
    const clock = mockClock()
    let openUnit: KvUnit | undefined
    const closes: Array<ReturnType<typeof vi.fn>> = []
    const factory = () => {
      if (openUnit) throw new Error('dev_kit unit already open')
      const base = memoryUnit()
      const close = vi.fn(async () => {
        openUnit = undefined
        await base.close()
      })
      const unit: KvUnit = { ...base, close }
      openUnit = unit
      closes.push(close)
      return unit
    }
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered!: () => void
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve
    })
    const { ctx, handlers, directoryOpens } = harness({
      directoryOpenFailures: 1,
      directoryUnitFactory: factory,
      beforeDirectoryOpen: async () => {
        entered()
        await gate
      },
    })
    try {
      await activate(ctx)
      const service = ctx.get('devKit') as unknown as { closing: boolean }
      clock.advanceTo(2_000)
      const response = { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() }
      const pending = Promise.resolve(
        handlers.get('/dev-kit/api/directories')!(
          { method: 'GET', url: '/dev-kit/api/directories?sessionId=seat' },
          response,
        ),
      )
      await enteredPromise
      const disposing = ctx.fiber.dispose()
      await vi.waitFor(() => expect(service.closing).toBe(true))
      release()
      await Promise.allSettled([pending, disposing])
      expect(directoryOpens()).toBe(2)
      expect(closes).toHaveLength(1)
      expect(closes[0]).toHaveBeenCalledOnce()
      expect(response.writeHead.mock.calls[0]![0]).toBe(503)
    } finally {
      release()
      clock.restore()
    }
  })
})

describe('RPX Host registration and filesystem seams', () => {
  it('discovers recognized directories through the Host FS and refuses failed/symlink probes without guessing', async () => {
    const { ctx } = harness()
    const path = join(home, 'project')
    const snapshot = vi.spyOn(DirectoryActivityService.prototype, 'snapshot').mockResolvedValue({
      workspaceRoot: home,
      agents: [
        {
          directories: [
            { path, presence: 'present' },
            { path: '/ignored', presence: 'removed' },
          ],
        },
      ],
    } as never)
    let mode: 'file' | 'ts-only' | 'missing' | 'symlink' | 'outside' | 'unavailable' = 'file'
    ctx.set('fs', {
      resolve: async (value: string) => ({ targetKey: value, displayPath: value }),
      processPath: (target: { targetKey: string }) => target.targetKey,
      stat: async () => (mode === 'unavailable' ? undefined : { type: 'directory' }),
      lstat: async (value: string) =>
        mode === 'missing' || (mode === 'ts-only' && !value.endsWith('rpx.config.ts'))
          ? undefined
          : { type: mode === 'symlink' ? 'symlink' : 'file' },
      contains: () => mode !== 'outside',
    })
    try {
      await activate(ctx, { rpx: { enabled: true, stateDirectory: join(home, 'missing-rpx-state') } })
      const register = vi.mocked(ctx.webServer.register)
      expect(
        register.mock.calls.filter(([route]) => route.path.startsWith('/dev-kit/api/rpx')).map(([route]) => route.path),
      ).toEqual(['/dev-kit/api/rpx'])
      const entry = register.mock.calls.find(([route]) => route.path === '/dev-kit/api/rpx')![0]
      const handler = (entry as unknown as { handler: (req: any, res: any) => Promise<void> }).handler
      const request = async () => {
        const response = { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() }
        await handler({ method: 'GET', url: '/dev-kit/api/rpx?sessionId=seat' }, response)
        const status = response.writeHead.mock.calls[0]![0]
        return { status, body: JSON.parse(response.end.mock.calls[0]![0]) }
      }
      const initial = await request()
      expect(initial.status).toBe(200)
      expect(initial.body.directories.map((d: { path: string }) => d.path).sort()).toEqual([home, path].sort())
      expect(initial.body.directories.every((d: { hasConfig: boolean }) => d.hasConfig)).toBe(true)
      expect(
        initial.body.directories.every(
          (d: { path: string; configPath: string | null }) => d.configPath === join(d.path, 'rpx.config.yaml'),
        ),
      ).toBe(true)
      // A project that only keeps the legacy TypeScript config still gets its real path.
      mode = 'ts-only'
      expect(
        (await request()).body.directories.every(
          (d: { path: string; configPath: string | null }) => d.configPath === join(d.path, 'rpx.config.ts'),
        ),
      ).toBe(true)
      mode = 'missing'
      expect((await request()).body.directories).toEqual([])
      mode = 'symlink'
      const symlink = await request()
      expect(symlink.body.partial).toBe(true)
      expect(symlink.body.issues).toContain('config-unavailable')
      mode = 'outside'
      expect((await request()).body.issues).toContain('config-unavailable')
      // An unresolvable root must not erase the whole badge list: it degrades to a
      // partial result whose remaining directories stay usable.
      mode = 'unavailable'
      const unavailable = await request()
      expect(unavailable.status).toBe(200)
      expect(unavailable.body.directories).toEqual([])
      expect(unavailable.body.partial).toBe(true)
      expect(unavailable.body.issues).toContain('cwd-unavailable')
      // A failed session snapshot still fails the request: without it the scope is unknown.
      snapshot.mockRejectedValueOnce(new Error('snapshot unavailable') as never)
      expect((await request()).status).toBe(503)
    } finally {
      snapshot.mockRestore()
    }
  })

  it('registers only the summary route across volatile toggles, without duplicates, and releases it on unload', async () => {
    const { ctx, routes } = harness()
    const rpxRoutes = () => routes.filter((path) => path.startsWith('/dev-kit/api/rpx'))
    let enabled = false
    await activate(ctx, { rpx: { get: () => ({ enabled, stateDirectory: '' }) } as never })
    expect(rpxRoutes()).toEqual([])
    enabled = true
    ctx.emit('loader/volatile-update', [['rpx']])
    ctx.emit('loader/volatile-update', [['rpx']])
    expect(rpxRoutes()).toEqual(['/dev-kit/api/rpx'])
    enabled = false
    ctx.emit('loader/volatile-update', [['rpx']])
    expect(rpxRoutes()).toEqual([])
    enabled = true
    ctx.emit('loader/volatile-update', [['rpx']])
    expect(rpxRoutes()).toEqual(['/dev-kit/api/rpx'])
    await ctx.fiber.dispose()
    expect(rpxRoutes()).toEqual([])
  })
})

describe('session docs convention lifecycle', () => {
  /** A shell environment registry that records every contributor and its release. */
  function shellEnv() {
    const releases: Array<ReturnType<typeof vi.fn>> = []
    const register = vi.fn(() => {
      const release = vi.fn()
      releases.push(release)
      return release
    })
    return { register, releases }
  }

  it('publishes the directory variable and re-publishes it after a switch change', async () => {
    // The switch disposes and re-applies: the replacement registers the same
    // contributor name, which the registry refuses while the old one is live.
    const { ctx } = harness()
    const env = shellEnv()
    ctx.set('shellEnv', env as never)
    let enabled = true
    await activate(ctx, { docsSkill: { get: () => enabled } as never })
    await vi.waitFor(() => expect(env.register).toHaveBeenCalledTimes(1))
    expect(env.releases[0]).not.toHaveBeenCalled()

    enabled = false
    ctx.emit('loader/volatile-update', [['docsSkill']])
    await vi.waitFor(() => expect(env.releases[0]).toHaveBeenCalledTimes(1))

    enabled = true
    ctx.emit('loader/volatile-update', [['docsSkill']])
    await vi.waitFor(() => expect(env.register).toHaveBeenCalledTimes(2))
    expect(env.releases[1]).not.toHaveBeenCalled()

    await ctx.fiber.dispose()
    expect(env.releases[1]).toHaveBeenCalledTimes(1)
  })

  it('does not publish while the switch is off', async () => {
    const { ctx } = harness()
    const env = shellEnv()
    ctx.set('shellEnv', env as never)
    await activate(ctx, { docsSkill: { get: () => false } as never })
    expect(env.register).not.toHaveBeenCalled()
  })
})
