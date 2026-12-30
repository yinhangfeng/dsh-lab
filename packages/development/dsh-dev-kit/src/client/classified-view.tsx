/** Opt-in classified view; pair lifecycle remains independent from the native Browser. */
import * as React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from './sidebar-shell/contract/slots.ts'
import type {} from './sidebar-shell/contract/views.ts'
import css from './classified-view.module.css'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { createOrganizationController, organizationUrl } from './organization/controller.ts'
import { browserStorage } from './sidebar-default.ts'
import { createTaskStateController, organizationStateUrl } from './organization/task-state-controller.ts'
import { AttentionBody, OrganizationBody, OrganizationSecondary } from './organization/OrganizationView.tsx'
import {
  ORGANIZATION_SECONDARY,
  ORGANIZATION_SECONDARY_DEFAULT,
  ORGANIZATION_TOOLBAR,
  ORGANIZATION_TOOLBAR_DEFAULT,
  type EntryTemplate,
  type EntryTemplateOutcome,
} from './organization/contracts.ts'
import { ORGANIZATION_COPY, ORGANIZATION_NS } from './organization/locale.ts'
import { BatchPanel } from './organization/BatchPanel.tsx'
import { requestReclassify } from './organization/reclassify-request.ts'
import { requestMoveToCategory } from './organization/move-to-category-request.ts'
import { moveToCategoryActions, type WorkspaceListFace } from './organization/move-to-category.ts'
import { MoveToCategoryEntry } from './organization/MoveToCategoryEntry.tsx'
import { CompletionButton } from './organization/CompletionButton.tsx'
import { sessionStatusObservable, sessionStatusSourceOf } from './session-status.ts'
import { createOrganizationBatchController, organizationBatchUrl } from './organization/batch-controller.ts'
import { createOrganizationCatalogController, organizationCatalogUrl } from './organization/catalog-controller.ts'
import { createOrganizationPresetsController, organizationPresetsUrl } from './organization/presets-controller.ts'
import { startCategorySession } from './organization/start-category-session.ts'
import { createWorkspaceDirectoryActions } from './organization/workspace-directory-actions.ts'
import { registerBlankCategoryEntry } from './organization/register-blank-category.ts'
import { connectEntrySession } from './organization/connect-entry-session.ts'
import { entryOutcome } from './organization/entry-template.ts'
import type { ISessions, SessionSearchArchived } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionInputResolver } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { ORGANIZATION_BATCH_COPY, ORGANIZATION_BATCH_NS } from './organization/batch-locale.ts'
export type { OrganizationSecondaryOwnerProps, OrganizationToolbarOwnerProps } from './organization/contracts.ts'
export {
  ORGANIZATION_SECONDARY,
  ORGANIZATION_SECONDARY_DEFAULT,
  ORGANIZATION_TOOLBAR,
  ORGANIZATION_TOOLBAR_DEFAULT,
} from './organization/contracts.ts'

/** The adapter reserves native; the extension's tab id and keyed body use this id. */
export const CLASSIFIED_VIEW_ID = 'dev-kit:classified'
export const ATTENTION_VIEW_ID = 'dev-kit:attention'
export const CLASSIFIED_VIEW_TAB = 'sidebar.workspaces.view.tab'
export const CLASSIFIED_VIEW_BODY = 'sidebar.workspaces.view'
export const CLASSIFIED_VIEW_NS = 'plugin.dev-kit-classified-view'

const en = {
  tab: 'Classified',
  attentionTab: 'Needs attention',
  title: 'Classification prototype',
  description: 'Session organization will be connected in a later stage.',
  boundary: 'This is an empty view. No sessions are read, classified or changed.',
}
export type ClassifiedViewLocaleKey = keyof typeof en
export const CLASSIFIED_VIEW_COPY = {
  en,
  zh: {
    tab: '分类',
    attentionTab: '待处理',
    title: '分类整理原型，后续接入',
    description: '会话分类整理将在后续阶段接入。',
    boundary: '当前仅为空视图，不读取、分类或修改任何会话。',
  } satisfies Record<ClassifiedViewLocaleKey, string>,
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'plugin.dev-kit-classified-view': ClassifiedViewLocaleKey
  }
}

