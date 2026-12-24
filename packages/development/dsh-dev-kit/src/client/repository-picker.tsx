/**
 * Repository references: the composer button and its picker.
 *
 * The panel inserts plain reference text through the composer's own input actions, so
 * the feature needs no trigger character and no Host input contract: a picked checkout
 * becomes an ordinary `@path` sentence the model already knows how to read.
 *
 * Repositories expand in place instead of replacing the list with a second level, so the
 * card keeps one height while the reader descends; only the list inside it scrolls.
 */
import * as React from 'react'
import { element as h } from './element.ts'
import css from './RepositoryPicker.module.css'
import {
  Button,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconFolderCloseRegular,
  IconLayersOutlineRegular,
  IconPlusOutlineRegular,
  IconSlidersTwoOutlineRegular,
  Input,
  MenuSurface,
  Tag,
  Tooltip,
  focusWithoutRing,
  useAnchoredMaxHeight,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { RepositoryCheckout, RepositoryEntry } from '../repositories/types.js'
import type { DirectorySummaryStore } from './directory-types.ts'
import { useDirectorySummary } from './directory-store.ts'
import { useRepositoryIndex, type RepositoryIndexStore } from './repositories-store.ts'
import { useRepositoryReferences, type RepositoryReferencesStore } from './repository-references-store.ts'
import {
  checkoutLabel,
  filterRepositories,
  newWorktreeReferenceText,
  orderCheckouts,
  orderRepositories,
  relativeRepositoryPath,
  repositoryReferenceText,
  repositoryKey,
} from './repository-model.ts'
import type { Translate } from './locale.ts'
import { pathIdentity } from './directory-model.ts'
import { S } from './styles.ts'
import triggerCss from './composer-trigger.module.css'

/** Long enough for the widest label the panel draws, short enough to stay a picker. */
const MAX_ROWS = 60

export interface RepositoryPanelValue {
  open: boolean
  sessionId: string | undefined
}

export interface RepositoryPanelState {
  subscribe(listener: () => void): () => void
  getSnapshot(): RepositoryPanelValue
  toggle(sessionId: string): void
  close(): void
  dispose(): void
}

/** Open/closed for one Session at a time, so switching Sessions never leaves a stale panel. */
export function createRepositoryPanelState(): RepositoryPanelState {
  let value: RepositoryPanelValue = Object.freeze({ open: false, sessionId: undefined })
  const listeners = new Set<() => void>()
  const publish = (next: RepositoryPanelValue): void => {
    value = Object.freeze(next)
    for (const listener of listeners) listener()
  }
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot: () => value,
    toggle(sessionId) {
      publish(value.open && value.sessionId === sessionId ? { open: false, sessionId } : { open: true, sessionId })
    },
    close() {
      if (value.open) publish({ open: false, sessionId: value.sessionId })
    },
    dispose() {
      listeners.clear()
    },
  }
}

export interface RepositoryPickerButtonProps {
  t: Translate
  panelState: RepositoryPanelState
  sessionId: string
}

/** Composer tool-row button: it only toggles the panel, never inserts or sends. */
export function RepositoryPickerButton({ t, panelState, sessionId }: RepositoryPickerButtonProps) {
  const value = React.useSyncExternalStore(panelState.subscribe, panelState.getSnapshot)
  const open = value.open && value.sessionId === sessionId
  return h(
    Tooltip,
    { portal: true, label: t('repoTitle'), side: 'top', delayMs: 500 },
    h(Button, {
      variant: 'ghost',
      size: 'sm',
      className: triggerCss.trigger,
      // Layers, not a branch: a branch glyph here reads as the checkout's branch, and the
      // folder glyphs already mean directories elsewhere in this composer.
      icon: h(IconLayersOutlineRegular, { size: 16 }),
      title: t('repoTitle'),
      'aria-label': t('repoTitle'),
      'aria-expanded': open,
      // The panel's outside-press dismissal exempts its own trigger.
      'data-repository-trigger': '',
      onClick: () => panelState.toggle(sessionId),
    }),
  )
}

