// Controlled adaptation of @deepseek-ai/dsh-client-ui-sidebar@0.2.2-rc.5 SidebarRoot.tsx.
// Copyright (c) 2026 DeepSeek. MIT; see THIRD-PARTY-NOTICES.md.
// The official shell responsibilities remain; only its browser seat becomes a fixed views frame.
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import {
  FishLogo,
  IconAppsAddOutlineRegular,
  IconNewChatOutlineMedium,
  IconNewChatOutlineRegular,
  IconPanelLeftOutlineRegular,
  IconPinFillRegular,
  focusWithoutRing,
  isBehindModal,
  isDarwinDesktop,
  Menu,
  ShortcutKeys,
  Tooltip,
  useModalLayer,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  InjectFace,
  PropsRenderFactories,
  PropsRenderSlots,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  SidebarPanelActionsOwnerProps,
  SidebarPanelMetadata,
  SidebarRootComponentProps,
  SidebarRootInjected,
  SidebarSectionOwnerProps,
} from './contract/slots.ts'
import { FIXED_PANEL_ID } from './panel-pins.ts'
import { createScrollHandoff } from './scroll-handoff.ts'
import { BrowserViewsFrame } from './BrowserViewsFrame.tsx'
import css from './SidebarRoot.module.css'

const COLLAPSE_SETTLE_MS = 150
const SCROLLBAR_LINGER_MS = 2000

type PanelRowProps = Pick<SidebarPanelMetadata, 'id' | 'label'> &
  Pick<SidebarSectionOwnerProps, 'wide'> &
  Pick<PropsRuntime<'sidebar'>, 'usePanelInfo'> &
  Pick<InjectFace<SidebarRootInjected>, 'selectPanel' | 'trackEntryClick' | 'setPinned'> & {
    readonly unpinLabel: string
    readonly unpinTooltip: string
    readonly canUnpin: boolean
  } & PropsRenderFactories
function officialEntry(id: string): 'plugin' | 'cron' | undefined {
  if (id === 'plugins') return 'plugin'
  return id === 'schedules' ? 'cron' : undefined
}
function PanelRow({
  id,
  label,
  wide,
  unpinLabel,
  unpinTooltip,
  canUnpin,
  usePanelInfo,
  selectPanel,
  setPinned,
  trackEntryClick,
  renderFactorySlot,
}: PanelRowProps) {
  const active = usePanelInfo((info) => info.activePanelId === id)
  return (
    <div className={clsx(css.panelEntry, wide && css.panelEntryWide, active && css.panelEntryActive)}>
      <Tooltip label={label} delayMs={500} disabled={wide}>
        <button
          type="button"
          className={css.panelRow}
          aria-label={label}
          aria-current={active ? 'page' : undefined}
          onClick={() => {
            const entry = officialEntry(id)
            if (entry !== undefined) trackEntryClick({ menu_name: entry, position: 'sidebar' })
            selectPanel(id)
          }}
        >
          <span className={css.panelGlyph} aria-hidden="true">
            {renderFactorySlot('sidebar.panel.icon', { id, size: wide ? 16 : 18, active })}
          </span>
          {wide && <span className={clsx(css.panelTitle, css.wide)}>{label}</span>}
        </button>
      </Tooltip>
      {wide && canUnpin && (
        <Tooltip label={unpinTooltip} side="bottom" align="end" delayMs={500} portal>
          <button
            type="button"
            className={css.panelUnpin}
            aria-label={unpinLabel}
            onClick={(event) => {
              // Both elements belong to this shell; no Browser DOM is inspected.
              const navigation = event.currentTarget.closest('nav') as HTMLElement
              const more = navigation.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement
              focusWithoutRing(more)
              setPinned(id, false)
            }}
          >
            <IconPinFillRegular size={14} />
          </button>
        </Tooltip>
      )}
    </div>
  )
}

type PanelMoreMenuProps = Pick<SidebarSectionOwnerProps, 'wide'> &
  Omit<SidebarPanelActionsOwnerProps, 'onDismiss'> &
  PropsRenderSlots<'sidebar.panellist.actions'> &
  Pick<InjectFace<SidebarRootInjected>, 'trackEntryClick'> & { readonly label: string }
