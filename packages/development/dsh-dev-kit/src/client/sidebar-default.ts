/**
 * The default right Sidebar: expand it for a Session, and seed the page it shows.
 *
 * Two independent behaviours, both owned by this module because both act on the
 * same public face (`ctx.sidebarRight`):
 *
 * 1. **Auto-expand** — the first time a Session appears on screen it expands the
 *    column. The identity is remembered in browser storage, so a Session is
 *    expanded once and a reload or a manual collapse is never undone. Narrow
 *    viewports are skipped: below the frame's breakpoint the panel opens
 *    fullscreen and would cover the conversation instead of sitting beside it.
 * 2. **Default page** — when the column expands onto an empty layout, the Host
 *    seeds its guide tab (`defaultSeed`). This module replaces that lone guide
 *    with the page the user chose, so expanding shows that page directly. Inventory
 *    notifications only schedule the replacement: mutating inside the Host's
 *    synchronous notification would re-enter its layout/lifecycle reconciliation.
 *
 * Both actions go through the navigation controller, which expands the column as
 * part of opening a tab. The face exposes no observable for the layout, so the
 * "is it expanded yet" question is sampled — and only while a lone guide sits in
 * a collapsed column, the one state where the answer changes what happens.
 */
import type { ObservableLike } from './outline/dsh-contract.ts'

/** The Host's own default page: the guide tab every empty expansion is seeded with. */
export const GUIDE_KIND = 'guide'

/** Browser key holding the Sessions this module already expanded. */
export const SIDEBAR_DEFAULT_SEEN_KEY = 'dsh-dev-kit.sidebar-default.seen.v1'

/** How many Session identities that key keeps; the oldest are dropped first. */
export const SIDEBAR_DEFAULT_SEEN_LIMIT = 500

/**
 * How often a collapsed lone guide is re-checked, in ms. Only one narrow state
 * starts this timer — a saved layout holding nothing but the guide — and the
 * first expansion, or any other tab change, ends it.
 */
export const SIDEBAR_DEFAULT_SAMPLE_MS = 250

/** Frames an expansion may be retried for while the Session's seat is still mounting. */
const EXPAND_ATTEMPTS = 20

/** One resolved settings row; every field has a value, whatever the stored config held. */
export interface SidebarDefaultSettings {
  enabled: boolean
  autoOpen: boolean
  /** A registered page kind, or `''` for "keep the guide". */
  tab: string
}

/** One open tab as the inventory publishes it. */
export interface SidebarDefaultOpenTab {
  readonly sessionId: string
  readonly tabId: string
  readonly kind: string
}

/**
 * The part of `ctx.sidebarRight` this module drives.
 *
 * Structural on purpose: the package carries no Host type dependency, and these
 * are exactly the members the behaviour reads.
 */
export interface SidebarDefaultRight {
  readonly mounted: ObservableLike<string | undefined>
  readonly openTabs: ObservableLike<readonly SidebarDefaultOpenTab[]>
  openTab(kind: string, options?: { replaceTab?: string }): void
  isExpanded(): boolean
  toggleExpanded(): void
}

/** The tab registry, narrowed to the one lookup that decides whether a page exists. */
export interface SidebarDefaultPages {
  get(kind: string): unknown
}

/** The settings form, narrowed to a snapshot read and a change notification. */
export interface SidebarDefaultForm {
  getSnapshot():
    | { readonly status: string; readonly value?: { readonly sidebarDefault?: unknown } | undefined }
    | undefined
  subscribe?(listener: () => void): () => void
}

/** Everything the module reads; all of it is injectable so the behaviour is testable. */
export interface SidebarDefaultDeps {
  readonly right: SidebarDefaultRight
  readonly pages: SidebarDefaultPages
  readonly form?: SidebarDefaultForm | undefined
  /** Browser storage for the expanded-Session identities; absent disables remembering. */
  readonly storage?: Pick<Storage, 'getItem' | 'setItem'> | undefined
  /** Narrow-layout test; a narrow viewport never auto-expands. */
  readonly narrow?: (() => boolean) | undefined
  /** Defer a replacement or mount retry until after this stack; defaults to the next animation frame. */
  readonly schedule?: ((run: () => void) => void) | undefined
}

export interface SidebarDefaultController {
  /** Re-read the settings row and start or stop accordingly. */
  sync(): void
  dispose(): void
}

/**
 * Normalize one stored settings row.
 *
 * The Host schema already validates the leaves; this repeats the checks that keep
 * a hand-edited or older document from driving the column with a value the
 * browser cannot use.
 * @param value - the `sidebarDefault` row, or anything else.
 * @returns every field with a value.
 */
