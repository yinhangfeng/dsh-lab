import * as React from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionTaskState } from '../../session-organization/task-state-types.ts'
import type { OrganizationClientController, OrganizationClientState } from '../../session-organization/types.ts'
import type { OrganizationBodyProps } from './contracts.ts'
import type { WorkspaceHeaderCounts } from './WorkspaceHeader.tsx'
import type { OrganizationLocaleKey } from './locale.ts'
import type { OrganizationSort } from './sort-preference.ts'
import { isOrdinaryOrganizationSession, organizationAssignments, sessionTitleOf } from './model.ts'
import { rememberedSessionTitle } from './title-memory.ts'
import { attentionOrder, STATE_PRIORITY, taskStateOf, type OrganizationRow } from './row-state.ts'
import { mainViewHolds, useSessionEngagement, watchedSessionOf } from './engagement.ts'
import { useRevealRow } from './reveal.ts'
import { SessionRow } from './SessionRow.tsx'
import css from './organization.module.css'

/** A single stable snapshot for a variable roster; no native Session is retained. */
export function organizationScopes(controller: OrganizationClientController, ids: readonly string[]) {
  let previous: ReadonlyMap<string, OrganizationClientState> = new Map()
  return {
    getSnapshot: () => {
      const next = ids.map((id) => [id, controller.getSnapshot(id)] as const)
      if (previous.size !== next.length || next.some(([id, state]) => previous.get(id) !== state))
        previous = new Map(next)
      return previous
    },
    subscribe: (notify: () => void) => {
      const releases = ids.map((id) => controller.subscribe(id, notify))
      return () => releases.forEach((release) => release())
    },
  }
}

export interface FlatSessionScope {
  readonly id: string
  readonly sessionIds: readonly string[]
}
interface FlatSessionsProps extends OrganizationBodyProps {
  readonly enabled: boolean
  /** Label this complete list as the attention-first sorting view, not a status filter. */
  readonly attentionFirst?: boolean
  readonly emptyState?: 'loading' | 'failed' | 'emptySessions'
  readonly rows: ReadonlyMap<string, OrganizationRow>
  readonly scopes: readonly FlatSessionScope[]
  readonly taskStates: ReadonlyMap<string, SessionTaskState>
  readonly sort?: OrganizationSort
  readonly countsReady?: boolean
  readonly onCountsChange?: (counts: WorkspaceHeaderCounts) => void
  readonly archivedFilter: 'default' | 'show' | 'only'
  readonly query: string
  readonly contentMatches: ReadonlySet<string>
  readonly onArchived: (sessionId: string, title: string) => void
  readonly renderRenameDialog: (target: { sessionId: string; title: string }, close: () => void) => React.ReactNode
}
const noop = () => {}
export const FLAT_SESSION_PREVIEW_ROWS = 20
export const FLAT_SESSION_EXPAND_ROWS = 10

