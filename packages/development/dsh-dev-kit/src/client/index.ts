/**
 * Dev Kit browser entry.
 *
 * Only wiring lives here: which slots are filled, which modules are gated by their
 * settings switch, and the public surface the Host and the tests load. The model,
 * stores, panel and menu live in sibling modules.
 */
import * as React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { isMobileDevice } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { element as h } from './element.ts'
import { AgentTreeDataSeat, type AgentTreeDataProps } from './agent-tree-data.tsx'
import { createTreeNavigation, type TreeNavigationCapabilities } from './tree-navigation.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSummaryStore } from './summary-store.ts'
import { CLIENT_LIMITS, validPath, validSnapshot, validSummary, validTracking, record } from './directory-validation.ts'
import { NS, text, type Translate } from './locale.ts'
import { sessionStatusObservable, sessionStatusSourceOf } from './session-status.ts'
import * as sidebarShell from './sidebar-shell/index.ts'
import { gwmStatusView } from './gwm-status.ts'
import {
  acquireDirectoryStore,
  createDirectoryStore,
  hostUrl,
  readSnapshotBody,
  useDirectorySnapshot,
} from './directory-store.ts'
import {
  agentActivityTime,
  agentMarkerLabel,
  aggregateRecentDirectories,
  canBrowse,
  checkoutKey,
  containsCwd,
  currentCwdTargets,
  fittedMarkerCount,
  latestTaskDirectory,
  orderAgentMarkers,
  pathKey,
  relativeWorkspacePath,
} from './directory-model.ts'
import { currentDirectorySummary, fitAgentMarkers, gitIndicators, gitStatusTitle } from './markers.ts'
import { DirectoryStrip } from './directory-strip.tsx'
import { createDirectoryStripActions } from './directory-strip-actions.ts'
import { createRepositoryIndexStore } from './repositories-store.ts'
import { createRepositoryReferencesStore } from './repository-references-store.ts'
import { referenceInsertionText } from './repository-model.ts'
import { createRepositoryPanelState, RepositoryPickerPanel } from './repository-picker.tsx'
import { isNarrowViewport, useNarrowLayout } from './viewport.ts'
import {
  browserStorage,
  createSidebarDefault,
  type SidebarDefaultPages,
  type SidebarDefaultRight,
} from './sidebar-default.ts'
import { SideCardClose } from './mobile-side-card-close.tsx'
import { PhoneSeat, phoneOptionOn } from './mobile-phone.tsx'
import { QuestionJumpSeat, questionJumpOn, useQuestionJump } from './question-jump.tsx'
import { useWideTurnRail } from './turn-rail.ts'
import { jumpToPreviousQuestion, pickPreviousQuestion, readJumpSeat } from './question-jump-model.ts'
import { acquireDirectoryLockStore, createDirectoryLockStore } from './directory-lock.ts'
import { primaryDirectory, resolveLock } from './primary-directory.ts'
import {
  COMMAND_LIMITS,
  COMMAND_ROUTES,
  QuickCommandButton,
  QuickCommandPanel,
  createCommandLibrary,
  createQuickPanelState,
  newCommandId,
  postCommand,
  readCommandLibrary,
  rejectionText,
  validCommandItem,
  type FillOutcome,
} from './quick-commands.ts'
import {
  DevKitSettings,
  connectionErrors,
  settingsOperations,
  settingsValues,
  useMenuConfig,
  type CodeSettings,
  type SidebarPageOption,
  type ViewConfig,
} from './settings.tsx'
import {
  FAVORITE_ROWS,
  favoriteModelName,
  favoriteSelected,
  favoriteSelection,
  readFavorites,
  visibleFavorites,
} from './model-favorites-model.ts'
import { createFavoritesStore } from './model-favorites-store.ts'
import { registerModelFavorites } from './model-favorites.tsx'
import { registerClassifiedView } from './classified-view.tsx'
import { createSidebarWidthMemory } from './sidebar-width.ts'
import { HandoffEntry } from './handoff/HandoffEntry.tsx'
import { HandoffMessageAction } from './handoff/HandoffMessageAction.tsx'
import { requestHandoff } from './handoff/model.ts'
import { messageReadNotice, messageText, type HandoffClassifier, type HandoffServices } from './handoff/runtime.ts'
import { createOrganizationController, organizationUrl } from './organization/controller.ts'
import { DevKitSettingsWithCatalog } from './organization/SettingsWithCatalog.tsx'
import { createOrganizationCatalogController, organizationCatalogUrl } from './organization/catalog-controller.ts'
import {
  HeaderDirectoryMenu,
  MenuLocation,
  MODULES,
  SessionDirectoryMenuItem,
  SessionMenuLocation,
  SessionMenuOverlay,
  actionMessage,
  createLauncherState,
  createMenuSurfaceState,
  folderCapability,
  gateLauncher,
  gateRegistrar,
  registerTreeFileActions,
  menuLocations,
  navigateMenuLinks,
  openFolder,
  preloadLauncher,
  preloadRegistrar,
  safeCodeLink,
  shortcutActions,
} from './header-menu.tsx'
import { ComposerTools } from './composer-tools.tsx'