export function resolveSidebarDefault(value: unknown): SidebarDefaultSettings {
  const source =
    value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  return {
    enabled: source.enabled === true,
    autoOpen: source.autoOpen !== false,
    tab: typeof source.tab === 'string' && source.tab.length <= 200 ? source.tab : '',
  }
}

/**
 * Read the remembered Session identities.
 * @param storage - browser storage, or nothing when unavailable.
 * @returns the identities, newest last; unreadable content reads as empty.
 */
export function readSeenSessions(storage: Pick<Storage, 'getItem'> | undefined): string[] {
  if (storage === undefined) return []
  try {
    const raw = storage.getItem(SIDEBAR_DEFAULT_SEEN_KEY)
    if (raw === null) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const seen: string[] = []
    for (const item of parsed) {
      if (typeof item === 'string' && item !== '' && !seen.includes(item)) seen.push(item)
    }
    return seen.slice(-SIDEBAR_DEFAULT_SEEN_LIMIT)
  } catch (_unreadable) {
    // A corrupt or blocked key only costs one extra expansion, never a crash.
    return []
  }
}

/**
 * Remember one Session identity, keeping the newest {@link SIDEBAR_DEFAULT_SEEN_LIMIT}.
 * @param storage - browser storage, or nothing when unavailable.
 * @param seen - the current identities, newest last; updated in place.
 * @param sessionId - the Session that was just expanded.
 * @returns the identities that are now stored.
 */
export function rememberSession(
  storage: Pick<Storage, 'getItem' | 'setItem'> | undefined,
  seen: string[],
  sessionId: string,
): string[] {
  const next = seen.filter((item) => item !== sessionId)
  next.push(sessionId)
  while (next.length > SIDEBAR_DEFAULT_SEEN_LIMIT) next.shift()
  seen.splice(0, seen.length, ...next)
  if (storage === undefined) return seen
  try {
    storage.setItem(SIDEBAR_DEFAULT_SEEN_KEY, JSON.stringify(next))
  } catch (_unwritable) {
    // Storage being full or blocked leaves the in-memory list authoritative.
  }
  return seen
}

/**
 * Pick the page an expansion should land on.
 * @param settings - the resolved row.
 * @param pages - the tab registry.
 * @returns the kind to open, or `undefined` to keep the Host's own page.
 */
export function preferredPage(settings: SidebarDefaultSettings, pages: SidebarDefaultPages): string | undefined {
  if (settings.tab === '' || settings.tab === GUIDE_KIND) return undefined
  return pages.get(settings.tab) === undefined ? undefined : settings.tab
}

/**
 * Decide whether a lone guide tab is the one this module replaces.
 * @param sessionId - the Session on screen.
 * @param tabs - every open tab the inventory knows, across Sessions.
 * @returns the guide's tab id when it is that Session's only tab.
 */
export function loneGuideTab(
  sessionId: string | undefined,
  tabs: readonly SidebarDefaultOpenTab[],
): string | undefined {
  if (sessionId === undefined) return undefined
  const own = tabs.filter((tab) => tab.sessionId === sessionId)
  const only = own.length === 1 ? own[0] : undefined
  return only?.kind === GUIDE_KIND ? only.tabId : undefined
}

/**
 * The browser's own storage, or nothing where reaching it throws.
 *
 * A sandboxed frame or a blocked origin throws on the property read itself, so
 * the read is what needs guarding rather than the calls that follow it.
 * @returns the storage, or `undefined` when unavailable.
 */
export function browserStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch (_blocked) {
    return undefined
  }
}

/** Defer one attempt to the next frame, so React has committed the Session's seat. */
function nextFrame(run: () => void): void {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => run())
  else setTimeout(run, 16)
}

/**
 * Own the two behaviours for one plugin lifetime.
 * @param deps - the services, settings source and environment hooks.
 * @returns a controller whose `dispose` releases every subscription and timer.
 */