function PanelMoreMenu({
  wide,
  label,
  entries,
  onOpen,
  onPinnedChange,
  trackEntryClick,
  renderSlot,
}: PanelMoreMenuProps) {
  const [open, setOpen] = useState(false)
  const onDismiss = (): void => {
    setOpen(false)
  }
  return (
    <Menu
      open={open}
      onClose={onDismiss}
      portal
      autoFocus
      className={css.moreAnchor}
      listClassName={css.moreMenu}
      anchor={
        <Tooltip label={label} delayMs={500} disabled={wide}>
          <button
            type="button"
            className={css.panelRow}
            aria-label={label}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={() => {
              trackEntryClick({ menu_name: 'more', position: 'sidebar' })
              setOpen((value) => !value)
            }}
          >
            <span className={css.panelGlyph} aria-hidden="true">
              <IconAppsAddOutlineRegular size={wide ? 16 : 18} />
            </span>
            {wide && <span className={clsx(css.panelTitle, css.wide)}>{label}</span>}
          </button>
        </Tooltip>
      }
    >
      {renderSlot('sidebar.panellist.actions', { entries, onOpen, onPinnedChange, onDismiss })}
    </Menu>
  )
}

export function SidebarRoot({
  collapsed,
  width,
  drawer,
  startSession,
  toggleSidebar,
  selectPanel,
  setPinned,
  trackEntryClick,
  useRemoteAccess,
  usePanels,
  useEntryPins,
  useEntryActions,
  useShortcuts,
  usePanelInfo,
  useViews,
  selectView,
  faultView,
  faultTab,
  t,
  renderSlot,
  renderFactorySlot,
}: SidebarRootComponentProps) {
  const panels = usePanels((snapshot) => snapshot)
  const unpinned = useEntryPins((ids) => ids)
  const activePanelId = usePanelInfo((info) => info.activePanelId)
  const hasEntryActions = useEntryActions((registered) => registered)
  const views = useViews((snapshot) => snapshot)
  const shortcut = useShortcuts((rows) => rows.find((row) => row.id === 'sidebar.left.toggle'))
  const newShortcut = useShortcuts((rows) => rows.find((row) => row.id === 'session.new'))
  const canStartSession = useRemoteAccess('session/create')
  const toggleLabel = collapsed ? t('toggle.open') : t('toggle.collapse')
  const [settled, setSettled] = useState(collapsed)
  useEffect(() => {
    if (drawer || !collapsed) {
      setSettled(collapsed)
      return
    }
    const timer = window.setTimeout(() => {
      setSettled(true)
    }, COLLAPSE_SETTLE_MS)
    return () => {
      window.clearTimeout(timer)
    }
  }, [collapsed, drawer])
  const windowsTitlebar = document.documentElement.hasAttribute('data-windows-titlebar')
  const wide = drawer || (windowsTitlebar ? !collapsed : !collapsed || !settled)
  const [scrollHandoff] = useState(createScrollHandoff)
  const openNewSession = (): void => {
    trackEntryClick({ menu_name: 'new_session', position: windowsTitlebar && collapsed ? 'titlebar' : 'sidebar' })
    startSession()
  }
  const captionTooltipSide = windowsTitlebar ? 'bottom' : 'right'
  const lastWideWidth = useRef(width)
  if (drawer || !collapsed) lastWideWidth.current = width
  const animateRail = useRef(!collapsed)
  if (drawer || !collapsed) animateRail.current = !collapsed
  const column = useRef<HTMLDivElement>(null)
  const sidebarFocus = useRef<Element | null>(null)
  useModalLayer(column, drawer && !collapsed, toggleSidebar)
  useLayoutEffect(() => {
    if (!collapsed) return
    const controlled = sidebarFocus.current?.getAttribute('aria-controls')?.split(/\s+/) ?? []
    const ownsMenuFocus = controlled.some((id) => document.getElementById(id)?.contains(document.activeElement))
    if (sidebarFocus.current !== document.activeElement && !ownsMenuFocus) return
    const opener = drawer
      ? column.current?.ownerDocument.querySelector<HTMLElement>('[data-sidebar-opener]')
      : column.current?.querySelector<HTMLElement>('[data-sidebar-toggle]')
    if (opener != null && !isBehindModal(opener)) focusWithoutRing(opener, { preventScroll: true })
  }, [drawer, collapsed])
  const [pointerInside, setPointerInside] = useState(false)
  const lingerTimer = useRef<number | undefined>(undefined)
  const armLinger = (): void => {
    if (lingerTimer.current !== undefined) return
    lingerTimer.current = window.setTimeout(() => {
      lingerTimer.current = undefined
      setPointerInside(false)
    }, SCROLLBAR_LINGER_MS)
  }
  const cancelLinger = (): void => {
    window.clearTimeout(lingerTimer.current)
    lingerTimer.current = undefined
  }
  useEffect(() => {
    if (!pointerInside) return
    const onMove = (event: PointerEvent): void => {
      const rect = column.current?.getBoundingClientRect()
      if (rect === undefined) return
      const inside =
        event.clientX >= rect.left &&
        event.clientX < rect.right &&
        event.clientY >= rect.top &&
        event.clientY < rect.bottom
      if (inside) cancelLinger()
      else armLinger()
    }
    document.addEventListener('pointermove', onMove)
    return () => {
      document.removeEventListener('pointermove', onMove)
      cancelLinger()
    }
  }, [pointerInside])
  // Also clear linger when a pointer left during initial/collapsed rendering.
  useEffect(
    () => () => {
      window.clearTimeout(lingerTimer.current)
    },
    [],
  )
  const darwinDesktop = isDarwinDesktop()
  const toggle = (
    <Tooltip label={toggleLabel} shortcutKeys={shortcut?.keys} delayMs={500} side={captionTooltipSide} portal={drawer}>
      <button
        data-sidebar-toggle
        data-modal-autofocus={drawer || undefined}
        type="button"
        className={clsx(css.iconButton, css.toggle)}
        aria-label={toggleLabel}
        aria-keyshortcuts={shortcut?.aria}
        onClick={() => {
          toggleSidebar()
        }}
      >
        {!wide && !windowsTitlebar && (
          <span className={css.railMark} aria-hidden="true">
            {renderSlot('sidebar.brand.mark', { size: 24 }, { fallback: <FishLogo size={24} /> })}
          </span>
        )}
        <IconPanelLeftOutlineRegular className={css.panelIcon} size={wide || windowsTitlebar ? 16 : 18} />
        {!wide && renderSlot('sidebar.toggle.badge', {})}
      </button>
    </Tooltip>
  )
  return (
    <div
      ref={column}
      onFocusCapture={(event) => {
        sidebarFocus.current = event.target
      }}
      // Marks the column as DevKit's full shell, so a fallback to the minimal one is
      // observable in the DOM (support triage, the desktop-shell harness).
      data-dev-kit-sidebar-shell="full"
      role={drawer ? 'dialog' : undefined}
      data-shortcut-modal={drawer ? 'sidebar' : undefined}
      aria-modal={drawer && !collapsed ? true : undefined}
      aria-label={drawer ? t('navigation.label') : undefined}
      tabIndex={drawer ? -1 : undefined}
      className={clsx(
        css.root,
        !wide && css.collapsed,
        !wide && animateRail.current && css.railIn,
        !drawer && collapsed && wide && css.fading,
        !pointerInside && css.quietBars,
      )}
      style={wide ? { width: !drawer && collapsed ? lastWideWidth.current : width } : undefined}
      onPointerEnter={() => {
        cancelLinger()
        setPointerInside(true)
      }}
      onPointerLeave={() => {
        armLinger()
      }}
    >
      {darwinDesktop && (
        <div className={css.topStrip} data-window-drag>
          {toggle}
        </div>
      )}
      <div className={css.logoRow} data-window-drag>
        {wide &&
          (() => {
            const identity = (
              <span className={css.brandIdentity} aria-hidden="true">
                <span className={css.brandMark}>
                  {renderSlot('sidebar.brand.mark', { size: 24 }, { fallback: <FishLogo size={24} /> })}
                </span>
                <span className={css.brandName}>
                  {renderSlot(
                    'sidebar.brand.name',
                    {},
                    {
                      fallback: <span className={css.fallbackBrandName}>{t('brand.localBuild')}</span>,
                    },
                  )}
                </span>
              </span>
            )
            return darwinDesktop || !canStartSession ? (
              <span className={clsx(css.brand, css.wide)}>{identity}</span>
            ) : (
              <button
                type="button"
                className={clsx(css.brand, css.wide)}
                aria-label={t('session.new.label')}
                aria-keyshortcuts={newShortcut?.aria}
                onClick={openNewSession}
              >
                {identity}
              </button>
            )
          })()}
        {!darwinDesktop && toggle}
      </div>
      {canStartSession && (
        <div className={css.newSessionRow}>
          {renderSlot(
            'sidebar.session.action',
            { wide },
            {
              children: (
                <Tooltip
                  label={t('session.new.label')}
                  shortcutKeys={newShortcut?.keys}
                  delayMs={500}
                  side={captionTooltipSide}
                  disabled={wide}
                >
                  <button
                    type="button"
                    className={css.newSession}
                    aria-label={t('session.new.label')}
                    aria-keyshortcuts={newShortcut?.aria}
                    onClick={openNewSession}
                  >
                    <span className={css.newSessionLabelMask}>
                      <span className={css.newSessionContent}>
                        {wide ? (
                          <IconNewChatOutlineMedium size={14} />
                        ) : (
                          <IconNewChatOutlineRegular size={windowsTitlebar ? 16 : 18} />
                        )}
                        {wide && <span className={clsx(css.newSessionLabel, css.wide)}>{t('session.new')}</span>}
                      </span>
                    </span>
                    {wide && newShortcut !== undefined && newShortcut.keys.length > 0 && (
                      <span className={css.newSessionShortcut} aria-hidden="true">
                        <ShortcutKeys keys={newShortcut.keys} />
                      </span>
                    )}
                  </button>
                </Tooltip>
              ),
            },
          )}
        </div>
      )}
      <div className={css.scrollRegion}>
        <div
          ref={scrollHandoff.bindViewportRef}
          className={css.scrollArea}
          data-sidebar-scrollport={wide ? '' : undefined}
        >
          {panels.length > 0 && (
            <nav className={css.panelList} aria-label={t('panels.label')}>
              {panels
                .filter(({ id }) => id === FIXED_PANEL_ID || !hasEntryActions || !unpinned.includes(id))
                .map(({ id, label }) => (
                  <PanelRow
                    key={id}
                    id={id}
                    label={label}
                    wide={wide}
                    unpinLabel={t('panels.unpin', { name: label })}
                    unpinTooltip={t('panels.unpinTooltip')}
                    canUnpin={hasEntryActions && id !== FIXED_PANEL_ID}
                    setPinned={setPinned}
                    usePanelInfo={usePanelInfo}
                    selectPanel={selectPanel}
                    trackEntryClick={trackEntryClick}
                    renderFactorySlot={renderFactorySlot}
                  />
                ))}
              {hasEntryActions && (
                <PanelMoreMenu
                  wide={wide}
                  label={t('panels.more')}
                  entries={panels
                    .filter(({ id }) => id !== FIXED_PANEL_ID)
                    .map(({ id, label }) => ({
                      id,
                      label,
                      pinned: !unpinned.includes(id),
                      active: id === activePanelId,
                    }))}
                  onOpen={(id) => {
                    const entry = officialEntry(id)
                    if (entry !== undefined) trackEntryClick({ menu_name: entry, position: 'sidebar_more' })
                    const panel = panels.find((candidate) => candidate.id === id)
                    if (panel !== undefined) selectPanel(panel.id)
                  }}
                  onPinnedChange={setPinned}
                  trackEntryClick={trackEntryClick}
                  renderSlot={renderSlot}
                />
              )}
            </nav>
          )}
          <div className={css.regionArea}>
            <BrowserViewsFrame
              wide={wide}
              expandSidebar={() => {
                if (collapsed) toggleSidebar()
              }}
              views={views}
              selectView={selectView}
              faultView={faultView}
              faultTab={faultTab}
              scrollHandoff={scrollHandoff}
              renderSlot={renderSlot}
              t={t}
            />
          </div>
        </div>
        <span className={css.scrollFade} aria-hidden="true" />
      </div>
      <div className={css.footArea}>
        <div className={css.footerActions}>{renderSlot('sidebar.footer.action', { wide })}</div>
        <div className={css.settingsArea}>{renderSlot('sidebar.settings', { wide })}</div>
      </div>
    </div>
  )
}