const LIMITS = CLIENT_LIMITS

/** The Host's boot-time DevKit switches (`webserver/index-inject`). */
interface DevKitBoot {
  readonly officialSidebar?: boolean
  readonly hideSessionTab?: boolean
}

/**
 * Read the injected boot switches.
 * @returns the Host's boot payload, or undefined when the page carries none
 */
function devKitBoot(): DevKitBoot | undefined {
  return (globalThis as { __DSH_DEV_KIT__?: DevKitBoot }).__DSH_DEV_KIT__
}

export function createClientPlugin() {
  // Official controls own appearance and interaction. Local CSS only lays out
  // the directory-specific composition; no auto-placed grid cells or shared icon/text sizing.
  // The Host exports no semantic file-diff or up/down glyphs. These local
  function ownerVisible(owner: unknown): boolean {
    return !record(owner) || owner.visible !== false
  }
  const INJECT = [
    'slots',
    'locale',
    'layout',
    'configForms',
    'uiWorkspace',
    'uiSession',
    'sessions',
    'conversation',
    'contextMenus',
    'sidebarRight',
    'sidebarRightTabs',
    'webTerminals',
    'remote',
    'remote.terminal',
    'shortcuts',
  ]
  /** better-sidebar's registry, the only source of tab types and the row menu. */
  function betterSidebarOf(ctx: Context): unknown {
    const holder = ctx as unknown as { get?: (name: string) => unknown; betterSidebar?: unknown }
    return typeof holder.get === 'function' ? holder.get('betterSidebar') : holder.betterSidebar
  }
  function apply(ctx: Context) {
    const form = ctx.get?.('configForms')?.get<ViewConfig>('dev-kit') ?? ctx.configForms?.get<ViewConfig>('dev-kit')
    // The registry allows one occupant of the sidebar seat, so the column cannot fall back
    // to the official shell on its own. The shell claims it and registers a minimal
    // official-content shell when claiming throws, and this switch asks for that minimal
    // shell deliberately; see sidebar-shell/index.ts.
    //
    // The boot value comes from the Host's `webserver/index-inject` global: the settings
    // form is `loading` until its namespace is described, which is long after the shell
    // claims, and the client plugin receives no config of its own.
    let official = devKitBoot()?.officialSidebar === true
    // The strip is drawn on the first paint too, so this switch takes the same boot value.
    let hideSessionTab = devKitBoot()?.hideSessionTab === true
    ctx.effect(
      () =>
        sidebarShell.apply(ctx, {
          useOfficial: () => official,
          hideNativeView: () => hideSessionTab,
          subscribe: (listener) =>
            form?.subscribe(() => {
              if (form.getSnapshot().status !== 'ready') return
              official = form.getSnapshot().value?.officialSidebar === true
              hideSessionTab = form.getSnapshot().value?.hideSessionTab === true
              listener()
            }) ?? (() => {}),
        }),
      'dev-kit: sidebar shell',
    )
    ctx.effect(() => ctx.locale.register(NS, text), 'dev-kit: dictionaries')
    const sidebar = ctx.get?.('sidebarRight') ?? ctx.sidebarRight
    // Same defensive read as the side-card face: a test harness (or a Host that
    // drops the frame) leaves the row's drawer control out instead of failing.
    const layout = ctx.get?.('layout') ?? ctx.layout
    const mounted = sidebar?.mounted as TreeNavigationCapabilities['mounted']
    const workspace = ctx.get?.('uiWorkspace') ?? ctx.uiWorkspace
    const reveal = () => {
      if (sidebar?.isExpanded?.() === false) sidebar.toggleExpanded()
    }
    const treeNavigation = createTreeNavigation({
      registry: () => betterSidebarOf(ctx) as ReturnType<TreeNavigationCapabilities['registry']>,
      ...(mounted ? { mounted } : {}),
      reveal,
      afterRender: (callback: () => void) => {
        let frame = window.requestAnimationFrame(() => {
          frame = window.requestAnimationFrame(callback)
        })
        return () => window.cancelAnimationFrame(frame)
      },
      ...(workspace?.openSession
        ? {
            openSession: (sessionId: string) => {
              workspace.openSession(sessionId as SessionId)
            },
          }
        : {}),
    })
    const t = ctx.locale.bind(NS),
      launchers = createLauncherState(),
      lease = acquireDirectoryStore(),
      lockLease = acquireDirectoryLockStore(),
      // Every layout docks the tree tab; the dialog remains only as the fallback for a
      // Host where that tab cannot be opened, so a phone never gets a modal instead.
      surfaceState = createMenuSurfaceState((sessionId) => treeNavigation.open(sessionId), treeNavigation.cancel),
      quickPanelState = createQuickPanelState(),
      repositoryPanelState = createRepositoryPanelState(),
      repositoryIndexStore = createRepositoryIndexStore(),
      repositoryReferencesStore = createRepositoryReferencesStore()
    let rpxSidebar: unknown
    const stripActions = createDirectoryStripActions(
      launchers,
      {
        sidebar: () => rpxSidebar,
        prepare: treeNavigation.prepare,
        notify: (message) => ctx.contextMenus?.notify(message),
        closeHostMenu: () => ctx.contextMenus?.close(),
        onHostMenuOpen: (close) => {
          const active = ctx.contextMenus?.active
          return active?.subscribe(() => {
            if (active.getSnapshot()) close()
          })
        },
        mainSession: () => ctx.get?.('uiSession')?.adapter.current.getSnapshot().key,
      },
      t,
    )
    const commandLibrary = createCommandLibrary(
      () => hostUrl('dev-kit/api/commands'),
      (...args: Parameters<typeof window.fetch>) => window.fetch(...args),
    )
    // The Host ranks the models, so one shared store serves every menu row.
    const favoritesStore = createFavoritesStore(
      () => hostUrl('dev-kit/api/model-usage'),
      (...args: Parameters<typeof window.fetch>) => window.fetch(...args),
    )
    // The default Sidebar drives the same right column every tab type lives in, so
    // it needs both services and stays out of the way on a Host that lacks either.
    const sidebarTabs = ctx.get?.('sidebarRightTabs') ?? ctx.sidebarRightTabs
    /**
     * The pages the start page can open, in registry order.
     *
     * Read per render rather than cached: the registry is the live authority, and
     * the list is only consumed while the settings page is open.
     */
    const sidebarPages = (): SidebarPageOption[] => {
      const registry = sidebarTabs as unknown as
        | { guide?: () => readonly { kind: string; title: () => string }[] }
        | undefined
      return (registry?.guide?.() ?? []).map((entry) => ({ kind: entry.kind, title: entry.title() }))
    }
    ctx.effect(() => {
      if (!sidebar || !sidebarTabs) return () => {}
      return createSidebarDefault({
        right: sidebar as unknown as SidebarDefaultRight,
        pages: sidebarTabs as unknown as SidebarDefaultPages,
        form,
        storage: browserStorage(),
        narrow: isNarrowViewport,
      }).dispose
    }, 'dev-kit: default sidebar')
    // Browser-only layout preference: it restores a width the shell keeps in memory.
    ctx.effect(
      () => createSidebarWidthMemory({ form, storage: browserStorage(), document, window }).dispose,
      'dev-kit: sidebar width memory',
    )
    registerClassifiedView(ctx, form)
    ctx.effect(
      () => () => {
        launchers.dispose()
        lease.dispose()
        lockLease.dispose()
        surfaceState.dispose()
        treeNavigation.dispose()
        quickPanelState.dispose()
        repositoryPanelState.dispose()
        repositoryIndexStore.dispose()
        repositoryReferencesStore.dispose()
        commandLibrary.dispose()
        favoritesStore.dispose()
      },
      'dev-kit: header state',
    )
    for (const kind of ['terminal', 'codeServer'] as const) {
      const enabled = (config: ViewConfig | undefined): boolean =>
        kind === 'terminal' ? config?.showTerminalAction !== false : config?.showCodeServerAction !== false
      ctx.inject(MODULES[kind].deps, (scope) => {
        scope.effect(() => gateLauncher(scope, kind, enabled, form, launchers), `dev-kit: ${kind} launcher preload`)
      })
    }
    // Registration-only modules own a sidebar tab: load each only while its switch is on.
    ctx.inject(MODULES.outline.deps, (scope) => {
      scope.effect(
        () => gateRegistrar(scope, 'outline', (config) => config?.outline !== false, form),
        'dev-kit: outline preload',
      )
    })
    ctx.inject(MODULES.sessionDocs.deps, (scope) => {
      scope.effect(
        () => gateRegistrar(scope, 'sessionDocs', (config) => config?.sessionDocs !== false, form),
        'dev-kit: session-docs preload',
      )
    })
    ctx.inject(MODULES.agentTree.deps, (scope) => {
      scope.effect(
        () =>
          gateRegistrar(scope, 'agentTree', (config) => config?.agentFileTree !== false, form, {
            renderData: (props: AgentTreeDataProps) => h(AgentTreeDataSeat, { ...props, store: lease.store, form }),
            config: form,
          }),
        'dev-kit: agent file tree preload',
      )
    })
    // Both menu seats share this optional registry. A Host can add or withdraw it live.
    ctx.inject(['locale', 'betterSidebar'], (scope) => {
      scope.effect(() => {
        rpxSidebar = betterSidebarOf(scope)
        let release: (() => void) | undefined
        const sync = (): void => {
          const snapshot = form?.getSnapshot()
          const on = (!form || snapshot?.status === 'ready') && snapshot?.value?.agentFileTree !== false
          if (on && release === undefined)
            release = registerTreeFileActions(scope, launchers, t, (sessionId, path) => {
              // The branch belongs to the checkout that contains the clicked directory.
              const state = lease.store.getSnapshot(sessionId)
              if (state.status !== 'ready' || !state.snapshot) return null
              const key = pathKey(path)
              if (!key) return null
              const snapshot = state.snapshot
              const rows = aggregateRecentDirectories(snapshot, { workspaceOnly: false })
              const root = pathKey(snapshot.workspaceRoot)
              if (root && root === key) {
                const workspace = snapshot.agents
                  .flatMap((agent) => agent.directories)
                  .find((row) => row.presence === 'present' && pathKey(row.path) === root)
                if (workspace) return workspace.branch
              }
              const match = rows
                .filter((row) => containsCwd(row.path, key))
                .sort((a, b) => b.path.length - a.path.length)[0]
              return match?.branch ?? null
            })
          else if (!on && release !== undefined) {
            release()
            release = undefined
          }
        }
        sync()
        const unsubscribe = form?.subscribe?.(sync)
        return () => {
          rpxSidebar = undefined
          unsubscribe?.()
          release?.()
        }
      }, 'dev-kit: agent file tree actions')
    })
    ctx.slots.inject('conversation.session.header.utilities', () =>
      ctx.slots.register(
        {
          name: 'conversation.session.header.utilities',
          id: 'dev-kit:recent-directories',
          order: -5,
        },
        (props) => {
          // The header seat is already tied to this conversation. Its lifetime / page visibility gates the shared reader.
          const sessionId = props.sessionId
          return h(MenuLocation, {
            form,
            location: 'header',
            children: h(HeaderDirectoryMenu, {
              ctx,
              store: lease.store,
              summaryStore: lease.summaryStore,
              lockStore: lockLease.store,
              launcherState: launchers,
              form,
              t,
              sessionId,
              visible: ownerVisible(props),
              onOpenSurface: (id: string) => surfaceState.open(id),
            }),
          })
        },
      ),
    )
    ctx.slots.inject('sidebar.workspaces.session.menu.item', () =>
      ctx.slots.register(
        { name: 'sidebar.workspaces.session.menu.item', id: 'dev-kit:recent-directories', order: 500 },
        (props) => h(SessionMenuLocation, { ...props, form, surfaceState, summaryStore: lease.summaryStore, t }),
      ),
    )
    ctx.slots.inject('shell.overlay', () =>
      ctx.slots.register({ name: 'shell.overlay', id: 'dev-kit:session-directory-menu' }, () =>
        h(SessionMenuOverlay, {
          form,
          surfaceState,
          ctx,
          store: lease.store,
          lockStore: lockLease.store,
          launcherState: launchers,
          t,
          onOpenSidebar: (sessionId: string) => treeNavigation.dock(sessionId),
          onPrepareSidebar: (sessionId: string, signal: AbortSignal) => treeNavigation.prepare(sessionId, signal),
        }),
      ),
    )
    // Ambient strip: the same menu, opened from the third seat. It rides the row below
    // the composer while that row has space, and moves to the full-width row above the
    // composer on the narrow layout, where the shared row would squeeze it to a fragment.
    // Desktop: precede the built-in performance/token metadata; mobile keeps its own dock order.
    ctx.slots.inject('conversation.composer.dock', () =>
      ctx.slots.register(
        { name: 'conversation.composer.dock', id: 'dev-kit:directory-strip', order: -100, locale: NS },
        (props) => {
          const narrow = useNarrowLayout()
          // A blank Session is the new-conversation hero, not a task with history.
          // Do not mount the strip (or its readers) until it becomes a conversation.
          const blank = props.useSession((session) => session.blank)
          if (blank) return null
          return h(MenuLocation, {
            form,
            location: 'composer',
            children: narrow
              ? null
              : h(DirectoryStrip, {
                  store: lease.store,
                  lockStore: lockLease.store,
                  surfaceState,
                  actions: stripActions,
                  t,
                  sessionId: props.sessionId,
                  visible: ownerVisible(props),
                  form,
                }),
          })
        },
      ),
    )
    ctx.slots.inject('conversation.input.dock', () =>
      ctx.slots.register(
        { name: 'conversation.input.dock', id: 'dev-kit:directory-strip', order: 10, locale: NS },
        (props) => {
          const narrow = useNarrowLayout()
          const blank = props.useSession((session) => session.blank)
          if (blank) return null
          return narrow
            ? h(MenuLocation, {
                form,
                location: 'composer',
                children: h(DirectoryStrip, {
                  store: lease.store,
                  lockStore: lockLease.store,
                  surfaceState,
                  actions: stripActions,
                  t,
                  sessionId: props.sessionId,
                  visible: ownerVisible(props),
                  form,
                  layout: 'row',
                }),
              })
            : null
        },
      ),
    )
    // Every phone affordance rides one seat: the two opening swipes, the widened
    // drawer and the side card's way out. A phone reaches the bottom of the screen,
    // not the frame's top corners, so the gestures replace the openers and the
    // controls sit near the edge the panel leaves by. Each part has its own switch
    // inside the module, and switching the module off detaches the listeners.
    ctx.slots.inject('shell.overlay', () =>
      ctx.slots.register({ name: 'shell.overlay', id: 'dev-kit:phone', order: 90, locale: NS }, () =>
        h(PhoneSeat, { t, form, ...(layout ? { layout } : {}), ...(sidebar ? { sidebar } : {}) }),
      ),
    )
    // The phone's way back to the question it is reading. It gets its own seat rather
    // than riding the phone seat above: it is conversation navigation, not panel
    // navigation, it carries its own switch, and switching it off must also stop the
    // scroll sampling the other seat has no reason to own.
    ctx.slots.inject('shell.overlay', () =>
      ctx.slots.register({ name: 'shell.overlay', id: 'dev-kit:question-jump', order: 91, locale: NS }, () =>
        h(QuestionJumpSeat, { t, form }),
      ),
    )
    // The Host hides its turn rail once the conversation column drops under 900px, which a
    // side panel alone is enough to do. This entry draws nothing: it only holds the body
    // attribute the rail's stylesheet is keyed on, and only while the module is on and the
    // layout is not the phone one — there the rail is a pointer target, not a thumb one.
    ctx.slots.inject('shell.overlay', () =>
      ctx.slots.register({ name: 'shell.overlay', id: 'dev-kit:turn-rail', order: 92, locale: NS }, () => {
        const narrow = useNarrowLayout()
        const config = useMenuConfig(form)
        useWideTurnRail(config.value?.questionJump !== false && config.value?.turnRail !== false && !narrow)
        return null
      }),
    )
    // Repository references ride the same tool row as quick commands: one button that
    // opens the checkout picker. Off hides the entry; the Host index and its route stay.
    // Handoff hands the conversation (or the part of it the reader describes) to another
    // Session without recording anything in this one. The three seats share one dialog:
    // the button and the menu row only publish a request, the overlay answers it.
    // The roster names each target's Workspace and category. Categories live behind
    // the same organization route the classified view reads; the registry supplies
    // the Workspace a Session belongs to.
    const handoffOrganization = createOrganizationController({
      url: () => organizationUrl(document.baseURI, window.location.origin),
      fetch: (...args) => window.fetch(...args),
      document,
    })
    ctx.effect(() => () => handoffOrganization.dispose(), 'dev-kit: handoff targets')
    const handoffClassifier = (): HandoffClassifier | undefined => {
      const service = (ctx.get?.('workspaces') ?? (ctx as unknown as { workspaces?: unknown }).workspaces) as
        | {
            readonly list?: {
              subscribe?(listener: () => void): () => void
              getSnapshot(): {
                readonly items: readonly {
                  readonly workspaceId?: string
                  readonly sessionIds?: readonly string[]
                  readonly title?: string
                  readonly path?: string
                }[]
              }
            }
          }
        | undefined
      const list = service?.list
      if (list === undefined || typeof list.getSnapshot !== 'function') return undefined
      const rowOf = (id: string) => {
        for (const row of list.getSnapshot().items) {
          if (typeof row?.workspaceId === 'string' && Array.isArray(row.sessionIds) && row.sessionIds.includes(id))
            return row
        }
        return undefined
      }
      return {
        workspaceName: (id) => {
          const row = rowOf(id)
          if (row === undefined) return undefined
          if (typeof row.title === 'string' && row.title !== '') return row.title
          if (typeof row.path !== 'string') return undefined
          return row.path
            .split(/[\\/]/u)
            .filter((part) => part !== '')
            .at(-1)
        },
        categoryName: (id) => {
          const row = rowOf(id)
          if (row?.workspaceId === undefined) return undefined
          const snapshot = handoffOrganization.getSnapshot(row.workspaceId).snapshot
          if (snapshot === undefined) return undefined
          const assignment = snapshot.assignments.find((entry) => entry.sessionId === id)
          const taskSetId = assignment?.taskSetId
          if (taskSetId == null) return undefined
          return snapshot.taskSets.find((set) => set.id === taskSetId)?.name
        },
        // Workspaces are retained lazily and kept while the roster is open: the
        // Session list grows after the dialog mounts, so the set is re-synced on
        // every list change instead of being frozen at call time.
        watch: (ids, listener) => {
          const leases = new Map<string, { dispose(): void }>()
          const unsubscribes = new Map<string, () => void>()
          const sync = () => {
            const wanted = new Set(
              ids.map((id) => rowOf(id)?.workspaceId).filter((value): value is string => typeof value === 'string'),
            )
            for (const [workspaceId, lease] of leases) {
              if (wanted.has(workspaceId)) continue
              unsubscribes.get(workspaceId)?.()
              unsubscribes.delete(workspaceId)
              lease.dispose()
              leases.delete(workspaceId)
            }
            for (const workspaceId of wanted) {
              if (leases.has(workspaceId)) continue
              leases.set(workspaceId, handoffOrganization.retain(workspaceId))
              unsubscribes.set(workspaceId, handoffOrganization.subscribe(workspaceId, listener))
            }
          }
          const offList = list.subscribe?.(sync)
          sync()
          return () => {
            offList?.()
            for (const off of unsubscribes.values()) off()
            for (const lease of leases.values()) lease.dispose()
          }
        },
      }
    }
    // One stable object per plugin life: the entry keys its roster effect on it, so
    // a fresh object each render would re-retain Workspaces on every keystroke.
    let handoffServicesCache: HandoffServices | undefined
    const handoffServices = (): HandoffServices | undefined => {
      if (handoffServicesCache !== undefined) return handoffServicesCache
      const workspaceUi = ctx.get?.('uiWorkspace') ?? ctx.uiWorkspace
      const sessions = ctx.get?.('sessions') ?? ctx.sessions
      const conversation = ctx.get?.('conversation') ?? ctx.conversation
      if (workspaceUi === undefined || sessions === undefined || conversation === undefined) return undefined
      const classify = handoffClassifier()
      handoffServicesCache = {
        workspace: workspaceUi,
        sessions,
        conversation,
        ...(classify === undefined ? {} : { classify }),
      }
      return handoffServicesCache
    }
    // One seat for the whole Dev Kit group: the Host's tool row wraps, so a single
    // child with internal gaps (and its own horizontal scroll) is what keeps the row
    // on one line on a phone. Switches are read here, once, and passed down.
    ctx.slots.inject('conversation.input.left', () =>
      ctx.slots.register(
        { name: 'conversation.input.left', id: 'dev-kit:composer-tools', order: 10, locale: NS },
        (props) => {
          const config = useMenuConfig(form)
          const value = config.value
          return h(ComposerTools, {
            t,
            sessionId: props.sessionId,
            quickPanelState,
            repositoryPanelState,
            showQuickCommands: value?.quickCommands !== false,
            showRepository: value?.repositories !== false,
          })
        },
      ),
    )
    /**
     * Resolve one message's text, then publish the request the frame-wide dialog
     * answers. A message with no prose (a tool-only turn) has nothing to hand off,
     * so it says so instead of opening an empty dialog.
     */
    const openHandoffMessage = (sessionId: string, messageId: string): void => {
      const services = handoffServices()
      if (services === undefined) return
      void messageText(services.sessions, sessionId as SessionId, messageId)
        .then((text) => {
          const notice = messageReadNotice(text)
          if (notice !== undefined) {
            ctx.contextMenus?.notify(t(notice))
            return
          }
          requestHandoff(sessionId, text as string)
        })
        .catch(() => ctx.contextMenus?.notify(t('handoffMessageReadFailed')))
    }
    // The message action rows live in the host's chat UI package, which is not a dev
    // dependency here; the slot names and their `inject(sessionId)` face are still the
    // documented contract, so the two registrations are typed against it locally.
    // Both slots and the `messageId` owner prop were confirmed on a real preview host
    // (D21–D25 open the dialog and carry the clicked message), so the cast is the
    // type gap, not an unverified runtime assumption.
    const messageRows = ctx.slots as unknown as {
      inject(key: string, effect: () => () => void): () => void
      register(
        options: {
          name: string
          id: string
          order: number
          locale: string
          inject: (sessionId: string) => { open: (messageId: string) => void }
        },
        component: (props: { t: Translate; messageId: string; open: (messageId: string) => void }) => React.ReactNode,
      ): () => void
    }
    for (const [slot, suffix] of [
      ['conversation.chat.assistant-actions', 'assistant'],
      ['conversation.chat.user-actions', 'user'],
    ] as const) {
      messageRows.inject(slot, () =>
        messageRows.register(
          {
            name: slot,
            id: `dev-kit:handoff-${suffix}`,
            order: 20,
            locale: NS,
            inject: (sessionId) => ({ open: (messageId) => openHandoffMessage(sessionId, messageId) }),
          },
          (props) => {
            const config = useMenuConfig(form)
            // Without the services the row would be a button that does nothing;
            // hide it the same way the overlay does.
            if (config.value?.handoff === false || handoffServices() === undefined) return null
            return h(HandoffMessageAction, { t: props.t, messageId: props.messageId, open: props.open })
          },
        ),
      )
    }
    ctx.slots.inject('shell.overlay', () =>
      ctx.slots.register({ name: 'shell.overlay', id: 'dev-kit:handoff', order: 96, locale: NS }, () => {
        const config = useMenuConfig(form)
        const services = handoffServices()
        if (config.value?.handoff === false || services === undefined) return null
        return h(HandoffEntry, {
          t,
          services,
          notify: (message: string) => ctx.contextMenus?.notify(message),
        })
      }),
    )
    // The picker is the same popup posture as quick commands: it hangs off the composer
    // card's top edge, so a pick lands in the draft directly above where it was chosen.
    ctx.slots.inject('conversation.input.overlay', () =>
      ctx.slots.register(
        { name: 'conversation.input.overlay', id: 'dev-kit:repository-picker', order: 20, locale: NS },
        (props) => {
          const config = useMenuConfig(form)
          if (config.value?.repositories === false) return null
          return h(RepositoryPickerPanel, {
            t,
            store: repositoryIndexStore,
            referencesStore: repositoryReferencesStore,
            summaryStore: lease.summaryStore,
            panelState: repositoryPanelState,
            sessionId: props.sessionId,
            visible: ownerVisible(props),
            // The reference is ordinary draft text: the composer's own actions own the
            // caret, the undo step and the send, so no trigger source is registered.
            onInsert: (text: string) => {
              const span = props.inputActions.captureInsertion()
              return props.inputActions.insertText(referenceInsertionText(text, span.start), span)
            },
            // Same phone posture as quick commands: park focus on the card rather
            // than opening the software keyboard over the list.
            phone: isMobileDevice(),
          })
        },
      ),
    )
    // The panel is a popup on the composer card's overlay anchor: input-card
    // width, hanging just above the card (the Host's popupSelect posture).
    ctx.slots.inject('conversation.input.overlay', () =>
      ctx.slots.register(
        { name: 'conversation.input.overlay', id: 'dev-kit:quick-commands', order: 10, locale: NS },
        (props) => {
          const config = useMenuConfig(form)
          // The submit plane is the only phase where the editor accepts edits; a
          // sending composer would either refuse the insert or land it in the
          // message that is already leaving.
          const inputPhase = props.useInput((state) => state.phase)
          if (config.value?.quickCommands === false) return null
          return h(QuickCommandPanel, {
            t,
            library: commandLibrary,
            directoryStore: lease.store,
            summaryStore: lease.summaryStore,
            // The Host's own one-level listing, so the picker never invents paths.
            listDirectories: (path?: string) => {
              const workspaceUi = ctx.get?.('uiWorkspace') ?? ctx.uiWorkspace
              if (!workspaceUi?.listDirectory) return Promise.reject(new Error('directory listing unavailable'))
              return workspaceUi.listDirectory(path)
            },
            // Filling is the composer's own edit, so it stays here with the input
            // actions: capture the caret, insert like a paste (a selection is
            // replaced), and let the editor's single undo step cover the result.
            // No route, no use counter.
            fill: {
              ready: inputPhase === 'plain',
              run: (text: string): FillOutcome => {
                if (inputPhase !== 'plain') return 'busy'
                const span = props.inputActions.captureInsertion()
                return props.inputActions.insertText(text, span) ? 'filled' : 'unavailable'
              },
            },
            // The Host's own phone predicate: the composer here sits behind a
            // software keyboard, so the panel parks focus instead of leaving it
            // on the search field.
            phone: isMobileDevice(),
            panelState: quickPanelState,
            sessionId: props.sessionId,
            visible: ownerVisible(props),
          })
        },
      ),
    )
    // The favorites fill a slot owned by the model picker: without that plugin the
    // menu never exists, so this registration waits for both services instead of
    // making the whole Dev Kit require them.
    registerModelFavorites(ctx, { store: favoritesStore, form, t })
    const organizationCatalog = createOrganizationCatalogController({
      url: () => organizationCatalogUrl(document.baseURI, window.location.origin),
      fetch: (...args) => window.fetch(...args),
      document,
    })
    ctx.effect(() => () => organizationCatalog.dispose(), 'dev-kit: auxiliary model catalog')
    ctx.slots.inject('settings.section', () =>
      ctx.slots.register(
        {
          name: 'settings.section',
          id: 'dev-kit',
          order: 65,
          label: () => t('settingsTitle'),
          locale: NS,
          inject: () => ({
            form,
            legacyForm:
              ctx.get?.('configForms')?.get<CodeSettings>('code-server') ??
              ctx.configForms?.get<CodeSettings>('code-server'),
            // Read once per render: the tab registers through this service, so its
            // absence is exactly what the settings page should report.
            hasBetterSidebar: Boolean((ctx as unknown as { get?: (name: string) => unknown }).get?.('betterSidebar')),
            sidebarPages: sidebarPages(),
            catalog: organizationCatalog,
            t,
          }),
        },
        DevKitSettingsWithCatalog,
      ),
    )
  }
  return {
    inject: INJECT,
    apply,
    SessionDirectoryMenuItem,
    DevKitSettings,
    HeaderDirectoryMenu,
    SideCardClose,
    PhoneSeat,
    useDirectorySnapshot,
    acquireDirectoryStore,
    aggregateRecentDirectories,
    relativeWorkspacePath,
    __pure: {
      LIMITS,
      text,
      validPath,
      canBrowse,
      pathKey,
      relativeWorkspacePath,
      agentMarkerLabel,
      checkoutKey,
      validSnapshot,
      validSummary,
      readSnapshotBody,
      createDirectoryStore,
      createSummaryStore,
      aggregateRecentDirectories,
      hostUrl,
      folderCapability,
      openFolder,
      actionMessage,
      createLauncherState,
      preloadLauncher,
      preloadRegistrar,
      MODULES,
      latestTaskDirectory,
      currentCwdTargets,
      containsCwd,
      safeCodeLink,
      navigateMenuLinks,
      menuLocations,
      createMenuSurfaceState,
      currentDirectorySummary,
      gitIndicators,
      gitStatusTitle,
      validTracking,
      shortcutActions,
      settingsValues,
      gwmStatusView,
      connectionErrors,
      settingsOperations,
      agentActivityTime,
      orderAgentMarkers,
      fittedMarkerCount,
      fitAgentMarkers,
      primaryDirectory,
      resolveLock,
      createDirectoryLockStore,
      FAVORITE_ROWS,
      createFavoritesStore,
      favoriteModelName,
      favoriteSelected,
      favoriteSelection,
      readFavorites,
      visibleFavorites,
      questionJumpOn,
      pickPreviousQuestion,
      readJumpSeat,
      jumpToPreviousQuestion,
      sessionStatusSourceOf,
      sessionStatusObservable,
    },
    __components: { HeaderDirectoryMenu, QuickCommandButton, QuickCommandPanel, DirectoryStrip, QuestionJumpSeat },
    __quick: {
      COMMAND_LIMITS,
      COMMAND_ROUTES,
      validCommandItem,
      readCommandLibrary,
      createCommandLibrary,
      createQuickPanelState,
      postCommand,
      rejectionText,
      newCommandId,
    },
  }
}