export function createSidebarDefault(deps: SidebarDefaultDeps): SidebarDefaultController {
  const schedule = deps.schedule ?? nextFrame
  const narrow = deps.narrow ?? (() => false)
  const seen = readSeenSessions(deps.storage)
  let settings = resolveSidebarDefault(readSettings(deps.form))
  let releases: Array<() => void> = []
  let sampleTimer: ReturnType<typeof setInterval> | undefined
  let pendingGuideFollow: { readonly sessionId: string } | undefined
  let active = false
  let disposed = false

  function readSettings(form: SidebarDefaultForm | undefined): unknown {
    const snapshot = form?.getSnapshot()
    return snapshot?.status === 'ready' ? snapshot.value?.sidebarDefault : undefined
  }

  function stopSampling(): void {
    if (sampleTimer === undefined) return
    clearInterval(sampleTimer)
    sampleTimer = undefined
  }

  /** Keep re-reading the open state while a collapsed lone guide is the current shape. */
  function startSampling(): void {
    if (sampleTimer !== undefined || disposed || !active) return
    sampleTimer = setInterval(() => {
      if (disposed || !active) {
        stopSampling()
        return
      }
      followGuide()
    }, SIDEBAR_DEFAULT_SAMPLE_MS)
  }

  /** Coalesce inventory notifications without re-entering the Host's current store commit. */
  function scheduleGuideFollow(sessionId: string): void {
    if (pendingGuideFollow?.sessionId === sessionId) return
    const pending = { sessionId }
    pendingGuideFollow = pending
    schedule(() => {
      if (pendingGuideFollow !== pending) return
      pendingGuideFollow = undefined
      if (disposed || !active || deps.right.mounted.getSnapshot() !== pending.sessionId) return
      // Re-read the guide and its page instead of carrying a tab id across a frame.
      followGuide()
    })
  }

  /** Replace the Session's lone guide once its column is actually showing. */
  function followGuide(): void {
    const current = resolveSidebarDefault(readSettings(deps.form))
    const page = current.enabled ? preferredPage(current, deps.pages) : undefined
    if (page === undefined) {
      stopSampling()
      return
    }
    const sessionId = deps.right.mounted.getSnapshot()
    const guideTabId = loneGuideTab(sessionId, deps.right.openTabs.getSnapshot())
    // Still collapsed: that is the state this timer exists to wait out.
    if (guideTabId === undefined) {
      stopSampling()
      return
    }
    if (!deps.right.isExpanded()) {
      startSampling()
      return
    }
    replaceGuide(page, guideTabId)
  }

  function replaceGuide(page: string, guideTabId: string): void {
    try {
      deps.right.openTab(page, { replaceTab: guideTabId })
    } catch (_unmounted) {
      // The Session's seat is not mounted yet; the next commit or sample retries.
    }
    stopSampling()
  }

  /** Expand the column for one Session, retrying while its seat finishes mounting. */
  function expandFor(sessionId: string, attempts: number): void {
    if (disposed || !active) return
    if (deps.right.mounted.getSnapshot() !== sessionId) return
    if (seen.includes(sessionId)) return
    const page = preferredPage(settings, deps.pages)
    try {
      if (page !== undefined) deps.right.openTab(page)
      else if (!deps.right.isExpanded()) deps.right.toggleExpanded()
      rememberSession(deps.storage, seen, sessionId)
    } catch (_unmounted) {
      // `openTab` and `toggleExpanded` throw until the Session's seat is mounted.
      if (attempts > 0) schedule(() => expandFor(sessionId, attempts - 1))
    }
  }

  function onMounted(): void {
    if (disposed || !active) return
    pendingGuideFollow = undefined
    const sessionId = deps.right.mounted.getSnapshot()
    if (sessionId === undefined) {
      stopSampling()
      return
    }
    if (settings.autoOpen && !narrow() && !seen.includes(sessionId)) expandFor(sessionId, EXPAND_ATTEMPTS)
    // The arriving Session may already carry a lone guide from a saved layout, and
    // a Session switch does not change the tab inventory this listener watches.
    onOpenTabs()
  }

  function onOpenTabs(): void {
    if (disposed || !active) return
    const page = preferredPage(settings, deps.pages)
    if (page === undefined) {
      pendingGuideFollow = undefined
      stopSampling()
      return
    }
    const sessionId = deps.right.mounted.getSnapshot()
    const guideTabId = loneGuideTab(sessionId, deps.right.openTabs.getSnapshot())
    if (sessionId === undefined || guideTabId === undefined) {
      pendingGuideFollow = undefined
      stopSampling()
      return
    }
    // The Host still has lifecycle reconciliation to finish after this notification.
    if (deps.right.isExpanded()) scheduleGuideFollow(sessionId)
    else {
      pendingGuideFollow = undefined
      startSampling()
    }
  }

  function start(): void {
    if (active || disposed) return
    active = true
    releases = [deps.right.mounted.subscribe(onMounted), deps.right.openTabs.subscribe(onOpenTabs)]
    // Enabling the module is not a Session arriving: only the guide in an already
    // saved layout is acted on, so the column never pops open from a settings save.
    onOpenTabs()
  }

  function stop(): void {
    active = false
    pendingGuideFollow = undefined
    stopSampling()
    for (const release of releases.splice(0).reverse()) release()
  }

  function sync(): void {
    if (disposed) return
    settings = resolveSidebarDefault(readSettings(deps.form))
    stop()
    if (settings.enabled) start()
  }

  const releaseForm = deps.form?.subscribe?.(sync)
  sync()

  return {
    sync,
    dispose(): void {
      if (disposed) return
      disposed = true
      stop()
      releaseForm?.()
    },
  }
}
