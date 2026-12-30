/**
 * Session row adapted from the official WorkspaceBrowser row
 * (`@deepseek-ai/dsh-client-ui-workspace`, Rows.tsx `SessionNodeItem`, MIT,
 * DSH 0.2.2-rc.5). Presentational only: the status cell, marquee title, relative
 * time, pin marker and the shared Session-menu trigger are the official ones;
 * category data, drag payloads and mutations stay in DevKit.
 */
import { useEffect, useId, useMemo, useRef } from 'react'
import type { PointerEvent, RefObject } from 'react'
import clsx from 'clsx'
import {
  IconArchiveOutlineRegular,
  IconCheckCircleOutlineRegular,
  IconPinFillRegular,
  IconPinOutlineRegular,
  IconUnarchiveOutlineRegular,
  StateDot,
  Tooltip,
  relativeTime,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ContextMenuTarget } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { OrganizationBodyProps } from './contracts.ts'
import type { OrganizationLocaleKey } from './locale.ts'
import type { OrganizationDropEdge } from './drag.ts'
import css from './session-row.module.css'

const MIN_TITLE_REVEAL_PX = 8
const TITLE_MARQUEE_PX_PER_MS = 0.03

/** The 14px cell fits three dots; a fourth would smear into one shape, so counting stops there. */
const MAX_CHILD_DOTS = 3
/** Official StateDot geometry: a 24-unit box with the ring on a 9.5 radius. */
const CHILD_ORBIT_RADIUS = 9.5
const CHILD_DOT_RADIUS = 3

/** One dot's place on the orbit, in the same 24-unit box the loading arc uses. */
interface ChildDotSeat {
  readonly cx: number
  readonly cy: number
}
const EMPTY_CHILD_DOTS: readonly ChildDotSeat[] = []

/**
 * One seat per running child on the shared orbit, evenly spaced and starting at 12
 * o'clock so a single child keeps the position the one-dot version used. Rounding
 * keeps the rendered attributes short; the geometry is exact enough at 14px.
 */
function childDotSeats(running: number): readonly ChildDotSeat[] {
  const seats = Math.min(Math.max(running, 0), MAX_CHILD_DOTS)
  const round = (value: number): number => Math.round(value * 1000) / 1000
  return Array.from({ length: seats }, (_, index) => {
    const angle = (index * 2 * Math.PI) / seats
    return {
      cx: round(12 + CHILD_ORBIT_RADIUS * Math.sin(angle)),
      cy: round(12 - CHILD_ORBIT_RADIUS * Math.cos(angle)),
    }
  })
}

/** Keep child orbits in step on the document clock, independently of the main spinner's speed. */
function syncChildOrbit(element: SVGSVGElement | null): void {
  const animated = element as (SVGSVGElement & { getAnimations?: SVGSVGElement['getAnimations'] }) | null
  for (const animation of animated?.getAnimations?.() ?? []) animation.startTime = 0
}

function placeTitle(title: HTMLSpanElement, left: number, range: number): void {
  if (typeof title.scrollTo === 'function') title.scrollTo({ left, behavior: 'instant' })
  else title.scrollLeft = left
  if (left > 0) title.dataset.scrolled = ''
  else delete title.dataset.scrolled
  if (left < range) title.dataset.clipped = ''
  else delete title.dataset.clipped
}
function restTitle(title: HTMLSpanElement): void {
  if (typeof title.scrollTo === 'function') title.scrollTo({ left: 0, behavior: 'instant' })
  else title.scrollLeft = 0
  delete title.dataset.scrolled
  delete title.dataset.clipped
}
/** Same marquee behaviour as the native row: crawl while hovered, return in one step. */
function useTitleMarquee(title: RefObject<HTMLSpanElement | null>) {
  const frame = useRef(0)
  const revealing = useRef(false)
  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current)
    },
    [],
  )
  return useMemo(
    () => ({
      enter: (event?: PointerEvent): void => {
        if (event?.pointerType === 'touch') return
        if (title.current === null || revealing.current) return
        const element = title.current
        const range = element.scrollWidth - element.clientWidth
        if (range <= MIN_TITLE_REVEAL_PX) return
        const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
        if (reduced) {
          placeTitle(element, range, range)
          return
        }
        revealing.current = true
        let left = element.scrollLeft
        let last = performance.now()
        const step = (now: number): void => {
          left = Math.min(range, left + (now - last) * TITLE_MARQUEE_PX_PER_MS)
          last = now
          placeTitle(element, left, range)
          if (left < range && revealing.current) frame.current = requestAnimationFrame(step)
        }
        frame.current = requestAnimationFrame(step)
      },
      leave: (): void => {
        revealing.current = false
        cancelAnimationFrame(frame.current)
        if (title.current !== null) restTitle(title.current)
      },
    }),
    [title],
  )
}

