import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { admissionFor } from './admission.js'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-client-connection'
import { DIRECTORIES_ROUTE, DIRECTORY_SUMMARY_ROUTE } from './types.js'
import { DirectoryActivityService } from './directory-activity/service.js'
import { directoryRoute, directorySummaryRoute } from './directory-activity/routes.js'
import { directoryLockRoute } from './directory-lock/routes.js'
import { DirectoryLockStore } from './directory-lock/store.js'
import { DIRECTORY_LOCK_ROUTE } from './directory-lock/types.js'
import { registerClientAssets } from './client-assets.js'
import { CodeServerConfig } from './code-server-config.js'
import {
  IdleRestartConfigSchema,
  integrateMaintenance,
  type IdleRestartConfig as IdleRestartConfigValue,
} from './maintenance/index.js'
import { registerDocsSessionEnv, type ShellEnvLike } from './session-docs/env.js'
import type { SubagentTreesLike } from './session-docs/root.js'
import type { SessionsLike, WorkspaceRegistryLike } from './session-docs/workspace.js'
import { DOC_ROUTE, SITE_ROUTE, docsRoutes } from './session-docs/routes.js'
import { createSessionDocsService } from './session-docs/service.js'
import { registerDocsSkill } from './session-docs/site.js'
import { commandsRoute } from './quick-commands/routes.js'
import { CommandStore } from './quick-commands/store.js'
import { COMMANDS_ROUTE } from './quick-commands/types.js'
import { GwmConfigSchema, type GwmConfig as GwmConfigValue } from './gwm/config.js'
import { NetworkConfigSchema } from './network/config.js'
import type { NetworkConfig as NetworkConfigValue } from './network/types.js'
import { integrateNetwork } from './network/index.js'
import { integrateGwm } from './gwm/index.js'
import { integrateRepositories, RepositoryIndexService } from './repositories/index.js'
import { registerModelUsage } from './model-usage/index.js'
import { MODEL_USAGE_LIMITS } from './model-usage/types.js'
import { RpxConfigSchema, type RpxConfig as RpxConfigValue } from './rpx/config.js'
import {
  SidebarDefaultConfigSchema,
  type SidebarDefaultConfig as SidebarDefaultConfigValue,
} from './sidebar-default/config.js'
import { RPX_ROUTE } from './rpx/types.js'
import { rpxRoute } from './rpx/routes.js'
import { RPX_CONFIG_FILES, createRpxSummaryReader, rpxConfigReader, type RpxSessionScope } from './rpx/service.js'
import { registerSessionOrganizationData } from './session-organization/module.js'
import { createOrganizationReadiness } from './session-organization/lifecycle.js'
import { registerOrganizationModelModule } from './session-organization/model-module.js'
import { registerOrganizationCatalog } from './session-organization/catalog-module.js'
import {
  SessionOrganizationModelConfigSchema,
  resolveSessionOrganizationModelPolicy,
  type SessionOrganizationModelConfig,
} from './session-organization/config.js'