/** One root list across every native membership scope, with category as quiet metadata only. */
export function FlatSessions(props: FlatSessionsProps) {
  const {
    controller,
    enabled,
    rows,
    scopes,
    taskStates,
    sort = 'state',
    archivedFilter,
    query,
    contentMatches,
    t,
  } = props
  const idsKey = JSON.stringify(scopes.map((scope) => scope.id))
  const source = React.useMemo(
    () => organizationScopes(controller, JSON.parse(idsKey) as string[]),
    [controller, idsKey],
  )
  const states = React.useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot)
  React.useEffect(() => {
    if (!enabled) return
    const leases = (JSON.parse(idsKey) as string[]).map((id) => controller.retain(id))
    return () => leases.forEach((lease) => lease.dispose())
  }, [controller, enabled, idsKey])
  const [visibleCount, setVisibleCount] = React.useState(FLAT_SESSION_PREVIEW_ROWS)
  const listElement = React.useRef<HTMLUListElement>(null)
  React.useEffect(() => {
    setVisibleCount(FLAT_SESSION_PREVIEW_ROWS)
  }, [query, sort, archivedFilter])
  const [notice, setNotice] = React.useState('')
  const [rename, setRename] = React.useState<{ sessionId: string; title: string }>()
  const [archive, setArchive] = React.useState<{ sessionId: string; title: string }>()
  const [titlesSettled, setTitlesSettled] = React.useState(false)
  const epoch = React.useRef(0)
  React.useEffect(() => {
    epoch.current++
    if (!enabled) {
      setRename(undefined)
      setArchive(undefined)
      setNotice('')
    }
    return () => {
      epoch.current++
    }
  }, [enabled])
  React.useEffect(() => {
    const timer = setTimeout(() => setTitlesSettled(true), 1200)
    return () => clearTimeout(timer)
  }, [])
  const projection = React.useMemo(() => {
    const counts = { attention: 0, running: 0, total: 0 }
    const members: (OrganizationRow & { category?: string | undefined; manualRank: number })[] = []
    const claimed = new Set<string>()
    let scopeOffset = 0
    for (const scope of scopes) {
      const state = states.get(scope.id)
      const snapshot = state?.snapshot
      const assignments = organizationAssignments(snapshot)
      const categories = new Map(snapshot?.taskSets.map((category) => [category.id, category.name]))
      const manualOrder = snapshot?.sessionOrder ?? []
      const rank = new Map(manualOrder.map((id, index) => [id, index]))
      for (const [memberIndex, id] of scope.sessionIds.entries()) {
        if (claimed.has(id)) continue
        claimed.add(id)
        const row = rows.get(id)
        if (!row || !isOrdinaryOrganizationSession(row.summary)) continue
        const assignment = assignments.get(id)
        const category = categories.get(assignment?.taskSetId ?? '')
        if (row.summary.blank && !(assignment?.source === 'manual' && category !== undefined)) continue
        if (archivedFilter === 'default' ? row.archived : archivedFilter === 'only' ? !row.archived : false) continue
        // Count the whole eligible scope before either search or the 20-row preview.
        counts.total++
        const primary = taskStateOf(row, taskStates)
        if (primary === 'running') counts.running++
        else if (primary !== 'idle') counts.attention++
        const title =
          sessionTitleOf(row.summary) || rememberedSessionTitle(id) || t(row.summary.blank ? 'newSession' : 'untitled')
        if (
          query.trim() &&
          !contentMatches.has(id) &&
          !title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
        )
          continue
        members.push({
          ...row,
          assignment,
          category,
          manualRank: scopeOffset + (rank.get(id) ?? manualOrder.length + memberIndex),
        })
      }
      scopeOffset += manualOrder.length + scope.sessionIds.length
    }
    return {
      counts,
      listed: members.sort((a, b) => {
        if (sort === 'state') return attentionOrder(a, b, taskStates)
        // Manual and recent are explicit orders *inside* the state tiers: a pinned idle
        // Session must not jump above work that is waiting, whichever order is chosen.
        const tier = STATE_PRIORITY[taskStateOf(a, taskStates)] - STATE_PRIORITY[taskStateOf(b, taskStates)]
        if (tier) return tier
        const pinned = Number(b.pinned) - Number(a.pinned)
        if (pinned) return pinned
        if (sort === 'recent') return b.summary.updatedAt - a.summary.updatedAt || a.manualRank - b.manualRank
        return a.manualRank - b.manualRank
      }),
    }
  }, [scopes, states, rows, sort, archivedFilter, query, contentMatches, taskStates, t])
  const { listed, counts } = projection
  React.useEffect(() => {
    if (enabled && props.countsReady !== false) props.onCountsChange?.(counts)
  }, [enabled, props.countsReady, counts, props.onCountsChange])

  // Mirror only live facts, with the same convergence/cooldown as the category list.
  const reported = React.useRef(new Map<string, { waiting: boolean; at: number }>())
  React.useEffect(() => {
    if (!enabled) return
    const now = Date.now()
    for (const row of rows.values()) {
      if (!isOrdinaryOrganizationSession(row.summary)) continue
      const id = row.summary.id,
        host = taskStates.get(id),
        waiting = row.status === 'pending'
      if (waiting ? host === 'waiting' : host !== 'waiting') {
        reported.current.delete(id)
        continue
      }
      const last = reported.current.get(id)
      if (last?.waiting === waiting && now - last.at < 15000) continue
      reported.current.set(id, { waiting, at: now })
      props.onReportWaiting(id, waiting)
    }
    for (const id of reported.current.keys()) if (!rows.has(id)) reported.current.delete(id)
  }, [rows, taskStates, enabled, props.onReportWaiting])
  const watched = watchedSessionOf([...rows.values()].filter((row) => isOrdinaryOrganizationSession(row.summary)))
  // A search is the reader's own narrower list, so it gets no floor and no reveal: `useRevealRow`
  // treats it as already placed.
  const previewBypass = query.trim() !== ''
  /**
   * The Session the main view holds keeps its place here too. This list sorts by state, so a
   * Session the reader reached from outside it — a reload, a fork, a menu — usually sits past
   * the preview; the floor makes the list show it instead of hiding the very row the main view
   * is on. Nothing is reordered: the row keeps the place its own tier gave it.
   */
  const focusIndex = watched === undefined || previewBypass ? -1 : listed.findIndex((row) => row.summary.id === watched)
  const shown = Math.max(visibleCount, focusIndex + 1)
  useRevealRow({
    enabled,
    current: watched,
    bypassed: previewBypass,
    // The floor above is what put the row in the list, so `focusIndex` doubles as "it is rendered".
    armed: focusIndex !== -1,
    // A flat list reorders by state and drags nothing; the reader is never mid-gesture here.
    dragging: false,
    container: listElement,
  })
  // Leaving settles the reminder; acting in the Session while it is in front is what claims
  // the engagement the Host reads when a turn ends.
  const { engage } = useSessionEngagement({
    enabled,
    watched,
    states: taskStates,
    onViewSession: props.onViewSession,
    onEngageSession: props.onEngageSession,
  })

  /**
   * An empty list says why it is empty, and a roster that never arrived outranks a search: a
   * query typed into the first frames cannot have matched anything the list has not received,
   * so "no sessions match this search" would send the reader to clear a query that is fine.
   */
  const emptyCopy: OrganizationLocaleKey =
    props.emptyState === 'loading'
      ? 'loadingSessions'
      : query.trim()
        ? 'noMatch'
        : (props.emptyState ?? 'emptySessions')
  const respond = (action: Promise<unknown> | undefined, failed: 'archiveFailed' | 'pinFailed') => {
    const generation = epoch.current
    void action?.catch(() => {
      if (generation === epoch.current) setNotice(t(failed))
    })
  }
  const archiveRow = (row: OrganizationRow) => {
    if (row.archived) {
      respond(props.onUnarchiveSession?.(row.summary.id), 'archiveFailed')
      return
    }
    const generation = epoch.current
    void props.onArchiveSession?.(row.summary.id).then(
      (result) => {
        if (generation !== epoch.current) return
        const title = sessionTitleOf(row.summary) || t('untitled')
        if (result === 'archived') props.onArchived(row.summary.id, title)
        else if (result === 'busy') setArchive({ sessionId: row.summary.id, title })
        else setNotice(t('archiveFailed'))
      },
      () => {
        if (generation === epoch.current) setNotice(t('archiveFailed'))
      },
    )
  }
  return (
    <>
      <ul
        ref={listElement}
        className={css.flatList}
        role="tree"
        aria-label={t(props.attentionFirst ? 'attentionSection' : 'sessionsSection')}
        data-flat-sessions=""
      >
        {listed.slice(0, shown).map((row) => {
          const id = row.summary.id
          const title = sessionTitleOf(row.summary) || rememberedSessionTitle(id)
          const marker = taskStateOf(row, taskStates)
          const name = title || t(row.summary.blank ? 'newSession' : 'untitled')
          return (
            <li key={id} className={css.rowItem} data-row-key={`session:${id}`}>
              <SessionRow
                summary={row.summary}
                status={row.status}
                pendingKind={row.pendingKind}
                marker={marker}
                failed={row.failed}
                runningSubagents={row.runningSubagents}
                pinned={row.pinned}
                archived={row.archived}
                selected={mainViewHolds(row.summary)}
                disabled={!enabled}
                orderable={false}
                category={row.category}
                now={Date.now()}
                titlePending={!row.summary.blank && !title && !titlesSettled}
                name={name}
                t={t}
                useSessionAccess={props.useSessionAccess}
                useContextMenuOpener={props.useContextMenuOpener}
                getTriggerProps={(target, handlers, opener) =>
                  props.useContextMenu().getTriggerProps(target, handlers, opener)
                }
                renderMenuTrigger={(owner) => props.renderFactorySlot('contextMenu.button', { ...owner, size: 'row' })}
                rememberMenu={props.rememberMenu}
                onOpen={() => {
                  if (!enabled) return
                  if (row.archived) {
                    setNotice(t('archivedNotOpenable'))
                    return
                  }
                  engage(id)
                  props.onOpenSession(id)
                }}
                onArchivedBlocked={() => setNotice(t('archivedNotOpenable'))}
                onRenameRequest={
                  props.onRenameSession ? (sessionId, title) => setRename({ sessionId, title }) : undefined
                }
                onToggleArchive={props.onArchiveSession ? () => archiveRow(row) : undefined}
                onTogglePin={
                  props.onPinSession
                    ? () => respond((row.pinned ? props.onUnpinSession : props.onPinSession)?.(id), 'pinFailed')
                    : undefined
                }
                onAcknowledge={() => {
                  if (enabled) void props.states.acknowledge(id)
                }}
                onKeyMove={noop}
                onDragStart={noop}
                onDragEnd={noop}
                onDragOver={noop}
                onDragLeave={noop}
                onDrop={noop}
              />
            </li>
          )
        })}
        {listed.length > shown && (
          <li className={css.overflowItem}>
            <button
              type="button"
              className={css.overflow}
              disabled={!enabled}
              data-flat-expand=""
              onClick={() => setVisibleCount(Math.min(listed.length, shown + FLAT_SESSION_EXPAND_ROWS))}
            >
              {t('showMore', { n: listed.length - shown })}
            </button>
          </li>
        )}
      </ul>
      {listed.length === 0 && (
        <p className={css.notice} role={props.emptyState === 'loading' ? 'status' : undefined}>
          {t(emptyCopy)}
        </p>
      )}
      {notice && (
        <p className={css.notice} role="status">
          {notice}
        </p>
      )}
      {rename && enabled && props.renderRenameDialog(rename, () => setRename(undefined))}
      {archive && enabled && props.onStopAndArchiveSession && (
        <Modal
          open
          onClose={() => setArchive(undefined)}
          closeLabel={t('close')}
          title={t('archiveRunningTitle')}
          description={t('archiveRunningHint')}
          className={css.dialog}
          contentClassName={css.dialogContent}
          footer={
            <>
              <Button variant="outline" onClick={() => setArchive(undefined)}>
                {t('cancel')}
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  const target = archive,
                    generation = epoch.current
                  setArchive(undefined)
                  void props.onStopAndArchiveSession?.(target.sessionId).then(
                    (ok) => {
                      if (generation !== epoch.current) return
                      if (ok) props.onArchived(target.sessionId, target.title)
                      else setNotice(t('archiveFailed'))
                    },
                    () => {
                      if (generation === epoch.current) setNotice(t('archiveFailed'))
                    },
                  )
                }}
              >
                {t('archiveStopAndArchive')}
              </Button>
            </>
          }
        />
      )}
    </>
  )
}