export interface SessionRowProps {
  readonly summary: SessionSummary
  readonly status: 'pending' | 'running' | 'unread' | 'idle'
  /** Which prompt is waiting; absent keeps the generic wording. */
  readonly pendingKind?: 'approval' | 'plan-review' | 'question' | undefined
  /**
   * Host-owned marker: running, waiting for a human, finished and unviewed
   * (solid green), finished, viewed and unacknowledged (hollow green ring), or nothing.
   */
  readonly marker: 'running' | 'waiting' | 'unviewed' | 'unacknowledged' | 'idle'
  /** The finished turn failed: the official row tints the unviewed dot as an error. */
  readonly failed?: boolean | undefined
  /**
   * Running direct children; drawn as one orbiting dot each, up to {@link MAX_CHILD_DOTS},
   * never as another loading or a visible number.
   */
  readonly runningSubagents?: number
  readonly pinned: boolean
  readonly archived: boolean
  /**
   * The Session the main view is showing, i.e. the official row's `selected` state. It is
   * the same fact the Workspace folder's business color reads.
   */
  readonly selected?: boolean
  /** Pointer half during a drag: the insert marker sits above or below this row. */
  readonly dropEdge?: OrganizationDropEdge | undefined
  readonly disabled: boolean
  /** Orphan rows keep native actions but have no owned Workspace order to mutate. */
  readonly orderable?: boolean
  readonly now: number
  /**
   * The Host has not delivered this row's title yet and this list has never shown one, so the
   * name cell draws a placeholder instead of claiming the Session is untitled. Only the first
   * load sets it: a name delivered once is kept by the list for the rest of the page, so a later
   * regression never reaches this state.
   */
  readonly titlePending?: boolean | undefined
  /**
   * The name to draw, already resolved by the list: the durable title, the name this page already
   * delivered for the Session, or the untitled / blank fallback. Resolving it in the caller keeps
   * the row, the title filter and the drag/reorder announcements reading one rule instead of two.
   */
  readonly name: string
  /** The attention view shows only category membership on its second line. */
  readonly category?: string | undefined
  readonly t: (key: OrganizationLocaleKey, params?: Record<string, unknown>) => string
  readonly getTriggerProps: (
    target: ContextMenuTarget | undefined,
    handlers: { onContextMenu?: () => void; onKeyDown?: (event: React.KeyboardEvent) => void },
    opener?: string,
  ) => Record<string, unknown>
  /**
   * Same permission hook the official row reads (GlobalStandardProps
   * `useSessionAccess`). Missing in fixture-driven renders falls back to allowed.
   */
  readonly useSessionAccess?: NonNullable<OrganizationBodyProps['useSessionAccess']> | undefined
  /** Official menu-opener hook: keeps the action strip while this row's menu is open. */
  readonly useContextMenuOpener?: ((selector: (opener: string | null) => boolean) => boolean) | undefined
  /** Records the owned menu target so the view can dismiss its own portal on deactivate. */
  readonly rememberMenu: (target: ContextMenuTarget) => void
  readonly renderMenuTrigger: (owner: {
    target: ContextMenuTarget
    label: string
    className: string
    /** Shared with the row's own gesture trigger so both mark the same open menu. */
    opener: string
    /** `row` is the Host's list-row geometry; omitting it renders an unstyled native button. */
    size: 'row'
  }) => React.ReactNode
  /** An archived row cannot be opened; the view says so instead of opening nothing. */
  readonly onArchivedBlocked?: (() => void) | undefined
  /**
   * The two hover actions the native row gets from the row-action slot. DevKit renders them
   * itself because a sibling view cannot render that slot; the calls behind them are the same
   * public Workspace service the native buttons use.
   */
  readonly onToggleArchive?: (() => void) | undefined
  readonly onTogglePin?: (() => void) | undefined
  readonly onOpen: () => void
  /**
   * Title double-click, exactly like the official row: the request carries the current
   * title so the dialog can seed its draft. Absent when the Host cannot rename, which
   * leaves the title inert rather than opening a dialog that cannot write.
   */
  readonly onRenameRequest?: ((sessionId: string, currentTitle: string) => void) | undefined
  readonly onKeyMove: (direction: 'up' | 'down' | 'previous' | 'next') => void
  /** Acknowledges either finished state (`unviewed` or `unacknowledged`) as `idle`. */
  readonly onAcknowledge: () => void
  readonly onDragStart: (event: React.DragEvent) => void
  readonly onDragEnd: () => void
  readonly onDragOver: (event: React.DragEvent) => void
  readonly onDragLeave: () => void
  readonly onDrop: (event: React.DragEvent) => void
}
function timeLabel(updatedAt: number, now: number, t: SessionRowProps['t']): string {
  const { unit, n } = relativeTime(updatedAt, now)
  return unit === 'now'
    ? t('timeNow')
    : t(`time${unit[0]!.toUpperCase()}${unit.slice(1)}` as OrganizationLocaleKey, { n })
}
const allowAllAccess: NonNullable<SessionRowProps['useSessionAccess']> = () => true
/** Generated RemoteEndpoint unions omit workspace actions in this package's typecheck; the runtime hook takes these exact strings. */
type SessionAccessCheck = (sessionId: SessionRowProps['summary']['id'], action: string) => boolean
const alwaysClosedMenuOpener: NonNullable<SessionRowProps['useContextMenuOpener']> = (select) => select(null)