export const name = 'dev-kit'
export const inject = [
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
]
export interface Config {
  enabled?: boolean
  storageBackend?: string
  maxIntervals?: number
  maxSessions?: number
  codeServer?: CodeServerConfig
  menuInHeader?: boolean
  menuInSessionMenu?: boolean
  menuInComposer?: boolean
  /** Only list checkouts inside the workspace; outside repositories are reached, not owned. */
  workspaceOnly?: boolean
  /** The Agent file tree tab in better-sidebar's side card. */
  agentFileTree?: boolean
  idleRestart?: IdleRestartConfigValue
  showTerminalAction?: boolean
  showCodeServerAction?: boolean
  /** Right-panel tab for code-server. */
  codeServerSidebarTab?: boolean
  /** Conversation View tab for code-server; opt-in. */
  codeServerView?: boolean
  quickCommands?: boolean
  gwm?: GwmConfigValue
  network?: NetworkConfigValue
  /** RPX read-only service entry inside the Agent file tree. */
  rpx?: RpxConfigValue
  /** The right Sidebar's default state: auto-expand and the page it lands on. */
  sidebarDefault?: SidebarDefaultConfigValue
  /** Register the session-docs convention skill. Off leaves the viewer working. */
  docsSkill?: boolean
  /** Recent-directory menu: the header button, the Session “More” item and its dialog. */
  directoryMenu?: boolean
  /** Uncommitted/ahead/behind badges inside the directory rows. */
  gitStatus?: boolean
  /** Agent ownership tags inside the directory rows. */
  agentMarkers?: boolean
  /** The session-docs viewer tab. Off unregisters both routes and stops reading the workspace. */
  sessionDocs?: boolean
  /** The outline tab. Off keeps the tab type unregistered. */
  outline?: boolean
  /** The repository index behind composer repository references. Off unregisters its route. */
  repositories?: boolean
  /** Session handoff: the composer button, the Session-menu row and the dialog. Off hides all three. */
  handoff?: boolean
  /** 常用模型 rows in the model menu. Off stops counting, serving and showing them. */
  modelFavorites?: boolean
  /** How many favorites the menu shows; the ranking itself always keeps more. */
  modelFavoritesCount?: number
  /** Phone navigation: the swipe gestures that open the drawer and the side card. */
  mobileNav?: boolean
  /** Widen the phone's session drawer to the frame's own maximum. */
  mobileDrawerWidth?: boolean
  /** The way out drawn for an expanded side card. */
  mobileSideCardClose?: boolean
  /** The phone's "previous question" control above the return-to-bottom one. */
  questionJump?: boolean
  /** Remember the desktop left Sidebar width in this browser across reloads. */
  sidebarWidthMemory?: boolean
  /**
   * Draw the official session list in a minimal shell instead of DevKit's sidebar shell.
   * The registry allows one occupant per seat, so this is the manual escape hatch when
   * DevKit's shell misbehaves; it does not depend on that shell's code working.
   */
  officialSidebar?: boolean
  /**
   * Hide the native Sessions tab from DevKit's view strip, leaving only the registered views.
   * Display only: the official session list stays mounted and is shown again whenever no other
   * view can render.
   */
  hideSessionTab?: boolean
  /** Classified view, owned task sets and assignment data. Off unregisters and drains them. */
  sessionOrganization?: boolean
  /** Show root-scope secondary row metadata; off keeps the native single-line density. */
  sessionOrganizationDetails?: boolean
  /** Explicit automatic-provider opt-in; never disables a competing title provider. */
  sessionOrganizationAutomatic?: boolean
  /** Permit automatic requests to create task sets; batch requests also require explicit permission. */
  sessionOrganizationAllowCreate?: boolean
  sessionOrganizationModel?: SessionOrganizationModelConfig
}
export const Config = z.object({
  enabled: z.boolean().default(true),
  storageBackend: z.string().min(1).default('json'),
  maxIntervals: z.number().step(1).min(1).max(10_000).default(10_000),
  maxSessions: z.number().step(1).min(1).max(256).default(256),
  codeServer: CodeServerConfig.volatile(),
  menuInHeader: z.boolean().default(false).volatile(),
  menuInSessionMenu: z.boolean().default(false).volatile(),
  menuInComposer: z.boolean().default(true).volatile(),
  workspaceOnly: z.boolean().default(true).volatile(),
  agentFileTree: z.boolean().default(true).volatile(),
  idleRestart: IdleRestartConfigSchema.volatile(),
  showTerminalAction: z.boolean().default(true).volatile(),
  showCodeServerAction: z.boolean().default(true).volatile(),
  // Browser-only surfaces: the client draws both, the Host keeps the leaves readable so the
  // settings form and the plugin snapshot see the same values.
  codeServerSidebarTab: z.boolean().default(true).volatile(),
  codeServerView: z.boolean().default(false).volatile(),
  quickCommands: z.boolean().default(true).volatile(),
  gwm: GwmConfigSchema.volatile(),
  network: NetworkConfigSchema.volatile(),
  rpx: RpxConfigSchema.volatile(),
  // Browser-only: the rows are drawn by the client half, so the Host keeps the
  // leaves readable for the settings form and for the plugin's own snapshot only.
  sidebarDefault: SidebarDefaultConfigSchema.volatile(),
  docsSkill: z.boolean().default(true).volatile(),
  directoryMenu: z.boolean().default(true).volatile(),
  gitStatus: z.boolean().default(true).volatile(),
  agentMarkers: z.boolean().default(true).volatile(),
  sessionDocs: z.boolean().default(true).volatile(),
  outline: z.boolean().default(true).volatile(),
  repositories: z.boolean().default(true).volatile(),
  handoff: z.boolean().default(true).volatile(),
  modelFavorites: z.boolean().default(true).volatile(),
  sessionOrganization: z.boolean().default(false).volatile(),
  sessionOrganizationDetails: z.boolean().default(false).volatile(),
  sessionOrganizationAutomatic: z.boolean().default(false).volatile(),
  sessionOrganizationAllowCreate: z.boolean().default(false).volatile(),
  // Fixed child paths own volatile references; an enclosing volatile row is forbidden.
  sessionOrganizationModel: SessionOrganizationModelConfigSchema,
  // The settings page offers 3/5/8 and starts at 8; the range stays open so a
  // hand-written value is still read instead of being rejected as unreadable.
  modelFavoritesCount: z
    .number()
    .step(1)
    .min(1)
    .max(MODEL_USAGE_LIMITS.favorites)
    .default(MODEL_USAGE_LIMITS.defaultFavorites)
    .volatile(),
  // Browser-only: the row is drawn by the client half, so the Host keeps the leaf
  // readable for the settings form and for the plugin's own snapshot only.
  mobileNav: z.boolean().default(true).volatile(),
  mobileDrawerWidth: z.boolean().default(true).volatile(),
  mobileSideCardClose: z.boolean().default(true).volatile(),
  questionJump: z.boolean().default(true).volatile(),
  // Off by default: it overrides a shell layout value, so it is a choice.
  sidebarWidthMemory: z.boolean().default(false).volatile(),
  // Off by default: DevKit's shell is the product; the minimal one is the escape hatch.
  officialSidebar: z.boolean().default(false).volatile(),
  // Browser-only: the strip is drawn by the client half, so the Host keeps the leaf readable
  // for the settings form and for the plugin's own snapshot only.
  hideSessionTab: z.boolean().default(false).volatile(),
})

