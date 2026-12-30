/**
 * Category chrome adapted from the official WorkspaceBrowser ProjectRow
 * (Rows.tsx / Rows.module.css, MIT, DSH 0.2.2-rc.5). Geometry and New Chat stay
 * native; categories use a permanent rotating triangle instead of a folder.
 * The sticky wrapper deliberately sits outside AnimatedRows' exit overlay.
 */
import { useEffect, useState } from 'react'
import type { DragEvent, DragEventHandler } from 'react'
import {
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconInfoOutlineRegular,
  IconNewChatOutlineRegular,
  IconTrashOutlineRegular,
  IconTriangleRightFillRegular,
  Menu,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { OrganizationBodyProps } from './contracts.ts'
import type { OrganizationDropEdge } from './drag.ts'
import type { WorkspaceHeaderCounts } from './WorkspaceHeader.tsx'
import css from './organization.module.css'

export interface GroupHeaderProps {
  readonly name: string
  readonly description?: string | undefined
  readonly expanded: boolean
  readonly contentId: string
  readonly groupKey: string
  readonly counts: WorkspaceHeaderCounts
  /** Total-only rendering for read-only remote peers, which have no attention/running read. */
  readonly countsMode?: 'triple' | 'total' | undefined
  /** Localized description override, e.g. the remote view's session count. */
  readonly countsDescription?: string | undefined
  readonly enabled: boolean
  readonly disabled: boolean
  readonly canMoveEarlier: boolean
  readonly canMoveLater: boolean
  /** Where a Session dropped on this header would land; the category's own marker is on its section. */
  readonly dropEdge?: OrganizationDropEdge | undefined
  readonly draggable: boolean
  readonly onDragStart?: ((event: DragEvent<HTMLElement>) => void) | undefined
  readonly onDragEnd?: (() => void) | undefined
  readonly t: OrganizationBodyProps['t']
  readonly onToggle: () => void
  /** Absent in the reserved ungrouped bucket: a new Session always belongs to a Workspace. */
  readonly onCreate?: (() => void) | undefined
  readonly onEdit?: (() => void) | undefined
  /** Show this category's description; the header keeps no permanent info control. */
  readonly onShowInfo?: (() => void) | undefined
  readonly onDelete?: (() => void) | undefined
  readonly onReorder: (direction: -1 | 1) => void
  readonly onDragOver: DragEventHandler<HTMLElement>
  readonly onDrop: DragEventHandler<HTMLElement>
}

export function GroupHeader({
  name,
  description,
  expanded,
  contentId,
  groupKey,
  counts,
  countsMode = 'triple',
  countsDescription,
  enabled,
  disabled,
  canMoveEarlier,
  canMoveLater,
  dropEdge,
  draggable,
  onDragStart,
  onDragEnd,
  t,
  onToggle,
  onCreate,
  onEdit,
  onShowInfo,
  onDelete,
  onReorder,
  onDragOver,
  onDrop,
}: GroupHeaderProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  useEffect(() => {
    if (!enabled) setMenuOpen(false)
  }, [enabled])
  const summary = countsDescription ?? t('groupCounts', { ...counts })
  return (
    <header
      className={css.groupHeader}
      data-drop-edge={dropEdge}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <div className={css.groupRow} data-menu-open={menuOpen ? '' : undefined} data-group-key={groupKey}>
        <button
          type="button"
          className={css.disclosure}
          aria-expanded={expanded}
          aria-controls={expanded ? contentId : undefined}
          aria-label={t(expanded ? 'collapse' : 'expand', { name })}
          aria-description={summary}
          onClick={onToggle}
        >
          <span className={css.groupIconSlot} aria-hidden="true">
            <span className={css.groupArrow} data-expanded={expanded ? '' : undefined}>
              <IconTriangleRightFillRegular />
            </span>
          </span>
          <span className={css.titleText} title={name}>
            {name}
          </span>
        </button>
        <Tooltip label={summary} side="bottom" delayMs={500} portal>
          <span className={css.groupCounts} aria-label={summary}>
            {countsMode === 'total' ? (
              counts.total
            ) : (
              <>
                {/* Same colours as the Workspace row and the Session markers: green for what needs
                    the reader, blue for what is running, grey for zero. */}
                <span data-count="attention" data-active={counts.attention > 0 ? '' : undefined}>
                  {counts.attention}
                </span>
                /
                <span data-count="running" data-active={counts.running > 0 ? '' : undefined}>
                  {counts.running}
                </span>
                /{counts.total}
              </>
            )}
          </span>
        </Tooltip>
        <span className={css.groupActions}>
          {onEdit && (
            <Menu
              open={menuOpen}
              onClose={() => setMenuOpen(false)}
              align="end"
              dense
              portal
              items={[
                // The description is reference material, not a row control: it lives here
                // instead of taking a permanent icon slot in the category header.
                ...(description
                  ? [
                      {
                        id: 'info',
                        label: t('info'),
                        icon: <IconInfoOutlineRegular size={14} />,
                      },
                      { type: 'separator' as const, id: 'info-separator' },
                    ]
                  : []),
                { id: 'edit', label: t('edit'), icon: <IconEditOutlineRegular size={14} />, disabled },
                {
                  id: 'earlier',
                  label: t('earlier'),
                  icon: <IconChevronUpOutlineRegular size={14} />,
                  disabled: disabled || !canMoveEarlier,
                },
                {
                  id: 'later',
                  label: t('later'),
                  icon: <IconChevronDownOutlineRegular size={14} />,
                  disabled: disabled || !canMoveLater,
                },
                { type: 'separator' as const, id: 'delete-separator' },
                {
                  id: 'delete',
                  label: t('delete'),
                  icon: <IconTrashOutlineRegular size={14} />,
                  disabled,
                  danger: true,
                },
              ]}
              onSelect={(id) => {
                setMenuOpen(false)
                if (disabled) return
                if (id === 'info') onShowInfo?.()
                else if (id === 'edit') onEdit()
                else if (id === 'delete') onDelete?.()
                else if (id === 'earlier' && canMoveEarlier) onReorder(-1)
                else if (id === 'later' && canMoveLater) onReorder(1)
              }}
              anchor={
                <Tooltip label={t('groupActions', { name })} side="bottom" delayMs={500} portal disabled={menuOpen}>
                  <button
                    type="button"
                    className={css.groupIconButton}
                    aria-label={t('groupActions', { name })}
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    disabled={!enabled}
                    onClick={() => setMenuOpen((value) => !value)}
                  >
                    <IconEllipsisOutlineRegular size={14} />
                  </button>
                </Tooltip>
              }
            />
          )}
          {/* Creating a Session here joins the same hover strip as the menu, exactly like the
              native Workspace row: the category spends its permanent room on its name. The
              reserved bucket has no Workspace to create in, so it draws no such control. */}
          {onCreate && (
            <Tooltip label={t('newSessionHere', { name })} side="bottom" align="end" delayMs={500} portal>
              <button
                type="button"
                className={css.groupIconButton}
                disabled={disabled}
                aria-label={t('newSessionHere', { name })}
                onClick={onCreate}
              >
                <IconNewChatOutlineRegular size={14} />
              </button>
            </Tooltip>
          )}
        </span>
      </div>
    </header>
  )
}