export function SessionRow({
  summary,
  status,
  pendingKind,
  marker,
  failed = false,
  runningSubagents = 0,
  pinned,
  archived,
  selected = false,
  dropEdge,
  disabled,
  orderable = true,
  now,
  titlePending = false,
  name,
  category,
  t,
  getTriggerProps,
  useSessionAccess,
  useContextMenuOpener,
  renderMenuTrigger,
  rememberMenu,
  onOpen,
  onRenameRequest,
  onArchivedBlocked,
  onToggleArchive,
  onTogglePin,
  onKeyMove,
  onAcknowledge,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
}: SessionRowProps) {
  const titleRef = useRef<HTMLSpanElement>(null)
  const marquee = useTitleMarquee(titleRef)
  const menuOpener = useId()
  const access = (useSessionAccess ?? allowAllAccess) as unknown as SessionAccessCheck
  const menuOpenerHook = useContextMenuOpener ?? alwaysClosedMenuOpener
  const menuOpen = menuOpenerHook((opener) => opener === menuOpener)
  // Same permission gates the official row reads: a restricted Peer never sees a button
  // whose call the Host would refuse.
  const canRename = access(summary.id, 'session/rename')
  const canArchive = access(summary.id, archived ? 'workspace/unarchiveSession' : 'workspace/archiveSession')
  const canPin = access(summary.id, pinned ? 'workspace/unpinSession' : 'workspace/pinSession')
  // The official double-click rule: only a press that started after this window last lost
  // focus may arm a rename, so the click that brought the window forward can never turn
  // into an accidental rename of the row it landed on.
  const renameArmed = useRef(false)
  const disarmRename = useRef(() => {
    renameArmed.current = false
  }).current
  const target = useMemo<ContextMenuTarget>(
    () => ({ kind: 'session', value: { sessionId: summary.id, displayTitle: summary.title ?? '' } }),
    [summary.id, summary.title],
  )
  // Click and keyboard activation share the archived refusal: history cannot be opened
  // until it is unarchived, and the list says so instead of doing nothing.
  const activate = () => {
    if (archived && onArchivedBlocked !== undefined) onArchivedBlocked()
    else onOpen()
  }
  // The Host owns the marker: opening changes unviewed to unacknowledged;
  // only an explicit acknowledgement clears the finished state to idle.
  // Reuse the native loader/dot/step geometry. Both finished states are green:
  // solid for unviewed, hollow for viewed but unacknowledged; waiting stays amber.
  const childRunning = !archived && runningSubagents > 0
  const childDots = childRunning ? childDotSeats(runningSubagents) : EMPTY_CHILD_DOTS
  const childOnly = childRunning && marker === 'running' && status !== 'running'
  const dot = archived
    ? 'idle'
    : marker === 'running'
      ? childOnly
        ? 'idle'
        : 'ongoing'
      : marker === 'waiting' || marker === 'unacknowledged'
        ? 'warning'
        : marker === 'unviewed'
          ? failed
            ? 'error'
            : 'done'
          : 'idle'
  const pendingKey =
    pendingKind === 'approval'
      ? 'pendingApproval'
      : pendingKind === 'plan-review'
        ? 'pendingPlanReview'
        : pendingKind === 'question'
          ? 'pendingQuestion'
          : 'pending'
  const stateLabel = childOnly
    ? t('idle')
    : marker === 'running'
      ? t('runningState')
      : marker === 'waiting'
        ? t(pendingKey)
        : marker === 'unviewed'
          ? t(failed ? 'failedState' : 'unviewedState')
          : marker === 'unacknowledged'
            ? t('unacknowledgedState')
            : t(status)
  return (
    <div
      className={clsx(
        css.sessionRow,
        category !== undefined && css.withCategory,
        archived && css.archived,
        selected && css.selected,
        menuOpen && css.menuOpen,
        dropEdge === 'before' && css.dropBefore,
        dropEdge === 'after' && css.dropAfter,
      )}
      role="treeitem"
      aria-selected={selected}
      aria-label={`${titlePending ? t('titleLoading') : name}, ${stateLabel}${childRunning ? `, ${t('subagentsRunning', { count: runningSubagents })}` : ''}`}
      aria-description={orderable ? t('dragHint') : category}
      data-session-id={summary.id}
      tabIndex={0}
      draggable={orderable && !disabled && !archived}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onPointerEnter={marquee.enter}
      onPointerLeave={marquee.leave}
      // An archived row is real history that cannot be opened: the official list says so
      // instead of opening nothing, and this one keeps that answer.
      onClick={activate}
      {...getTriggerProps(
        summary.blank ? undefined : target,
        {
          // The trigger runs these before it opens the menu: record the exact target
          // so the owning view can close only its own portal.
          onContextMenu: () => rememberMenu(target),
          onKeyDown: (event) => {
            if (event.target !== event.currentTarget) return
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) rememberMenu(target)
            if (event.key === 'Enter' || event.key === ' ') {
              if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
              event.preventDefault()
              activate()
              return
            }
            if (!event.altKey) return
            const direction =
              event.key === 'ArrowUp'
                ? 'up'
                : event.key === 'ArrowDown'
                  ? 'down'
                  : event.key === 'ArrowLeft'
                    ? 'previous'
                    : event.key === 'ArrowRight'
                      ? 'next'
                      : undefined
            if (!direction) return
            event.preventDefault()
            onKeyMove(direction)
          },
        },
        menuOpener,
      )}
    >
      <span className={css.slot}>
        {!archived && (dot !== 'idle' || childRunning) && (
          <span className={css.stateGraphic} aria-hidden="true">
            {dot !== 'idle' && (
              <StateDot
                state={dot}
                appearance={marker === 'unacknowledged' ? 'step' : 'dot'}
                className={marker === 'unacknowledged' ? css.confirmationRing : undefined}
              />
            )}
            {/* Same 24-unit circle as the official 14px loading: one dot per running child,
              never a second arc. With a main loading its track is reused; child-only gets a
              quiet static track. */}
            {childRunning && (
              <>
                {dot !== 'ongoing' && (
                  <svg className={css.orbitTrack} width={14} height={14} viewBox="0 0 24 24" data-child-track="">
                    <circle cx={12} cy={12} r={CHILD_ORBIT_RADIUS} />
                  </svg>
                )}
                <svg
                  ref={syncChildOrbit}
                  onAnimationStart={(event) => syncChildOrbit(event.currentTarget)}
                  className={css.childOrbit}
                  width={14}
                  height={14}
                  viewBox="0 0 24 24"
                  data-child-orbit=""
                  data-child-dots={childDots.length}
                >
                  {childDots.map((seat, index) => (
                    <circle key={index} cx={seat.cx} cy={seat.cy} r={CHILD_DOT_RADIUS} />
                  ))}
                </svg>
              </>
            )}
          </span>
        )}
      </span>
      <span
        ref={titleRef}
        className={css.title}
        data-title-pending={titlePending ? '' : undefined}
        onMouseDown={(event) => {
          if (event.detail !== 1) return
          renameArmed.current = true
          // One shared function and options: repeated presses add one listener.
          window.addEventListener('blur', disarmRename, { once: true })
        }}
        onDoubleClick={
          summary.blank || archived || onRenameRequest === undefined || !canRename
            ? undefined
            : (event) => {
                event.stopPropagation()
                if (!renameArmed.current) return
                renameArmed.current = false
                // The raw title, not the display fallback: an untitled Session opens an
                // empty draft instead of one pre-filled with "Untitled".
                onRenameRequest(summary.id, summary.title?.trim() ?? '')
              }
        }
      >
        {titlePending ? <span className={css.titleSkeleton} aria-hidden="true" /> : name}
      </span>
      {category !== undefined && (
        <span className={css.category} data-session-category="" title={category}>
          {category}
        </span>
      )}
      {!summary.blank && (
        <span className={css.rowResting}>
          {status === 'pending' ? (
            <span className={css.time}>{t(pendingKey)}</span>
          ) : (
            <span className={clsx(css.time, css.timestamp)}>{timeLabel(summary.updatedAt, now, t)}</span>
          )}
          {pinned && !archived && (
            <span className={css.pinIndicator} aria-hidden="true">
              <IconPinFillRegular size={14} />
            </span>
          )}
        </span>
      )}
      {!summary.blank && (
        <span className={css.rowActions} onClick={(event) => event.stopPropagation()}>
          {(marker === 'unviewed' || marker === 'unacknowledged') && (
            <Tooltip label={t('markDoneHint')} portal>
              <button
                type="button"
                className={clsx(css.iconButton, css.markDone)}
                aria-label={t('markDone', { name })}
                disabled={disabled}
                onClick={onAcknowledge}
              >
                <IconCheckCircleOutlineRegular size={14} />
              </button>
            </Tooltip>
          )}
          <span className={css.menuTrigger} onClickCapture={() => rememberMenu(target)}>
            {renderMenuTrigger({
              target,
              label: t('actions', { name }),
              className: css.iconButton,
              size: 'row',
              opener: menuOpener,
            })}
          </span>
          {/* Native order: the menu trigger leads the strip, then archive, then pin. */}
          {onToggleArchive !== undefined && canArchive && (
            <Tooltip
              label={t(archived ? 'unarchiveSession' : 'archiveSession')}
              side="bottom"
              align="end"
              delayMs={500}
              portal
            >
              <button
                type="button"
                className={clsx(css.iconButton, css.archiveAction)}
                aria-label={t(archived ? 'unarchiveSession' : 'archiveSession', { name })}
                disabled={disabled}
                onClick={onToggleArchive}
              >
                {archived ? <IconUnarchiveOutlineRegular size={14} /> : <IconArchiveOutlineRegular size={14} />}
              </button>
            </Tooltip>
          )}
          {onTogglePin !== undefined && !archived && canPin && (
            <Tooltip label={t(pinned ? 'unpinSession' : 'pinSession')} side="bottom" align="end" delayMs={500} portal>
              <button
                type="button"
                className={clsx(css.iconButton, css.pinAction, pinned && css.pinnedAction)}
                aria-label={t(pinned ? 'unpinSession' : 'pinSession', { name })}
                disabled={disabled}
                onClick={onTogglePin}
              >
                {pinned ? <IconPinFillRegular size={14} /> : <IconPinOutlineRegular size={14} />}
              </button>
            </Tooltip>
          )}
        </span>
      )}
    </div>
  )
}