/** A narrow value contract, structurally compatible with the existing DevKit ViewConfig. */
export interface ClassifiedViewConfig {
  /** Only an accepted true enables the prototype; omitted values stay disabled. */
  sessionOrganization?: boolean
  /** Secondary information is opt-in and never activates a listed Session. */
  sessionOrganizationDetails?: boolean
}

/** Derived presentation and viewport props only; no Context, ConfigForm or Session services. */
export type ClassifiedViewEmptyProps = Pick<PropsRuntime<typeof CLASSIFIED_VIEW_BODY>, 'wide' | 'useSectionScroller'> &
  PropsLocale<typeof CLASSIFIED_VIEW_NS>

/** Stable, module-owned empty component; it starts no requests, stores or background work. */
export function ClassifiedViewEmpty({ wide, useSectionScroller, t }: ClassifiedViewEmptyProps) {
  const { bindScrollerRef } = useSectionScroller()
  const titleId = React.useId()
  if (!wide) return null
  return (
    <section ref={bindScrollerRef} className={css.scroller} aria-labelledby={titleId}>
      <div className={css.empty}>
        <h2 id={titleId} className={css.title}>
          {t('title')}
        </h2>
        <p className={css.description}>{t('description')}</p>
        <p className={css.boundary}>{t('boundary')}</p>
      </div>
    </section>
  )
}

/** The adapter renders the tab label from metadata; this stable stub adds no fake control. */
export function ClassifiedViewTab(): null {
  return null
}

type Dispose = () => void
type ReadableForm = Pick<ConfigForm<ClassifiedViewConfig>, 'getSnapshot' | 'subscribe'>
const registrations = new WeakMap<Context, { form: ReadableForm | undefined; dispose: Dispose }>()

/** Own both declaration-aware controllers as one reversible registration transaction. */
/**
 * The client Session runtime, narrowed to the two calls this view needs: the official
 * browser reaches the same binding through `sessions.using(…)`, and content search streams
 * through `sessions.searchStream(…)`. Search is optional so its absence only leaves the
 * search matching titles; rename and archive/pin wiring remain available.
 */
interface SessionRenameRuntime {
  using: ISessions['using']
  /** The Host's own result bound for one content search. */
  readonly searchResultLimit: ISessions['searchResultLimit']
  searchStream?: ISessions['searchStream'] | undefined
}
/**
 * Whether an archive failure is the Host's "this Session still has work" refusal. The class
 * identity check goes by name and code, exactly like the official browser: client bundles do
 * not share error-class identity.
 */
function archiveRefusal(reason: unknown): boolean {
  if (!(reason instanceof Error) || reason.name !== 'WorkspaceArchiveError') return false
  const { rpcError } = reason as { readonly rpcError?: { readonly code?: string } }
  return rpcError?.code === 'workspace/session-active'
}
/**
 * The two public faces a template needs: the Session runtime that retains the exact
 * binding, and the Conversation input registry that prepares a draft before navigation.
 */