/**
 * Design cap on the panel height. The runtime clamp shrinks it to the space above
 * the composer, so a phone keyboard or a short window can never push the search
 * field and the first rows above the viewport.
 */
const MAX_PANEL_HEIGHT = 460

export interface RepositoryPickerPanelProps {
  t: Translate
  store: RepositoryIndexStore
  /** The operator's own recent picks; absent on a Host without a KV backend. */
  referencesStore: RepositoryReferencesStore | undefined
  summaryStore: DirectorySummaryStore | undefined
  panelState: RepositoryPanelState
  sessionId: string
  visible: boolean
  /** Insert editable text; false keeps the picker open rather than losing the pick. */
  onInsert(text: string): boolean
  /**
   * The composer sits behind a software keyboard here. The picker then parks focus
   * on its card instead of the search field, so the keyboard cannot cover the list.
   */
  phone?: boolean | undefined
}

export function RepositoryPickerPanel({
  t,
  store,
  referencesStore,
  summaryStore,
  panelState,
  sessionId,
  visible,
  onInsert,
  phone,
}: RepositoryPickerPanelProps) {
  const panel = React.useSyncExternalStore(panelState.subscribe, panelState.getSnapshot)
  const open = panel.open && panel.sessionId === sessionId
  const active = open && visible
  // The walk starts on the first open, not on mount: a reader that never picks a
  // repository should not cost the Host a workspace scan.
  const data = useRepositoryIndex(store, sessionId, active)
  // The picks live on the Host, so a reload or a new Session keeps the order the
  // operator built; this read costs one in-memory record, never another workspace walk.
  const references = useRepositoryReferences(referencesStore, sessionId, active)
  const directory = useDirectorySummary(summaryStore, sessionId, active)
  const summary = directory.status === 'ready' ? directory.summary : undefined
  const [query, setQuery] = React.useState('')
  const [expandedId, setExpandedId] = React.useState<string | null>(null)
  // The new-worktree row asks for the branch the Agent should create; nothing here
  // creates a checkout, so the answer only shapes the sentence.
  const [creating, setCreating] = React.useState(false)
  const [branch, setBranch] = React.useState('')
  const [start, setStart] = React.useState('')
  const [insertFailed, setInsertFailed] = React.useState(false)
  const panelRef = React.useRef<HTMLDivElement>(null)
  const close = React.useCallback(() => panelState.close(), [panelState])
  // A phone raises the software keyboard for any focused text surface, and the
  // search field is exactly that. Park focus on the card instead, the way the
  // Host's own menus do; the user taps the field when they mean to filter. A
  // layout effect runs after the mount, so it also wins over any mount focus.
  React.useLayoutEffect(() => {
    if (!open || phone !== true) return
    const element = panelRef.current
    if (element !== null) focusWithoutRing(element, { preventScroll: true })
  }, [open, phone])

  const panelMaxHeight = useAnchoredMaxHeight(panelRef, MAX_PANEL_HEIGHT, active)
  React.useEffect(() => {
    if (open) return
    setQuery('')
    setExpandedId(null)
    setCreating(false)
    setBranch('')
    setStart('')
    setInsertFailed(false)
  }, [open])

  React.useEffect(() => {
    if (!active) return
    const onPointerDown = (event: PointerEvent): void => {
      const element = panelRef.current
      if (element === null || !(event.target instanceof Node)) return
      if (element.contains(event.target)) return
      if (event.target instanceof Element && event.target.closest('[data-repository-trigger]') !== null) return
      close()
    }
    const onEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      close()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onEscape, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onEscape, true)
    }
  }, [active, close])

  if (!active) return null

  const root = data.index?.root
  const currentCwd = summary?.checkoutRoot ?? summary?.currentCwd ?? undefined
  const recentPaths = summary ? (summary.recent ?? []).map((row) => row.path) : []
  const referencedPaths = references.status === 'ready' ? references.paths : []
  const ordering = { currentCwd, recentPaths, referencedPaths }
  const repos = orderRepositories(data.index?.repos ?? [], ordering)
  const visibleRepos = filterRepositories(repos, query, ordering).slice(0, MAX_ROWS)
  /** The path a creation intent is about: the primary, else a linked checkout. */
  const repoLocator = (repo: RepositoryEntry): string | undefined => repo.primary ?? repo.checkouts[0]?.path
  const insert = (build: () => string, referenced: string | undefined): void => {
    try {
      // Build at click time: locale.bind has stable identity but reads the live language.
      if (onInsert(build())) {
        // Record only a pick that actually reached the draft, so a refused insertion
        // never reorders the list the operator is still looking at.
        if (referenced !== undefined) referencesStore?.record(sessionId, referenced)
        close()
        return
      }
    } catch {
      // An unrepresentable path must not turn into a reference to another directory.
    }
    setInsertFailed(true)
  }

  const checkoutRow = (checkout: RepositoryCheckout) =>
    h(
      'button',
      {
        key: checkout.path,
        type: 'button',
        className: `${css.row} ${css.child}`,
        title: checkout.path,
        'data-repository-checkout': checkout.kind,
        onClick: () => insert(() => repositoryReferenceText(checkout, root, t), checkout.path),
      },
      h('span', { className: css.rowIcon, 'aria-hidden': true }, h(IconFolderCloseRegular, { size: 15 })),
      h('span', { className: css.rowName }, checkoutLabel(checkout, t)),
      pathIdentity(checkout.path) === pathIdentity(currentCwd)
        ? h(Tag, { key: 'current', tone: 'success' }, t('repoCurrent'))
        : null,
      checkout.kind === 'primary' ? h(Tag, { key: 'primary', tone: 'info' }, t('repoPrimary')) : null,
    )

  const intentForm = (repo: RepositoryEntry) =>
    h(
      'div',
      { key: 'intent', className: css.form },
      h('span', { className: css.hint }, t('repoBranch')),
      h(Input, {
        className: css.input,
        value: branch,
        placeholder: t('repoBranch'),
        'aria-label': t('repoBranch'),
        autoFocus: true,
        onChange: (event: { target: { value: string } }) => setBranch(event.target.value),
      }),
      h('span', { className: css.hint }, t('repoStart')),
      h(Input, {
        className: css.input,
        value: start,
        placeholder: t('repoStart'),
        'aria-label': t('repoStart'),
        onChange: (event: { target: { value: string } }) => setStart(event.target.value),
      }),
      h('div', { className: css.hint }, t('repoNewWorktreeHint')),
      h(
        'div',
        { className: css.actions },
        h(
          Button,
          {
            variant: 'ghost',
            size: 'sm',
            'data-repository-intent-cancel': '',
            onClick: () => {
              setCreating(false)
              setBranch('')
              setStart('')
            },
          },
          t('repoCancel'),
        ),
        h(
          Button,
          {
            variant: 'primary',
            size: 'sm',
            'data-repository-intent-insert': '',
            onClick: () => insert(() => newWorktreeReferenceText(repo, { branch, start }, root, t), repoLocator(repo)),
          },
          t('repoInsert'),
        ),
      ),
    )

  const repoRow = (repo: RepositoryEntry) => {
    const key = repositoryKey(repo)
    const expanded = key === expandedId
    // The search query names a repository, not a branch or a filesystem substring.
    const checkouts = orderCheckouts(repo.checkouts, ordering)
    return [
      h(
        'button',
        {
          key,
          type: 'button',
          className: css.row,
          title: repo.primary ?? repo.id,
          'data-repository-row': repo.id,
          'aria-expanded': expanded,
          onClick: () => {
            setCreating(false)
            setBranch('')
            setStart('')
            setInsertFailed(false)
            setExpandedId(expanded ? null : key)
          },
        },
        h('span', { className: css.rowIcon, 'aria-hidden': true }, h(IconLayersOutlineRegular, { size: 15 })),
        h('span', { className: css.rowName }, repo.name),
        h('span', { className: css.rowPath }, relativeRepositoryPath(repo, root)),
        h('span', { className: css.rowCount }, String(repo.checkouts.length)),
        h(
          'span',
          {
            className: expanded ? `${css.chevron} ${css.chevronOpen}` : css.chevron,
            'aria-hidden': true,
          },
          h(IconChevronRightOutlineRegular, { size: 12 }),
        ),
      ),
      expanded
        ? h(
            'div',
            { key: `${key}:checkouts`, className: css.children },
            // Creating a checkout leads the expanded list: it is the one entry that
            // does not depend on what already exists, so it reads as the row's next
            // step instead of a footer under a long list of checkouts.
            creating
              ? intentForm(repo)
              : h(
                  'div',
                  { key: 'new-worktree', className: css.newWorktreeRow },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: `${css.row} ${css.child}`,
                      'data-repository-new-worktree': '',
                      onClick: () => insert(() => newWorktreeReferenceText(repo, {}, root, t), repoLocator(repo)),
                    },
                    h('span', { className: css.rowIcon, 'aria-hidden': true }, h(IconPlusOutlineRegular, { size: 15 })),
                    h('span', { className: css.rowName }, t('repoNewWorktree')),
                  ),
                  h(
                    Tooltip,
                    { portal: true, label: t('repoWorktreeOptions'), side: 'top' },
                    h(Button, {
                      variant: 'ghost',
                      size: 'sm',
                      style: S.button,
                      icon: h(IconSlidersTwoOutlineRegular, { size: 15 }),
                      'aria-label': t('repoWorktreeOptions'),
                      'aria-expanded': false,
                      'data-repository-worktree-options': '',
                      onClick: () => setCreating(true),
                    }),
                  ),
                ),
            ...checkouts.map(checkoutRow),
          )
        : null,
    ]
  }

  const body =
    data.status === 'failed'
      ? h('div', { key: 'failed', className: css.empty }, t('repoFailed'))
      : visibleRepos.length === 0
        ? h('div', { key: 'none', className: css.empty }, data.status === 'loading' ? t('repoLoading') : t('repoEmpty'))
        : h('div', { key: 'rows', className: css.list }, ...visibleRepos.flatMap((repo) => repoRow(repo)))

  return h(
    MenuSurface,
    {
      ref: panelRef,
      className: css.panel,
      style: { maxHeight: panelMaxHeight },
      role: 'region',
      // The phone keyboard parks focus here instead of on the search field.
      tabIndex: -1,
      'aria-label': t('repoTitle'),
    },
    h(
      'div',
      { key: 'head', className: css.head },
      h('span', { className: css.title }, t('repoTitle')),
      h(Button, {
        variant: 'ghost',
        size: 'sm',
        'aria-label': t('close'),
        title: t('close'),
        icon: h(IconCloseOutlineRegular, { size: 14 }),
        onClick: close,
      }),
    ),
    h(
      'div',
      { key: 'search', className: css.search },
      h(Input, {
        className: css.input,
        value: query,
        placeholder: t('repoSearch'),
        'aria-label': t('repoSearch'),
        // Typing to filter is a desktop affordance: on a phone this field is what
        // would raise the keyboard over the very list it filters.
        autoFocus: phone !== true,
        onChange: (event: { target: { value: string } }) => setQuery(event.target.value),
      }),
    ),
    insertFailed ? h('div', { role: 'alert', className: css.hint }, t('repoReferenceFailed')) : null,
    data.index?.notes.length ? h('div', { role: 'status', className: css.hint }, t('repoPartial')) : null,
    body,
  )
}
