import {
  Component,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { reclassifyRequest, subscribeReclassify } from '../organization/reclassify-request.ts'
import { isBehindModal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SidebarSectionOwnerProps } from './contract/slots.ts'
import type { BrowserViewsSnapshot } from './view-model.ts'
import { CLASSIFIED_VIEW, NATIVE_VIEW } from './view-model.ts'
import { createScrollerBroker } from './scroller-broker.ts'
import type { ScrollHandoff } from './scroll-handoff.ts'
import css from './BrowserViewsFrame.module.css'

type ViewSlots = PropsRenderSlots<'sidebar.workspaces' | 'sidebar.workspaces.view.tab' | 'sidebar.workspaces.view'>
export type BrowserViewsFrameProps = SidebarSectionOwnerProps &
  ViewSlots &
  PropsLocale<'plugin.dev-kit.sidebar-shell'> & {
    readonly views: BrowserViewsSnapshot
    readonly selectView: (id: string) => void
    readonly faultView: (id: string) => void
    readonly faultTab: (id: string) => void
    readonly scrollHandoff: ScrollHandoff
  }

/** Final containment for extension assembly errors, which the core intentionally rethrows. */
class ViewBoundary extends Component<
  {
    readonly onFault: () => void
    readonly children: ReactNode
  },
  { failed: boolean }
> {
  override state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }
  override componentDidCatch(): void {
    this.props.onFault()
  }
  override render(): ReactNode {
    return this.state.failed ? null : this.props.children
  }
}

/** Calls the authorized renderer inside the local extension-only boundary. */
function BodyOutlet({
  renderSlot,
  id,
  wide,
  collapsed,
  active,
  expandSidebar,
  hookContext,
}: ViewSlots &
  SidebarSectionOwnerProps & {
    readonly id: string
    readonly active: boolean
    readonly hookContext: ReturnType<ReturnType<typeof createScrollerBroker>['contextFor']>
  }) {
  return renderSlot(
    'sidebar.workspaces.view',
    { wide, collapsed, active, expandSidebar },
    { entryKey: id, hookContext },
  )
}

/** Delay icon rendering until it is inside the tab-only assembly error boundary. */
function IconOutlet({ renderSlot, id, active }: ViewSlots & { readonly id: string; readonly active: boolean }) {
  return renderSlot('sidebar.workspaces.view.tab', { size: 14, active }, { only: id })
}

