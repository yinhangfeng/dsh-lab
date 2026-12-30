/**
 * Workspace chrome adapted from the official WorkspaceBrowser ProjectRow
 * (Rows.tsx / Rows.module.css, MIT, DSH 0.2.2-rc.5). The native 32px density,
 * folder and New Chat glyphs stay; folder/arrow share one leading slot, like
 * the native hover disclosure. Sticky chrome is never an AnimatedRows data-row-key target.
 */
import { useEffect, useSyncExternalStore, useState } from 'react'
import type { ReactNode } from 'react'
import {
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconNewChatOutlineRegular,
  IconTrashOutlineRegular,
  IconTriangleRightFillRegular,
  Menu,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MenuActionView, MenuResolution } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { DragEvent, DragEventHandler } from 'react'
import css from './workspace-header.module.css'
import type { OrganizationDropEdge } from './drag.ts'

/** Leading glyphs for the official Workspace actions this menu can receive. */
const OFFICIAL_ICONS: Readonly<Record<string, ReactNode>> = {
  'workspace.rename': <IconEditOutlineRegular size={14} />,
  'workspace.delete': <IconTrashOutlineRegular size={14} />,
}
const NO_OFFICIAL_ACTIONS: readonly MenuActionView[] = Object.freeze([])
const NO_SUBSCRIBE = (): (() => void) => () => {}

/**
 * Header totals for one scope, read as attention / running / total: how much needs the user (a
 * waiting prompt or either completion reminder, including a Session already opened), how much is
 * executing, and how much the scope holds. Blank Sessions never count, and archived ones count
 * only while the archived filter shows them.
 */
export interface WorkspaceHeaderCounts {
  readonly running: number
  readonly attention: number
  readonly total: number
}

/** All strings, including interpolated names and the count description, are owner-localized. */
export interface WorkspaceHeaderLabels {
  readonly expand: string
  readonly collapse: string
  readonly newSession: string
  readonly newCategory: string
  readonly organize: string
  readonly menu: string
  readonly classificationOn: string
  readonly classificationOff: string
  readonly countsDescription: string
  readonly editDefaults: string
}

export interface WorkspaceHeaderProps {
  readonly name: string
  /** Display-only tooltip; never used as a Workspace identifier or operation target. */
  readonly path?: string | undefined
  readonly workspaceKey: string
  readonly contentId: string
  readonly expanded: boolean
  /** Controlled policy value: selecting the menu emits its inverse, awaiting new props. */
  readonly classificationEnabled: boolean
  readonly counts: WorkspaceHeaderCounts
  /**
   * `triple` mirrors the rows' attention/running/total state. Read-only remote views only
   * receive a truthful total, so they render the same total alone.
   */
  readonly countsMode?: 'triple' | 'total' | undefined
  /** Read-only node headers reuse the disclosure chrome without workspace actions. */
  readonly readOnly?: boolean | undefined
  readonly onToggle: () => void
  readonly onClassificationChange: (enabled: boolean) => void
  /** Native creation remains independent of category configuration availability. */
  readonly onCreateSession?: (() => void) | undefined
  /** Opens the Workspace's own entry defaults; absent for the synthetic bucket. */
  readonly onEditDefaults?: (() => void) | undefined
  readonly onCreateCategory?: (() => void) | undefined
  readonly extraActions?: ReactNode
  /** The organize action lives in the menu; the panel still renders through the slot. */
  readonly organize?: { readonly count: number; readonly open: () => void } | undefined
  /**
   * Resolve the shared `workspace` menu contributions — the official rename and delete
   * actions — for this row. Absent for the synthetic ungrouped bucket, which has no
   * registry Workspace and therefore no official actions.
   */
  readonly resolveOfficialMenu?: (() => MenuResolution) | undefined
  /** Deactivation dismisses the owned menu; it does not disable disclosure or native creation. */
  readonly active: boolean
  /** Owner combines ready/pending/read-only policy; this component performs no business checks. */
  readonly canConfigure: boolean
  /** False for a synthetic orphan bucket: no folder, category creation or policy menu. */
  readonly configurable?: boolean | undefined
  /**
   * Whether this row owns a classification preference. The reserved ungrouped bucket keeps
   * a Host record under its own scope, so it can switch classification on and off without
   * gaining Workspace chrome; a real Workspace defaults to the same `configurable` answer.
   */
  readonly classificationConfigurable?: boolean | undefined
  /**
   * The Session currently held by the main view belongs to this Workspace, which is what
   * turns its folder into the official active (business) color.
   */
  readonly current?: boolean | undefined
  readonly labels: WorkspaceHeaderLabels
  /** Where a dragged Workspace would land relative to this header. */
  readonly dropEdge?: OrganizationDropEdge | undefined
  /** Only a real registry Workspace can be dragged; the synthetic bucket cannot. */
  readonly draggable?: boolean | undefined
  readonly onDragStart?: ((event: DragEvent<HTMLElement>) => void) | undefined
  readonly onDragEnd?: (() => void) | undefined
  readonly onDragOver?: DragEventHandler<HTMLElement> | undefined
  readonly onDrop?: DragEventHandler<HTMLElement> | undefined
}