interface ConversationInputFace {
  readonly input?: SessionInputResolver
}
/** Absent when the runtime is not mounted, which keeps the row title inert instead of lying. */
function sessionRenameRuntime(ctx: Context): SessionRenameRuntime | undefined {
  const holder = ctx as unknown as { get?: (name: string) => unknown }
  const candidate = holder.get?.('sessions')
  return typeof candidate === 'object' && candidate !== null && 'using' in candidate
    ? (candidate as SessionRenameRuntime)
    : undefined
}
/** Collect one streamed search into the single id set the classified list needs. */
async function searchSessionIds(
  runtime: SessionRenameRuntime,
  query: string,
  signal: AbortSignal,
  archived: SessionSearchArchived,
): Promise<{
  readonly ids: readonly string[]
  readonly hasMore: boolean
  readonly available: boolean
  readonly limit: number
}> {
  const searchStream = runtime.searchStream
  if (typeof searchStream !== 'function') throw new Error('Session content search is unavailable')
  const ids = new Set<string>()
  let done: { readonly hasMore: boolean; readonly available: boolean } | undefined
  for await (const frame of searchStream.call(runtime, { query, archived }, signal)) {
    if (frame.type === 'matches') {
      for (const item of frame.items) ids.add(item.sessionId)
    } else if (frame.type === 'done') {
      done = { hasMore: frame.hasMore, available: frame.available }
    }
  }
  if (done === undefined) throw new Error('Session content search ended without a completion frame')
  const limit =
    typeof runtime.searchResultLimit === 'number' &&
    Number.isFinite(runtime.searchResultLimit) &&
    runtime.searchResultLimit > 0
      ? runtime.searchResultLimit
      : 0
  return {
    ids: [...ids],
    hasMore: done.hasMore && ids.size > 0 && limit > 0,
    available: done.available,
    limit,
  }
}
/**
 * Start a Session under an entry template.
 *
 * An unconfigured Workspace keeps the official `startSession` call. A configured
 * entry resolves an exact blank, prepares its draft and opens that identity while the
 * creation intent remains current. Missing draft services are reported, never disguised
 * as a successful fill. Only explicit Host preset refusals retry without the preset;
 * ordinary failures and cancelled intents do not start a second Session or steal navigation.
 */