/**
 * Read one volatile leaf for a Host-side decision.
 *
 * A `.volatile()` leaf reaches `apply()` as a reference whose `get()` holds the
 * value the settings form last committed, so comparing the reference itself to
 * `false` would silently ignore every saved toggle.
 */
function liveValue<T>(value: T | undefined, fallback: T): T {
  if (typeof value === 'object' && value !== null && typeof (value as { get?: unknown }).get === 'function')
    return (value as unknown as { get: () => T | undefined }).get() ?? fallback
  return value ?? fallback
}

export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  if (config.enabled === false) return
  // The sidebar seat has one occupant and the client must choose it before first paint,
  // while the settings form is still `loading`. The same shape the shipped plugins use
  // (`ctx.on('webserver/index-inject')`) carries the boot value; a live toggle still
  // arrives through the client's config form.
  ctx.on('webserver/index-inject', (table) => {
    table.push({
      kind: 'global',
      name: '__DSH_DEV_KIT__',
      value: {
        officialSidebar: liveValue(config.officialSidebar, false),
        hideSessionTab: liveValue(config.hideSessionTab, false),
      },
    })
  })
  // Every module reads its own live switch: the settings form commits volatile leaves
  // into these references, so a saved toggle takes effect without a plugin reload.
  const on = {
    directoryMenu: () => liveValue(config.directoryMenu, true),
    gitStatus: () => liveValue(config.gitStatus, true),
    quickCommands: () => liveValue(config.quickCommands, true),
    sessionDocs: () => liveValue(config.sessionDocs, true),
    docsSkill: () => liveValue(config.docsSkill, true),
    modelFavorites: () => liveValue(config.modelFavorites, true),
    sessionOrganization: () => liveValue(config.sessionOrganization, false),
    repositories: () => liveValue(config.repositories, true),
    handoff: () => liveValue(config.handoff, true),
    modelFavoritesCount: () => liveValue(config.modelFavoritesCount, MODEL_USAGE_LIMITS.defaultFavorites),
  }
  /**
   * The directory observer is created on first demand. While its module is off the
   * plugin has not even opened the storage backend, so a disabled module costs
   * nothing; turning it back on rehydrates from the persisted index.
   */
  let directory: DirectoryActivityService | undefined
  /** Created on first demand and reused across a failed start: a second instance would collide on the service registration. */
  let creating: DirectoryActivityService | undefined
  /** The start in flight, shared by callers that arrive before the first one settles. */
  let starting: Promise<DirectoryActivityService> | undefined
  /** Failed starts back off briefly so a polling route does not retry KV on every request. */
  const observerRetryDelayMs = 1_000
  let lastObserverError: unknown
  let retryObserverAt = 0
  const observer = async (): Promise<DirectoryActivityService> => {
    if (directory) return directory
    if (starting) return starting
    if (lastObserverError !== undefined && Date.now() < retryObserverAt) throw lastObserverError
    const attempt = (async () => {
      try {
        creating ??= new DirectoryActivityService(
          ctx,
          {
            storageBackend: config.storageBackend ?? 'json',
            maxIntervals: config.maxIntervals ?? 10_000,
            maxSessions: config.maxSessions ?? 256,
          },
          { gitEnabled: on.gitStatus, observing: on.directoryMenu() },
        )
        await creating.start()
        // A toggle that lands while the service is starting wins over the constructor snapshot.
        creating.setObserving(on.directoryMenu())
        directory = creating
        lastObserverError = undefined
        retryObserverAt = 0
        return creating
      } catch (error) {
        lastObserverError = error
        retryObserverAt = Date.now() + observerRetryDelayMs
        throw error
      }
    })()
    starting = attempt
    try {
      // Concurrent routes and the boot warm-up share one start instead of racing two
      // services over the same storage; a failed start leaves the next request to retry.
      return await attempt
    } finally {
      if (starting === attempt) starting = undefined
    }
  }
  /**
   * A settings toggle or an optional capability must never be able to end the Host
   * process. Every fire-and-forget path goes through this, so a rejected promise is a
   * logged warning instead of an unhandled rejection.
   */
  const guarded = (label: string, run: () => Promise<unknown>): void => {
    void run().catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : 'failed'
      ctx.logger.warn(`dev-kit: ${label} is unavailable (${reason})`)
    })
  }
  /** Same containment for an awaited capability: one module failing must not stop the rest. */
  const guardedAsync = async <T>(label: string, run: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await run()
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'failed'
      ctx.logger.warn(`dev-kit: ${label} is unavailable (${reason})`)
      return undefined
    }
  }
  type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void> | void
  /**
   * Bind a route to whichever observer exists now, and answer 404 while the module
   * is off — a disabled module must not wake the observer just to say no.
   */
  const observedRoute = (build: (service: DirectoryActivityService) => Handler): Handler => {
    let bound: { service: DirectoryActivityService; handler: Handler } | undefined
    return async (request, response) => {
      if (!on.directoryMenu()) {
        response.writeHead(404)
        response.end()
        return
      }
      let service: DirectoryActivityService
      try {
        service = await observer()
      } catch {
        // The observer owns no partial state; report a retryable refusal, never a 500.
        response.writeHead(503, { 'Content-Type': 'application/json' })
        response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ error: 'unavailable' }))
        return
      }
      if (bound?.service !== service) bound = { service, handler: build(service) }
      return bound.handler(request, response)
    }
  }
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: DIRECTORIES_ROUTE,
        // Newer Hosts default a route to `required`; this plugin admits its own principal
        // through `ctx.connection`, so the Host must not pre-authenticate the request.
        auth: 'anonymous',
        handler: observedRoute((service) => directoryRoute(admissionFor(ctx), service)),
      }),
    'dev-kit: directory route',
  )
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: DIRECTORY_SUMMARY_ROUTE,
        auth: 'anonymous',
        handler: observedRoute((service) => directorySummaryRoute(admissionFor(ctx), service)),
      }),
    'dev-kit: directory summary route',
  )
  if (on.directoryMenu()) await guardedAsync('directory menu', () => observer())
  registerClientAssets(ctx)
  await guardedAsync('idle restart', () => integrateMaintenance(ctx, config.idleRestart))

  /** Mount/unmount one optional capability and re-apply it on its own switch. */
  const mounted: Array<() => void> = []
  const unmountAll = (): void => {
    for (const release of mounted.splice(0).reverse()) release()
  }
  ctx.effect(() => unmountAll, 'dev-kit: module mounts')

  // Session docs read the workspace only; they never write into it. Off means the
  // service is never created and neither route is registered.
  let releaseDocs: (() => void) | undefined
  const syncSessionDocs = (): void => {
    if (on.sessionDocs()) {
      if (releaseDocs) return
      const service = createSessionDocsService(ctx)
      const routes = docsRoutes(admissionFor(ctx), service)
      const releases = [
        ctx.webServer.register({ kind: 'exact', path: SITE_ROUTE, auth: 'anonymous', handler: routes.site }),
        ctx.webServer.register({ kind: 'exact', path: DOC_ROUTE, auth: 'anonymous', handler: routes.doc }),
      ]
      releaseDocs = () => {
        for (const release of releases) release()
      }
      mounted.push(releaseDocs)
      return
    }
    if (!releaseDocs) return
    releaseDocs()
    releaseDocs = undefined
  }
  syncSessionDocs()

  // Repository references read the workspace and never write into it; the picker's own
  // recency record is the only thing written, and only while this module is on. Off
  // means the index service is never created, no walk ever runs and both routes 404.
  let releaseRepositories: (() => void) | undefined
  let repositoriesPending = false
  const repositoryIndex = new RepositoryIndexService()
  const syncRepositories = async (): Promise<void> => {
    if (on.repositories()) {
      if (releaseRepositories || repositoriesPending) return
      repositoriesPending = true
      try {
        const release = await integrateRepositories(ctx, repositoryIndex, {
          storageBackend: config.storageBackend ?? 'json',
        })
        // A toggle during the await must win over the mount that just finished.
        if (!on.repositories()) {
          release()
          return
        }
        releaseRepositories = release
        mounted.push(release)
      } finally {
        // A failed mount must stay retryable: the next toggle re-enters here.
        repositoriesPending = false
      }
      return
    }
    if (!releaseRepositories) return
    releaseRepositories()
    releaseRepositories = undefined
  }
  await guardedAsync('repositories', () => syncRepositories())

  // The convention is a runtime skill: in memory, hidden from the model catalog,
  // so it is cited by other skills rather than advertised on its own. Its directory
  // owner reaches the Agent's shell as a `DSH_*` fact, because the Agent writes the
  // files itself and cannot resolve a tree root the way the viewer does.
  const applyDocsSkill = (): (() => void | Promise<void>) | undefined => {
    const releases: Array<() => void | Promise<void>> = []
    const skill = registerDocsSkill(
      // Optional capability: a Host without the skill registry still serves docs.
      // `skills` is a declared inject, so the registry is present on any Host
      // that activates this plugin.
      ctx.skills,
      on.docsSkill(),
    )
    if (!skill.registered && skill.reason && skill.reason !== 'disabled') {
      ctx.logger?.warn?.(`dev-kit: session docs skill not registered (${skill.reason})`)
    }
    if (skill.dispose) releases.push(skill.dispose)
    if (on.docsSkill()) {
      // The shell environment registry may be provided after this plugin, so wait
      // for it rather than sampling it now. A Host without it never publishes the
      // variable, and the skill still describes the directory.
      const waiting = ctx.inject(['shellEnv'], (scope) => {
        const env = registerDocsSessionEnv({
          shellEnv: scope.get('shellEnv') as ShellEnvLike | undefined,
          subagents: () => ctx.get('subagents') as SubagentTreesLike | undefined,
          registry: () => ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined,
          sessions: () => ctx.get('sessions') as SessionsLike | undefined,
          enabled: on.docsSkill(),
          warn: (message) => ctx.logger?.warn?.(message),
        })
        if (env.reason !== undefined && env.reason !== 'disabled') {
          ctx.logger?.warn?.(`dev-kit: session docs env not published (${env.reason})`)
        }
        const release = env.release
        if (release) scope.effect(() => release, 'dev-kit: session docs env')
      })
      // Awaiting this matters: a switch change re-registers the same contributor
      // name, which the registry refuses while the previous one is still live.
      releases.push(() =>
        waiting.dispose().then(
          () => undefined,
          () => undefined,
        ),
      )
    }
    if (releases.length === 0) return undefined
    return async () => {
      // Reverse order without mutating, so a repeated call releases in the same order.
      for (let index = releases.length - 1; index >= 0; index -= 1) await releases[index]!()
    }
  }
  let disposeDocsSkill = applyDocsSkill()

  // The operator's pinned directory is user state, so its KV and route exist only while
  // the directory module is on. It never reads Session events and never derives a path.
  let releaseLock: (() => void) | undefined
  let lockPending = false
  const syncDirectoryLock = async (): Promise<void> => {
    if (on.directoryMenu()) {
      if (releaseLock || lockPending) return
      lockPending = true
      try {
        const release = await registerDirectoryLock(ctx, config)
        // A toggle during the await must win over the mount that just finished.
        if (!on.directoryMenu()) {
          release?.()
          return
        }
        if (!release) return
        releaseLock = release
        mounted.push(release)
      } finally {
        // A failed mount must stay retryable: the next toggle re-enters here.
        lockPending = false
      }
      return
    }
    if (!releaseLock) return
    releaseLock()
    releaseLock = undefined
  }
  await guardedAsync('directory lock', () => syncDirectoryLock())

  // Quick commands own a KV store and five routes; both exist only while the module is on.
  let releaseCommands: (() => void) | undefined
  let commandsPending = false
  const syncQuickCommands = async (): Promise<void> => {
    if (on.quickCommands()) {
      if (releaseCommands || commandsPending) return
      commandsPending = true
      try {
        const release = await registerQuickCommands(ctx, config, observer)
        // A toggle during the await must win over the mount that just finished.
        if (!on.quickCommands()) {
          release?.()
          return
        }
        if (!release) return
        releaseCommands = release
        mounted.push(release)
      } finally {
        // A failed mount must stay retryable: the next toggle re-enters here.
        commandsPending = false
      }
      return
    }
    if (!releaseCommands) return
    releaseCommands()
    releaseCommands = undefined
  }
  await guardedAsync('quick commands', () => syncQuickCommands())

  // 常用模型 owns the usage counters and their one read route; both exist only while
  // the module is on, so switching it off stops counting instead of hiding a list.
  let releaseFavorites: (() => void) | undefined
  let favoritesPending = false
  const syncModelFavorites = async (): Promise<void> => {
    if (on.modelFavorites()) {
      if (releaseFavorites || favoritesPending) return
      favoritesPending = true
      try {
        const release = await registerModelUsage(ctx, {
          storageBackend: config.storageBackend ?? 'json',
          // The route reads the count per request, so changing it needs no remount.
          favoriteCount: on.modelFavoritesCount,
        })
        // A toggle during the await must win over the mount that just finished.
        if (!on.modelFavorites()) {
          release?.()
          return
        }
        if (!release) return
        releaseFavorites = release
        mounted.push(release)
      } finally {
        // A failed mount must stay retryable: the next toggle re-enters here.
        favoritesPending = false
      }
      return
    }
    if (!releaseFavorites) return
    releaseFavorites()
    releaseFavorites = undefined
  }
  await guardedAsync('model favorites', () => syncModelFavorites())

  // RPX 入口：开关关闭时连路由都不注册，客户端也就无从请求。
  // 这里只读登记文件并给出已准入目录的配置候选路径；配置解析、运行态和启停
  // 全部由嵌入的 rpx 页面负责，DevKit 不再执行 CLI。
  const readRpxConfig = rpxConfigReader(config.rpx)
  let releaseRpx: (() => void) | undefined
  const syncRpx = (): void => {
    if (readRpxConfig().enabled) {
      if (releaseRpx) return
      // 与目录树同源：只认本 Session 快照里 present 的 checkout，不接受任意路径。
      const readRpxScope = async (sessionId: string): Promise<RpxSessionScope> => {
        const snapshot = await (await observer()).snapshot(sessionId)
        const paths = new Set<string>()
        // observer 的 snapshot 本身有总项预算；reader 再核对 distinct root 预算。
        for (const agent of snapshot.agents)
          for (const directory of agent.directories) if (directory.presence === 'present') paths.add(directory.path)
        return { roots: [...paths], workspaceRoot: snapshot.workspaceRoot }
      }
      const canonicalRpxDirectory = async (path: string): Promise<string> => {
        const target = await ctx.fs.resolve(path)
        const info = await ctx.fs.stat(target)
        if (info?.type !== 'directory') throw new Error('RPX directory is unavailable')
        return ctx.fs.processPath(target)
      }
      const reader = createRpxSummaryReader({
        getConfig: readRpxConfig,
        readCheckouts: readRpxScope,
        canonicalDirectory: canonicalRpxDirectory,
        // 只判断存在，拒绝最终 symlink；读取/执行配置不属于只读探测。
        // 按 rpx 的发现顺序探测 rpx.config.yaml、rpx.config.yml 与旧版 rpx.config.ts。
        // 不吞掉权限/I/O 失败，reader 会把它标为 partial/config-unavailable。
        findConfig: async (path) => {
          const directory = await ctx.fs.resolve(path)
          for (const filename of RPX_CONFIG_FILES) {
            const candidate = join(path, filename)
            const info = await ctx.fs.lstat(candidate)
            if (info === undefined) continue
            if (info.type === 'symlink') throw new Error('RPX config symlink is unavailable')
            const file = await ctx.fs.resolve(candidate)
            if (!ctx.fs.contains(directory, file)) throw new Error('RPX config is outside its directory')
            if (info.type === 'file') return filename
          }
          return null
        },
      })
      // 只读发现一条路由：配置解析、轮询与启停完全由嵌入的 rpx 页面拥有。
      releaseRpx = ctx.webServer.register({
        kind: 'exact',
        path: RPX_ROUTE,
        auth: 'anonymous',
        handler: rpxRoute(admissionFor(ctx), reader),
      })
      return
    }
    releaseRpx?.()
    releaseRpx = undefined
  }
  syncRpx()
  // 路由随插件卸载而注销；开关关闭时上面已经释放过，这里不会重复注册。
  ctx.effect(
    () => () => {
      releaseRpx?.()
      releaseRpx = undefined
    },
    'dev-kit: rpx route',
  )
  // WorkspaceRegistry is optional for DevKit, but its ready child fiber owns this
  // feature's mount. Registry arrival/replacement replays it without a user toggle;
  // off cancels the wait and serial unit drains precede every subsequent reopen.
  const organization = createOrganizationReadiness(ctx, {
    enabled: on.sessionOrganization,
    open: async (ready) => {
      const data = await registerSessionOrganizationData(ready, { storageBackend: config.storageBackend ?? 'json' })
      try {
        const model = await registerOrganizationModelModule(ready, {
          store: data.store,
          storageBackend: config.storageBackend ?? 'json',
          config: () => ({
            ...resolveSessionOrganizationModelPolicy(config.sessionOrganizationModel),
            enabled: on.sessionOrganization(),
            automaticEnabled: liveValue(config.sessionOrganizationAutomatic, false),
            allowCreate: liveValue(config.sessionOrganizationAllowCreate, false),
          }),
        })
        let catalog: ReturnType<typeof registerOrganizationCatalog>
        try {
          // Public readiness owns one traceable LLM face per epoch; accessor proxy
          // identity is not an adapter-generation fence.
          catalog = registerOrganizationCatalog(ready)
        } catch (error) {
          await model.dispose()
          throw error
        }
        let disposal: Promise<void> | undefined
        return {
          store: data.store,
          model,
          dispose: () => {
            if (disposal) return disposal
            data.withdraw()
            catalog.withdraw()
            // Invalidate models/Native waiters now, but keep data open until all consumers drain.
            const drained = Promise.allSettled([model.dispose(), catalog.dispose()])
            disposal = drained.then(async (results) => {
              await data.dispose()
              if (results.some((result) => result.status === 'rejected')) throw new Error('organization-close')
            })
            return disposal
          },
        }
      } catch (error) {
        await data.dispose()
        throw error
      }
    },
    report: () => ctx.logger?.warn?.('dev-kit: session organization data unavailable'),
  })
  ctx.effect(() => () => organization.dispose(), 'dev-kit: session organization data')
  await organization.sync()

  ctx.on('loader/volatile-update', (paths) => {
    const touched = (key: string): boolean => paths.some((path) => path[0] === key)
    if (touched('directoryMenu')) {
      if (on.directoryMenu())
        guarded('directory menu', () => observer().then((service) => service.setObserving(on.directoryMenu())))
      else (directory ?? creating)?.setObserving(false)
      guarded('directory lock', () => syncDirectoryLock())
    }
    if (touched('sessionDocs')) guarded('session docs', async () => syncSessionDocs())
    if (touched('docsSkill'))
      guarded('session docs skill', async () => {
        await disposeDocsSkill?.()
        disposeDocsSkill = applyDocsSkill()
      })
    if (touched('quickCommands')) guarded('quick commands', () => syncQuickCommands())
    if (touched('modelFavorites')) guarded('model favorites', () => syncModelFavorites())
    if (touched('rpx')) guarded('rpx', async () => syncRpx())
    if (touched('repositories')) guarded('repositories', async () => syncRepositories())
    if (touched('sessionOrganization')) guarded('session organization', () => organization.sync())
    if (
      touched('sessionOrganizationAutomatic') ||
      touched('sessionOrganizationAllowCreate') ||
      touched('sessionOrganizationModel')
    ) {
      guarded('session organization model', () => {
        const current = organization.current()
        return current ? current.model.changedConfig() : organization.sync()
      })
    }
  })

  await guardedAsync('gwm', () => integrateGwm(ctx, config.gwm))
  const releaseNetwork = await guardedAsync('network', () =>
    integrateNetwork(ctx, {
      readConfig: () => liveValue(config.network, undefined),
      storageBackend: config.storageBackend ?? 'json',
      organization: () => {
        const current = organization.current()
        if (current === undefined || current === null) return undefined
        const store = current.store
        const requestId = (): string => `fork:${randomUUID()}`
        return {
          snapshot: (workspaceId) => {
            const snapshot = store.snapshot(workspaceId)
            return {
              classificationEnabled: snapshot.classificationEnabled !== false,
              rosterRevision: snapshot.rosterRevision,
              taskSets: snapshot.taskSets.map((row) => ({ id: row.id, name: row.name })),
              assignments: snapshot.assignments.map((row) => ({ sessionId: row.sessionId, taskSetId: row.taskSetId })),
            }
          },
          createTaskSet: async (workspaceId, name) => {
            const snapshot = store.snapshot(workspaceId)
            if (snapshot.classificationEnabled === false) return undefined
            const key = name.trim().toLowerCase()
            const existing = snapshot.taskSets.find((row) => row.name.trim().toLowerCase() === key)
            if (existing !== undefined) return { id: existing.id, name: existing.name }
            const before = new Set(snapshot.taskSets.map((row) => row.id))
            const after = await store.mutate({
              requestId: requestId(),
              action: 'create',
              workspaceId,
              draft: { name, description: '' },
              expectedRosterRevision: snapshot.rosterRevision,
            })
            const created = after.taskSets.find((row) => !before.has(row.id))
            return created === undefined ? undefined : { id: created.id, name: created.name }
          },
          assignSession: async (workspaceId, sessionId, taskSetId) => {
            const assignment = store.assignment(workspaceId, sessionId)
            await store.mutate(
              {
                requestId: requestId(),
                action: 'move',
                workspaceId,
                sessionId,
                taskSetId,
                expectedAssignmentRevision: assignment?.revision ?? 0,
              },
              () => true,
            )
            return true
          },
        }
      },
    }),
  )
  if (releaseNetwork) ctx.effect(() => releaseNetwork, 'dev-kit: network')
}