export function WorkspaceHeader({
  name,
  path,
  workspaceKey,
  contentId,
  expanded,
  classificationEnabled,
  counts,
  countsMode = 'triple',
  readOnly = false,
  onToggle,
  onClassificationChange,
  onCreateSession,
  onEditDefaults,
  onCreateCategory,
  extraActions,
  organize,
  active,
  canConfigure,
  configurable = true,
  classificationConfigurable = configurable,
  current = false,
  labels,
  dropEdge,
  draggable = false,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
  resolveOfficialMenu,
}: WorkspaceHeaderProps) {
  const [menuWorkspace, setMenuWorkspace] = useState<string | null>(null)
  // Resolved once per opening, then owned here: selecting or dismissing disposes it, so a
  // provider cannot run an action after its menu is gone.
  const [officialMenu, setOfficialMenu] = useState<MenuResolution>()
  // The reserved bucket has no Workspace chrome, but its menu still owns category creation
  // and its own classification switch, so either one keeps the trigger mounted.
  const showMenu = !readOnly && (configurable || classificationConfigurable || !!onCreateCategory)
  const menuOpen = showMenu && active && menuWorkspace === workspaceKey
  useEffect(() => {
    setMenuWorkspace(null)
    setOfficialMenu(undefined)
  }, [active, configurable, classificationConfigurable, workspaceKey])
  useEffect(() => () => officialMenu?.dispose(), [officialMenu])
  const closeMenu = (): void => {
    setMenuWorkspace(null)
    setOfficialMenu(undefined)
  }
  const officialActions = useSyncExternalStore(
    officialMenu === undefined ? NO_SUBSCRIBE : officialMenu.source.subscribe,
    () => officialMenu?.source.getSnapshot() ?? NO_OFFICIAL_ACTIONS,
  )

  return (
    <header
      className={css.header}
      data-workspace-key={workspaceKey}
      data-drop-edge={dropEdge}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <div className={css.row} data-menu-open={menuOpen ? '' : undefined}>
        <Tooltip label={path ?? name} side="bottom" delayMs={500} portal disabled={menuOpen}>
          <button
            type="button"
            className={css.disclosure}
            aria-expanded={expanded}
            aria-controls={expanded ? contentId : undefined}
            aria-label={expanded ? labels.collapse : labels.expand}
            aria-description={labels.countsDescription}
            onClick={onToggle}
          >
            <span className={css.iconSlot} data-folder={configurable ? '' : undefined} aria-hidden="true">
              <span className={css.arrow} data-leading-icon="arrow" data-expanded={expanded ? '' : undefined}>
                <IconTriangleRightFillRegular />
              </span>
              {configurable && (
                <span className={css.folder} data-leading-icon="folder" data-current={current ? '' : undefined}>
                  {expanded ? <IconFolderOpenRegular /> : <IconFolderCloseRegular />}
                </span>
              )}
            </span>
            <span className={css.name} title={name}>
              {name}
            </span>
          </button>
        </Tooltip>
        <Tooltip label={labels.countsDescription} side="bottom" delayMs={500} portal>
          <span className={css.counts} aria-label={labels.countsDescription}>
            {countsMode === 'total' ? (
              counts.total
            ) : (
              <>
                {/* The same state language the rows use: a non-zero attention count takes the
                    completion green, a non-zero running count the live blue, and zero keeps the
                    resting grey so a quiet scope cannot shout. The whole string is already
                    described by aria-label, so the colour is a redundant cue, never the only one. */}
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
        <span className={css.actions}>
          {showMenu && (
            <Menu
              open={menuOpen}
              onClose={closeMenu}
              align="end"
              dense
              portal
              autoFocus
              items={[
                ...(classificationEnabled && onCreateCategory
                  ? [{ id: 'new-category', label: labels.newCategory, disabled: !canConfigure }]
                  : []),
                ...(organize === undefined
                  ? []
                  : [
                      {
                        id: 'organize',
                        label: `${labels.organize} (${String(organize.count)})`,
                        disabled: !canConfigure,
                      },
                    ]),
                ...(onEditDefaults === undefined
                  ? []
                  : [{ id: 'edit-defaults', label: labels.editDefaults, disabled: !canConfigure }]),
                ...(classificationConfigurable
                  ? [
                      {
                        id: 'classification-toggle',
                        label: classificationEnabled ? labels.classificationOff : labels.classificationOn,
                        disabled: !canConfigure,
                      },
                    ]
                  : []),
                // The Workspace's own actions last, in the shared registry's order, so this
                // tab shows the same rename and delete the official list does.
                ...(officialActions.length === 0
                  ? []
                  : [
                      { type: 'separator' as const, id: 'dev-kit:official-actions' },
                      ...officialActions.flatMap((action): MenuEntry[] => [
                        ...(action.separatorBefore
                          ? [{ type: 'separator' as const, id: `dev-kit:before:${action.id}` }]
                          : []),
                        {
                          id: action.id,
                          label: action.label,
                          ...(action.disabled === undefined ? {} : { disabled: action.disabled }),
                          ...(action.danger === undefined ? {} : { danger: action.danger }),
                          ...(action.icon === undefined || OFFICIAL_ICONS[action.icon.key] === undefined
                            ? {}
                            : { icon: OFFICIAL_ICONS[action.icon.key] }),
                        },
                      ]),
                    ]),
              ]}
              onSelect={(id) => {
                if (
                  id === 'new-category' ||
                  id === 'organize' ||
                  id === 'classification-toggle' ||
                  id === 'edit-defaults'
                ) {
                  closeMenu()
                  if (!active || !canConfigure) return
                  if (id === 'new-category') onCreateCategory?.()
                  else if (id === 'organize') organize?.open()
                  else if (id === 'edit-defaults') onEditDefaults?.()
                  else onClassificationChange(!classificationEnabled)
                  return
                }
                // An official action owns its own permission gate and its own dialog; run it
                // before dropping the resolution, because selecting disposes this occurrence.
                officialMenu?.select(id)
                closeMenu()
              }}
              anchor={
                <Tooltip label={labels.menu} side="bottom" align="end" delayMs={500} portal disabled={menuOpen}>
                  <button
                    type="button"
                    className={css.iconButton}
                    aria-label={labels.menu}
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    disabled={!active}
                    onClick={() => {
                      if (menuOpen) {
                        closeMenu()
                        return
                      }
                      setOfficialMenu(resolveOfficialMenu?.())
                      setMenuWorkspace(workspaceKey)
                    }}
                  >
                    <IconEllipsisOutlineRegular size={14} />
                  </button>
                </Tooltip>
              }
            />
          )}
          {/* Native trailing order: the shared menu trigger leads the strip and creation
              closes it, with this row's own extra controls between the two. */}
          {!readOnly && extraActions && <span className={css.extraActions}>{extraActions}</span>}
          {!readOnly && onCreateSession && (
            <Tooltip label={labels.newSession} side="bottom" delayMs={500} portal>
              <button type="button" className={css.iconButton} aria-label={labels.newSession} onClick={onCreateSession}>
                <IconNewChatOutlineRegular size={14} />
              </button>
            </Tooltip>
          )}
        </span>
      </div>
    </header>
  )
}