/** Fixed, shell-owned frame: neither extension HMR nor selection replaces the native parent/key. */
export function BrowserViewsFrame({
  wide,
  collapsed,
  expandSidebar,
  views,
  selectView,
  faultView,
  faultTab,
  scrollHandoff,
  renderSlot,
  t,
}: BrowserViewsFrameProps) {
  const [broker] = useState(() => createScrollerBroker(scrollHandoff.useSectionScroller().bindScrollerRef))
  const pending = useRef<number | undefined>(undefined)
  const strip = wide && views.tabs.length > 0
  // Hiding the native tab is a display preference only: with no other view able to render,
  // the official session list keeps the strip's only seat instead of leaving the column empty.
  const fallbackView = views.tabs.find((tab) => tab.available)
  const hideNative = strip && views.hideNative && fallbackView !== undefined
  const requested = wide ? views.active : NATIVE_VIEW
  const active = hideNative && requested === NATIVE_VIEW && fallbackView !== undefined ? fallbackView.id : requested
  const reclassify = useSyncExternalStore(subscribeReclassify, reclassifyRequest, () => undefined)
  const categoriesAvailable = views.tabs.some((tab) => tab.id === CLASSIFIED_VIEW && tab.available)
  /** The one request this frame already routed; a request it cannot answer stays inert. */
  const routedReclassify = useRef<number | undefined>(undefined)
  useEffect(() => {
    // This explicit DevKit menu action opens the category editor. It never replaces
    // the native browser or changes its search, rows or ordering.
    if (!reclassify || !wide || !categoriesAvailable) return
    // Route each request once. Retiring it is the owning category section's job, so a
    // request that section never answers must not drag the reader back to Classified
    // every time they select Sessions again.
    if (routedReclassify.current === reclassify.serial) return
    routedReclassify.current = reclassify.serial
    if (active !== CLASSIFIED_VIEW) selectView(CLASSIFIED_VIEW)
  }, [reclassify, wide, categoriesAvailable, active, selectView])
  useLayoutEffect(() => {
    broker.activate(active)
  }, [active, broker])
  // Pane callback refs release the active binding on unmount. The broker owns no
  // external listeners; its map is collected with the frame, including StrictMode replay.
  const nativeExpand = useCallback(() => {
    // Official session.search inspects [inert], then invokes this owner callback.
    // Select first, then expand. This callback also runs from the official Browser's
    // search effect: never flushSync from a lifecycle. Its normal expand-slide delay
    // gives React a commit before it focuses; that timing still needs live validation.
    window.clearTimeout(pending.current)
    pending.current = undefined
    selectView(NATIVE_VIEW)
    broker.activate(NATIVE_VIEW)
    expandSidebar()
  }, [selectView, broker, expandSidebar])
  const frame = useRef<HTMLDivElement>(null)
  const dragging = useRef(false)
  const dragSource = useRef<Node | null>(null)
  const dragRevision = useRef(0)
  const [blocked, setBlocked] = useState(false)
  const clearDrag = useCallback(() => {
    dragRevision.current += 1
    dragging.current = false
    dragSource.current = null
    setBlocked(false)
  }, [])
  useEffect(() => {
    window.addEventListener('dragend', clearDrag, true)
    window.addEventListener('drop', clearDrag, true)
    window.addEventListener('blur', clearDrag)
    return () => {
      window.removeEventListener('dragend', clearDrag, true)
      window.removeEventListener('drop', clearDrag, true)
      window.removeEventListener('blur', clearDrag)
      dragRevision.current += 1
      dragging.current = false
      dragSource.current = null
    }
  }, [clearDrag])
  const dragIsActive = (): boolean => {
    if (dragging.current && dragSource.current?.isConnected === false) clearDrag()
    return dragging.current
  }
  const tabButtons = useRef(new Map<string, HTMLButtonElement>())
  useEffect(
    () => () => {
      window.clearTimeout(pending.current)
    },
    [],
  )
  const request = (id: string, button: HTMLButtonElement): void => {
    if (dragIsActive() || isBehindModal(button)) {
      setBlocked(true)
      return
    }
    setBlocked(false)
    window.clearTimeout(pending.current)
    // Do not stop/prevent the native pointer/click: normal document outside-dismiss
    // completes before changing hidden/inert. No private menu/picker state is read.
    pending.current = window.setTimeout(() => {
      pending.current = undefined
      if (dragIsActive() || isBehindModal(button)) {
        setBlocked(true)
        return
      }
      selectView(id)
    }, 0)
  }
  const tabs = hideNative
    ? views.tabs
    : [{ id: NATIVE_VIEW, label: t('views.native'), available: true, generation: 0 }, ...views.tabs]
  return (
    <div
      className={css.frame}
      ref={frame}
      // The wide shell is the only layout that publishes a size container for the panes;
      // the rail keeps its content-sized seat.
      data-wide={wide ? '' : undefined}
      onDragStartCapture={(event) => {
        dragging.current = true
        dragSource.current = event.target instanceof Node ? event.target : null
        const revision = ++dragRevision.current
        const nativeEvent = event.nativeEvent
        // A descendant may cancel dragstart in bubble. Cancelled starts have no dragend.
        queueMicrotask(() => {
          if (revision !== dragRevision.current) return
          if (nativeEvent.defaultPrevented || dragSource.current?.isConnected === false) clearDrag()
        })
      }}
      onDragEndCapture={clearDrag}
    >
      {strip && (
        <div className={css.tabs} role="tablist" data-view-strip="" aria-label={t('views.label')}>
          {tabs.map(({ id, label, available, generation }, index) => (
            <button
              key={id}
              type="button"
              role="tab"
              ref={(element) => {
                if (element) tabButtons.current.set(id, element)
                else tabButtons.current.delete(id)
              }}
              id={`native-sidebar-tab-${id}`}
              aria-controls={`native-sidebar-pane-${id}`}
              aria-selected={active === id}
              tabIndex={active === id ? 0 : -1}
              aria-disabled={!available}
              className={css.tab}
              onClick={(event) => {
                if (available) request(id, event.currentTarget)
              }}
              onKeyDown={(event) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
                event.preventDefault()
                const step = event.key === 'ArrowLeft' ? -1 : 1
                const targetIndex =
                  event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? tabs.length - 1
                      : (index + step + tabs.length) % tabs.length
                const target = tabs[targetIndex]
                if (target) tabButtons.current.get(target.id)?.focus()
              }}
            >
              {id !== NATIVE_VIEW && (
                <span className={css.icon} aria-hidden="true">
                  <ViewBoundary
                    key={generation}
                    onFault={() => {
                      faultTab(id)
                    }}
                  >
                    <IconOutlet renderSlot={renderSlot} id={id} active={active === id} />
                  </ViewBoundary>
                </span>
              )}
              <span className={css.label}>{label}</span>
            </button>
          ))}
        </div>
      )}
      {blocked && (
        <p className={css.notice} role="status">
          {t('views.interaction')}
        </p>
      )}
      <div
        key="native"
        id="native-sidebar-pane-native"
        data-native-sidebar-pane="native"
        role={strip && !hideNative ? 'tabpanel' : undefined}
        aria-labelledby={strip && !hideNative ? 'native-sidebar-tab-native' : undefined}
        hidden={active !== NATIVE_VIEW}
        {...(active !== NATIVE_VIEW ? { inert: '' } : {})}
        className={css.pane}
      >
        {renderSlot(
          'sidebar.workspaces',
          { wide, collapsed, expandSidebar: nativeExpand },
          { hookContext: broker.contextFor(NATIVE_VIEW) },
        )}
      </div>
      {views.tabs.map(({ id, available, bodyGeneration }) => (
        <div
          key={id}
          id={`native-sidebar-pane-${id}`}
          role="tabpanel"
          aria-labelledby={`native-sidebar-tab-${id}`}
          data-native-sidebar-pane={id}
          hidden={active !== id}
          {...(active !== id ? { inert: '' } : {})}
          className={css.pane}
        >
          {available && (
            <ViewBoundary
              key={bodyGeneration}
              onFault={() => {
                faultView(id)
              }}
            >
              <BodyOutlet
                renderSlot={renderSlot}
                id={id}
                wide={wide}
                collapsed={collapsed}
                active={active === id}
                expandSidebar={expandSidebar}
                hookContext={broker.contextFor(id)}
              />
            </ViewBoundary>
          )}
        </div>
      ))}
    </div>
  )
}