export async function startSessionWithTemplate(
  ctx: Context,
  runtime: SessionRenameRuntime | undefined,
  workspaceId: string,
  template: EntryTemplate | undefined,
  intent?: { readonly current: () => boolean; readonly signal: AbortSignal },
): Promise<EntryTemplateOutcome | undefined> {
  const current = () => (intent?.current() ?? true) && intent?.signal.aborted !== true
  if (!current()) return 'cancelled'
  const prompt = template?.prompt
  if (prompt === undefined && template?.agentPreset === undefined) {
    ctx.uiWorkspace.startSession(workspaceId as Parameters<typeof ctx.uiWorkspace.startSession>[0], {})
    return undefined
  }
  try {
    const { sessionId, presetFallback } = await connectEntrySession(
      ctx.uiWorkspace,
      workspaceId as Parameters<typeof ctx.uiWorkspace.connectWorkspace>[0],
      template?.agentPreset,
      current,
    )
    if (!current()) return 'cancelled'
    const open = () => {
      if (current()) ctx.uiWorkspace.openSession(sessionId)
    }
    if (prompt === undefined) {
      open()
      return entryOutcome(undefined, presetFallback)
    }
    const conversation = ctx.get?.('conversation') as ConversationInputFace | undefined
    const input = conversation?.input
    if (!runtime || typeof input?.requestDraftInitialization !== 'function') {
      open()
      return entryOutcome('failed', presetFallback)
    }
    try {
      return await runtime.using(
        sessionId,
        { source: 'workspaceOperation', ...(intent === undefined ? {} : { signal: intent.signal }) },
        async (reference) => {
          await reference.ready
          if (!current()) return 'cancelled'
          const result = input.requestDraftInitialization(reference.binding, { prompt, whenDraftExists: 'keep' })
          open()
          return entryOutcome(
            result === 'applied' ? 'applied' : result === 'preserved' ? 'kept' : 'failed',
            presetFallback,
          )
        },
      )
    } catch {
      if (!current()) return 'cancelled'
      open()
      return entryOutcome('failed', presetFallback)
    }
  } catch {
    return current() ? 'failed' : 'cancelled'
  }
}
function registerPair(ctx: Context, form: ReadableForm): Dispose {
  const contextMenus = ctx.contextMenus
  if (!contextMenus) throw new Error('DevKit organization requires the public contextMenus service')
  /** Public Workspace registry; resolved lazily so a late service still enables the control. */
  const workspaceRegistry = () =>
    (ctx.get?.('workspaces') ?? (ctx as unknown as { workspaces?: unknown }).workspaces) as
      | {
          create?: (input: { path: string }) => Promise<unknown>
          insertBefore?: (workspaceId: string, beforeWorkspaceId?: string) => Promise<unknown>
        }
      | undefined
  /**
   * The same registry read as a snapshot source. The Session menu needs the row that owns
   * the clicked Session before it can offer a category; nothing is fetched for that.
   */
  const workspacesFace = (): WorkspaceListFace | undefined => {
    const service = (ctx.get?.('workspaces') ?? (ctx as unknown as { workspaces?: unknown }).workspaces) as
      | { readonly list?: WorkspaceListFace['list'] }
      | undefined
    return service?.list && typeof service.list.getSnapshot === 'function' ? { list: service.list } : undefined
  }
  const cleanups: Dispose[] = []
  const organizationURL = () => organizationUrl(document.baseURI, window.location.origin)
  const controller = createOrganizationController({
    url: organizationURL,
    fetch: (...args) => window.fetch(...args),
    document,
  })
  cleanups.push(controller.dispose)
  const states = createTaskStateController({
    url: () => organizationStateUrl(organizationURL()),
    fetch: (...args) => window.fetch(...args),
    document,
  })
  cleanups.push(states.dispose)
  // The Host owns these states, so a new connection generation is the one moment the
  // client knows its copy may predate the wire; the five-second poll alone would leave
  // the markers stale until its next tick, after the list has already resynced.
  cleanups.push(ctx.on('connection/reset', () => states.refresh()))
  const batchController = createOrganizationBatchController({
    url: () => organizationBatchUrl(organizationURL()),
    fetch: (...args) => window.fetch(...args),
    document,
    storage: browserStorage(),
  })
  // This releases only owned HTTP waits/polling; durable Host jobs have their own owner.
  cleanups.push(batchController.dispose)
  const modelCatalog = createOrganizationCatalogController({
    url: () => organizationCatalogUrl(document.baseURI, window.location.origin),
    fetch: (...args) => window.fetch(...args),
    document,
  })
  cleanups.push(modelCatalog.dispose)
  const presets = createOrganizationPresetsController({
    url: () => organizationPresetsUrl(document.baseURI, window.location.origin),
    fetch: (...args) => window.fetch(...args),
  })
  cleanups.push(presets.dispose)
  cleanups.push(ctx.on('connection/reset', () => presets.invalidate()))
  const renameRuntime = sessionRenameRuntime(ctx)
  // Renderer synthesizes useDetails from this bare observable; no form or Hook closure enters the leaf.
  // Newer Hosts dropped the `useSessionStatus` standard prop but keep the service, so the
  // observable is injected under `hooks` and the renderer synthesizes the same hook.
  const sessionStatusSource = sessionStatusObservable(sessionStatusSourceOf(ctx))
  const detailsSource = {
    getSnapshot: (): boolean => {
      const snapshot = form.getSnapshot()
      return snapshot.status === 'ready' && snapshot.value?.sessionOrganizationDetails === true
    },
    subscribe: (listener: () => void): Dispose => form.subscribe(listener),
  }
  // Observe the official Factory's flow without taking ownership of its child slot.
  const workspaceDirectory = createWorkspaceDirectoryActions(
    {
      listDirectory: (path, signal) => ctx.uiWorkspace.listDirectory(path, signal),
      createDirectory: (path, name) => ctx.uiWorkspace.createDirectory(path, name),
      pickDirectory: () => ctx.uiWorkspace.pickDirectory(),
    },
    async (path) => {
      const registry = workspaceRegistry()
      if (typeof registry?.create !== 'function')
        throw new Error(ctx.locale.bind(ORGANIZATION_NS)('addWorkspaceFailed'))
      await registry.create({ path })
    },
  )
  const workspaceAddAvailable = {
    getSnapshot: (): boolean =>
      ctx.slots.entries('workspace.picker.directoryFlow').length > 0 &&
      typeof workspaceRegistry()?.create === 'function',
    subscribe: (listener: () => void): Dispose => ctx.slots.subscribe('workspace.picker.directoryFlow', listener),
  }
  let ownedMenu: Parameters<typeof ctx.contextMenus.open>[0] | undefined
  const closeOwnedMenu = (expectedTarget?: Parameters<typeof ctx.contextMenus.open>[0]): void => {
    if (expectedTarget !== undefined && expectedTarget !== ownedMenu) return
    if (ownedMenu && contextMenus.active.getSnapshot() === ownedMenu) contextMenus.close()
    ownedMenu = undefined
  }
  cleanups.push(closeOwnedMenu)
  let stopped = false
  let creationEpoch = 0
  let creationAbort: AbortController | undefined
  const supersedeCreation = (): void => {
    creationEpoch++
    creationAbort?.abort()
    creationAbort = undefined
  }
  const runCreation = (
    signal: AbortSignal | undefined,
    run: (intent: {
      readonly current: () => boolean
      readonly signal: AbortSignal
    }) => Promise<EntryTemplateOutcome | undefined>,
  ) => {
    supersedeCreation()
    const epoch = creationEpoch
    const abort = new AbortController()
    creationAbort = abort
    const cancel = () => abort.abort()
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    return run({
      current: () => !stopped && epoch === creationEpoch && !abort.signal.aborted,
      signal: abort.signal,
    }).finally(() => {
      signal?.removeEventListener('abort', cancel)
      if (creationAbort === abort) creationAbort = undefined
    })
  }
  const dispose = (): void => {
    if (stopped) return
    stopped = true
    supersedeCreation()
    for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  }
  const own = (install: () => Dispose): void => {
    const cleanup = install()
    if (stopped) cleanup()
    else cleanups.push(cleanup)
  }
  // A delayed declaration can fail after the other seat is installed. Roll the
  // sibling back too; slots.inject owns diagnostics and retires the failing wait.
  const guarded = (install: () => Dispose): Dispose => {
    if (stopped) return () => {}
    try {
      return install()
    } catch (error) {
      dispose()
      throw error
    }
  }
  try {
    own(() => registerBlankCategoryEntry(ctx, { controller, presets }))
    own(() =>
      ctx.slots.inject(CLASSIFIED_VIEW_BODY, () =>
        guarded(() => {
          const bodyOptions = {
            name: CLASSIFIED_VIEW_BODY,
            key: CLASSIFIED_VIEW_ID,
            locale: ORGANIZATION_NS,
            children: {
              [ORGANIZATION_SECONDARY]: { kind: 'list', scope: 'root' },
              [ORGANIZATION_TOOLBAR]: { kind: 'list', scope: 'root' },
            },
            inject: () => ({
              controller,
              states,
              presets,
              hooks: {
                details: detailsSource,
                workspaceAddAvailable,
                sessionStatus: sessionStatusSource,
                contextMenuOpener: contextMenus.opener,
              },
              workspaceDirectory,
              closeOwnedMenu,
              resolveWorkspaceMenu: (target: Parameters<typeof contextMenus.resolve>[0]) =>
                contextMenus.resolve(target),
              rememberMenu: (target: Parameters<typeof ctx.contextMenus.open>[0]) => {
                ownedMenu = target
              },
              onOpenSession: (sessionId: string) => {
                supersedeCreation()
                ctx.uiWorkspace.openSession(sessionId as Parameters<typeof ctx.uiWorkspace.openSession>[0])
              },
              onReportWaiting: (sessionId: string, waiting: boolean) => {
                void states.reportWaiting(sessionId, waiting)
              },
              onViewSession: (sessionId: string) => {
                void states.view(sessionId)
              },
              onEngageSession: (sessionId: string | null) => {
                void states.engage(sessionId)
              },
              // A Session title is the one Session write this view performs. It takes the
              // same binding the official title double-click uses, so a rename made here
              // and one made in the native list are indistinguishable to the Host.
              ...(renameRuntime
                ? {
                    onRenameSession: async (sessionId: string, title: string) => {
                      const result = await renameRuntime.using(
                        sessionId as Parameters<ISessions['using']>[0],
                        { source: 'workspaceOperation' },
                        (reference) => reference.binding.session.rename(title),
                      )
                      if (!result.ok) throw new Error(result.error.message)
                    },
                  }
                : {}),
              // Session content search, the same streamed call the official browser makes.
              // The classified list keeps its own grouping, so it takes the ids and the
              // Host's bound rather than the flat result rows.
              ...(typeof renameRuntime?.searchStream === 'function'
                ? {
                    onSearchSessions: (query: string, signal: AbortSignal, archived: SessionSearchArchived) =>
                      searchSessionIds(renameRuntime, query, signal, archived),
                  }
                : {}),
              // The native row's hover actions, through the same public Workspace service
              // its slot entries call. They do not depend on the Session runtime: a missing
              // `sessions` service must not silence archive/pin in the list.
              // A Host refusal for running work is reported as `busy` so the view can ask
              // before stopping anything.
              onArchiveSession: async (sessionId: string) => {
                try {
                  await ctx.uiWorkspace.archiveSession(
                    sessionId as Parameters<typeof ctx.uiWorkspace.archiveSession>[0],
                  )
                  return 'archived' as const
                } catch (reason) {
                  if (archiveRefusal(reason)) return 'busy' as const
                  console.warn('session archive rejected:', reason)
                  return 'failed' as const
                }
              },
              onStopAndArchiveSession: async (sessionId: string) => {
                try {
                  await ctx.uiWorkspace.archiveSession(
                    sessionId as Parameters<typeof ctx.uiWorkspace.archiveSession>[0],
                    { stopActivity: true },
                  )
                  return true
                } catch (reason) {
                  console.warn('session archive rejected:', reason)
                  return false
                }
              },
              onUnarchiveSession: async (sessionId: string) => {
                await ctx.uiWorkspace.unarchiveSession(
                  sessionId as Parameters<typeof ctx.uiWorkspace.unarchiveSession>[0],
                )
              },
              onPinSession: async (sessionId: string) => {
                await ctx.uiWorkspace.pinSession(sessionId as Parameters<typeof ctx.uiWorkspace.pinSession>[0])
              },
              onUnpinSession: async (sessionId: string) => {
                await ctx.uiWorkspace.unpinSession(sessionId as Parameters<typeof ctx.uiWorkspace.unpinSession>[0])
              },
              onStartSession: (workspaceId: string, template?: EntryTemplate, signal?: AbortSignal) =>
                runCreation(signal, (intent) =>
                  startSessionWithTemplate(ctx, renameRuntime, workspaceId, template, intent),
                ),
              onStartCategorySession: (
                workspaceId: string,
                taskSetId: string,
                template?: EntryTemplate,
                signal?: AbortSignal,
              ) => {
                const conversation = ctx.get?.('conversation') as ConversationInputFace | undefined
                return runCreation(signal, (intent) =>
                  startCategorySession(
                    {
                      workspace: ctx.uiWorkspace,
                      organization: controller,
                      sessions: renameRuntime,
                      input: conversation?.input,
                      ...intent,
                    },
                    workspaceId,
                    taskSetId,
                    template,
                  ),
                )
              },
              ...(typeof workspaceRegistry()?.insertBefore === 'function'
                ? {
                    onReorderWorkspace: async (workspaceId: string, beforeWorkspaceId?: string): Promise<boolean> => {
                      const registry = workspaceRegistry()
                      if (typeof registry?.insertBefore !== 'function') return false
                      await registry.insertBefore(workspaceId, beforeWorkspaceId)
                      return true
                    },
                  }
                : {}),
            }),
          } as const
          const releaseBody = ctx.slots.register(bodyOptions, OrganizationBody)
          const bodyResources: Dispose[] = [releaseBody]
          const releaseBodyTree = (): void => {
            for (const release of bodyResources.splice(0).reverse()) release()
          }
          try {
            // A sibling keyed body shares data/actions, not category slot ownership.
            bodyResources.push(
              ctx.slots.register(
                {
                  name: CLASSIFIED_VIEW_BODY,
                  key: ATTENTION_VIEW_ID,
                  locale: ORGANIZATION_NS,
                  inject: bodyOptions.inject,
                },
                AttentionBody,
              ),
            )
            bodyResources.push(
              ctx.slots.register(
                {
                  name: ORGANIZATION_SECONDARY,
                  id: ORGANIZATION_SECONDARY_DEFAULT,
                  locale: ORGANIZATION_NS,
                  inject: () => ({ controller }),
                },
                OrganizationSecondary,
              ),
            )
            bodyResources.push(
              ctx.slots.register(
                {
                  name: ORGANIZATION_TOOLBAR,
                  id: ORGANIZATION_TOOLBAR_DEFAULT,
                  locale: ORGANIZATION_BATCH_NS,
                  inject: () => ({ controller: batchController, catalog: modelCatalog }),
                },
                BatchPanel,
              ),
            )
            return releaseBodyTree
          } catch (error) {
            releaseBodyTree()
            throw error
          }
        }),
      ),
    )
    // The left composer tools and sidebar share the same Host-state mirror. An
    // acknowledgement from either seat publishes once to both, without a second
    // controller, native Session activation or a permanently empty toolbar cell.
    // One Session's reclassify entry lives in the shared Session menu; the dialog it
    // opens belongs to the category list, so the request travels through a store.
    own(() =>
      ctx.contextMenus.register({
        id: 'dev-kit:reclassify',
        target: 'session',
        order: 520,
        resolve: (target) => {
          const sessionId = (target as { readonly sessionId?: unknown }).sessionId
          if (typeof sessionId !== 'string') return []
          const t = ctx.locale.bind(ORGANIZATION_NS)
          return [
            {
              id: 'reclassify',
              label: t('reclassify'),
              run: () => requestReclassify(sessionId),
            },
          ]
        },
      }),
    )
    // A manual move sits beside the classifier's preview: this entry names the destination
    // itself, while `reclassify` asks the classifier what the destination should be. The
    // roster belongs to one Workspace and the dialog to the frame overlay, so the click only
    // publishes a request; the overlay entry owns the lease and the write.
    own(() =>
      ctx.contextMenus.register({
        id: 'dev-kit:move-to-category',
        target: 'session',
        order: 510,
        resolve: (target) =>
          moveToCategoryActions(target, {
            controller,
            workspaces: workspacesFace,
            t: ctx.locale.bind(ORGANIZATION_NS),
            request: requestMoveToCategory,
          }),
      }),
    )
    own(() =>
      ctx.slots.inject('shell.overlay', () =>
        guarded(() =>
          ctx.slots.register(
            {
              name: 'shell.overlay',
              id: 'dev-kit:move-to-category',
              order: 93,
              locale: ORGANIZATION_NS,
              inject: () => ({
                controller,
                workspaces: workspacesFace,
                notify: (text: string) => contextMenus.notify(text),
              }),
            },
            MoveToCategoryEntry,
          ),
        ),
      ),
    )
    own(() =>
      ctx.slots.inject('conversation.input.left', () =>
        guarded(() =>
          ctx.slots.register(
            {
              name: 'conversation.input.left',
              id: 'dev-kit:mark-session-done',
              order: 30,
              locale: ORGANIZATION_NS,
              inject: () => ({ states, hooks: { sessionStatus: sessionStatusSource } }),
            },
            CompletionButton,
          ),
        ),
      ),
    )
    const t = ctx.locale.bind(CLASSIFIED_VIEW_NS)
    own(() =>
      ctx.slots.inject(CLASSIFIED_VIEW_TAB, () =>
        guarded(() => {
          const releases: Dispose[] = []
          try {
            for (const [id, label, order] of [
              [CLASSIFIED_VIEW_ID, 'tab', 100],
              [ATTENTION_VIEW_ID, 'attentionTab', 50],
            ] as const) {
              releases.push(
                ctx.slots.register(
                  {
                    name: CLASSIFIED_VIEW_TAB,
                    id,
                    label: () => t(label),
                    order,
                    locale: CLASSIFIED_VIEW_NS,
                  },
                  ClassifiedViewTab,
                ),
              )
            }
            return () => {
              for (const release of releases.splice(0).reverse()) release()
            }
          } catch (error) {
            for (const release of releases.splice(0).reverse()) release()
            throw error
          }
        }),
      ),
    )
  } catch (error) {
    dispose()
    throw error
  }
  return dispose
}