export const { inject, apply, __pure, __components, __quick } = createClientPlugin()

// Helpers that moved to their own modules are re-exported so the public surface of
// this entry stays unchanged for existing consumers and tests.
export { aggregateRecentDirectories, relativeWorkspacePath }
export { acquireDirectoryStore, useDirectorySnapshot }
export { DevKitSettings }
export { HeaderDirectoryMenu, SessionDirectoryMenuItem, DirectoryStrip, SideCardClose }
export { PhoneSeat, phoneOptionOn }
export { OPEN_STATE_SAMPLE_MS, useSampledOpenState } from './mobile-side-card-close.tsx'
export {
  JUMP_FLASH_MS,
  CONTENT_SETTLE_MS,
  QuestionJumpSeat,
  questionJumpOn,
  useQuestionJump,
} from './question-jump.tsx'
export { jumpToPreviousQuestion, pickPreviousQuestion, readJumpSeat } from './question-jump-model.ts'
export { TURN_RAIL_ATTRIBUTE, useWideTurnRail } from './turn-rail.ts'
export type { OrganizationSecondaryOwnerProps, OrganizationToolbarOwnerProps } from './organization/contracts.ts'
export {
  ORGANIZATION_SECONDARY,
  ORGANIZATION_SECONDARY_DEFAULT,
  ORGANIZATION_TOOLBAR,
  ORGANIZATION_TOOLBAR_DEFAULT,
} from './organization/contracts.ts'