/** Owned pin record plus its one owner-only route; it never derives a directory. */
async function registerDirectoryLock(ctx: Context, config: Config): Promise<(() => void) | undefined> {
  const backend = ctx.storage.backend.get(config.storageBackend ?? 'json')
  if (!backend.kv) return undefined
  const store = new DirectoryLockStore(
    await backend.kv.open({
      name: 'dev_kit_directory_lock',
      version: 1,
      tables: ['locks'],
      hasGlobal: false,
      layout: 'per-record',
    }),
  )
  await store.load()
  const release = ctx.webServer.register({
    kind: 'exact',
    path: DIRECTORY_LOCK_ROUTE,
    handler: directoryLockRoute(admissionFor(ctx), store, () => Date.now()),
  })
  return () => {
    release()
    void store.close()
  }
}

/** Owned command library plus its one owner-only route; no model call happens here. */
async function registerQuickCommands(
  ctx: Context,
  config: Config,
  observer: () => Promise<DirectoryActivityService>,
): Promise<(() => void) | undefined> {
  const backend = ctx.storage.backend.get(config.storageBackend ?? 'json')
  if (!backend.kv) return undefined
  const store = new CommandStore(
    await backend.kv.open({
      name: 'dev_kit_commands',
      version: 1,
      tables: ['commands'],
      hasGlobal: false,
      layout: 'per-record',
    }),
  )
  await store.load()
  const release = ctx.webServer.register({
    kind: 'prefix',
    path: COMMANDS_ROUTE,
    handler: commandsRoute(admissionFor(ctx), {
      store,
      // A command needs the working directory of its own Session; the observer is
      // created on that first demand rather than held open by this module.
      world: { fs: ctx.fs, subprocess: ctx.subprocess, snapshot: async (id) => (await observer()).snapshot(id) },
      agent: (id) => ctx.agents.get(SessionId(id)),
      now: () => Date.now(),
    }),
  })
  return () => {
    release()
    void store.close()
  }
}
export * from './types.js'
export { DirectoryActivityService } from './directory-activity/service.js'
export * from './maintenance/index.js'
export * from './gwm/index.js'
export { GwmConfigSchema, normalizeGwmConfig, type GwmConfig, type GwmSource } from './gwm/config.js'
export { NetworkConfigSchema, normalizeNetworkConfig, normalizeSharedId, validSharedId } from './network/config.js'
export { WorkspaceShareStore, SharedIdConflictError } from './network/workspace-shares.js'
export {
  integrateNetwork,
  SWITCH_MACHINE_TOOL,
  FORK_SESSION_TOOL,
  NODE_TOOLS_TOOL,
  NODE_CALL_TOOL,
  NODE_GATEWAY_TOOL,
} from './network/index.js'
export {
  defineGatewayTool,
  defineRemoteTool,
  type GatewayToolPolicy,
  type RemoteToolPolicy,
} from './network/tool-catalog.js'
export { validGatewayActionName, validGatewayName } from './network/gateway-policy.js'
export { NetworkService, NetworkError } from './network/service.js'
export { NetworkStore } from './network/store.js'
export * from './network/types.js'
export { NETWORK_PLUGIN_VERSION } from './network/version.js'
export { GWM_ROUTE, GWM_SCHEMA_VERSION, type GwmStatus } from './gwm/types.js'
export { registerModelUsage, type ModelUsageOptions } from './model-usage/index.js'
export {
  MODEL_USAGE_LIMITS,
  MODEL_USAGE_REMOVE_ROUTE,
  MODEL_USAGE_ROUTE,
  rankUsage,
  topModels,
  validUsageId,
  type ModelUsageEntry,
  type ModelUsageResponse,
  type ModelUsageSnapshot,
} from './model-usage/types.js'
export { ModelUsageStore } from './model-usage/store.js'
export { RPX_ROUTE, RPX_SCHEMA_VERSION, type RpxSummary } from './rpx/types.js'
export { RpxConfigSchema, normalizeRpxConfig, type RpxConfig } from './rpx/config.js'