/** Watch accepted Host snapshots, not a draft or a locally invented default. */
function watchForm(ctx: Context, form: ReadableForm | undefined): Dispose {
  let stopped = false
  let release: Dispose | undefined
  const sync = (): void => {
    if (stopped) return
    const snapshot = form?.getSnapshot()
    const enabled = snapshot?.status === 'ready' && snapshot.value?.sessionOrganization === true
    if (enabled && release === undefined && form) release = registerPair(ctx, form)
    else if (!enabled && release !== undefined) {
      const cleanup = release
      release = undefined
      cleanup()
    }
  }
  const unsubscribe = form?.subscribe(sync)
  const dispose = (): void => {
    if (stopped) return
    stopped = true
    unsubscribe?.()
    const cleanup = release
    release = undefined
    cleanup?.()
  }
  try {
    sync()
  } catch (error) {
    dispose()
    throw error
  }
  return dispose
}

/**
 * Register the prototype from DevKit's apply layer, whose service inject declares
 * slots and locale. The caller can pass its existing ConfigForm<ViewConfig>.
 *
 * The setting removes both contributions and pending declaration waits when off;
 * it does not merely hide a rendered body. Missing/loading/unavailable forms fail
 * closed. Calling twice with the same Context/form is idempotent; replacing the
 * form first releases the previous lifetime. Context disposal releases everything.
 */
export function registerClassifiedView<T extends ClassifiedViewConfig>(
  ctx: Context,
  form: ConfigForm<T> | undefined,
): Dispose {
  const previous = registrations.get(ctx)
  if (previous && previous.form === form) return previous.dispose
  previous?.dispose()
  let stopped = false
  let releaseEffect: (() => unknown) | undefined
  const forget = (): void => {
    stopped = true
    if (registrations.get(ctx)?.dispose === dispose) registrations.delete(ctx)
  }
  const dispose = (): void => {
    if (stopped) return
    forget()
    void releaseEffect?.()
  }
  releaseEffect = ctx.effect(function* () {
    yield ctx.locale.register(CLASSIFIED_VIEW_NS, CLASSIFIED_VIEW_COPY)
    yield ctx.locale.register(ORGANIZATION_NS, ORGANIZATION_COPY)
    yield ctx.locale.register(ORGANIZATION_BATCH_NS, ORGANIZATION_BATCH_COPY)
    yield watchForm(ctx, form)
    yield forget
  }, 'dev-kit: classified view')
  registrations.set(ctx, { form, dispose })
  return dispose
}
