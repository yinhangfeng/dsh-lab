#!/usr/bin/env node
/**
 * Regenerate the vendored better-sidebar file tree.
 *
 * The Agent file tree reuses better-sidebar's explorer, so we own a copy of the
 * runtime closure of its `client/explorer/file-tree.tsx`. Vendoring (rather than
 * importing the package's `src/` directly) is deliberate and was forced by two
 * findings:
 *
 *   1. `scripts/css-modules.ts` resolves stylesheets with `node:path` only, so a
 *      file of ours cannot import the package's CSS modules by name.
 *   2. Upstream sources do not satisfy this repo's `exactOptionalPropertyTypes`,
 *      so typechecking them from `node_modules` fails with errors we cannot fix
 *      in a dependency.
 *
 * The copy MIRRORS the package's `src/` layout, so every relative import inside
 * upstream code keeps working untouched — no import rewriting to keep in sync.
 *
 * Modes:
 *   node scripts/sync-better-sidebar-tree.mjs          rewrite the vendored copy
 *   node scripts/sync-better-sidebar-tree.mjs --check  exit 1 if it differs
 *
 * `--check` is what CI runs, so "regenerate instead of editing" is enforceable.
 */
import { readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const packageDir = join(repoRoot, 'packages/development/dsh-dev-kit')
const packageSrc = join(packageDir, 'node_modules/dsh-better-sidebar/src')
const outDir = join(packageDir, 'src/client/tree/upstream')

/**
 * Two entries: the tree, and the panel that wraps it with the search box and
 * toolbar. Both need the `filter` prop threaded, which is why both are patched.
 */
const ENTRIES = [
  'client/explorer/file-tree.tsx',
  'client/explorer/tree-panel.tsx',
  // The "open with" adapters the explorer's row menu uses; our tab passes the
  // same ones so a custom external editor configured in better-sidebar applies.
  'client/explorer/open-in-app.ts',
  'client/explorer/open-with.ts',
  // The pin toggle writes back through this helper (its own serialized queue).
  'client/shell/plugin-settings.ts',
]
const ENTRY = ENTRIES[0]

/**
 * Our only divergence from upstream, as exact anchor replacements. Each must
 * match EXACTLY once: an upstream edit that moves an anchor fails the sync with
 * the surrounding text instead of silently producing a tree that ignores the
 * filter and still compiles.
 */
const PATCHES = [
  {
    id: 'panel-navigation-pass',
    entry: 'client/explorer/tree-panel.tsx',
    find: `        service={service}`,
    replace: `        service={service}
        {...(props.navigation ? { navigation: props.navigation } : {})}`,
  },
  {
    id: 'file-action-scope-fail',
    find: `    const fail = (message: string): void => { setActionError(message) }`,
    replace: `    const generation = scopeGenRef.current
    const fail = (message: string): void => {
      if (generation === scopeGenRef.current && sameScope(scopeOf(current), scopeOf(propsRef.current)) &&
          (!current.navigation || current.navigation.current())) setActionError(message)
    }`,
  },
  {
    id: 'file-action-unmount-generation',
    find: `  const scopeGenRef = useRef(0)`,
    replace: `  const scopeGenRef = useRef(0)
  useEffect(() => () => { scopeGenRef.current += 1 }, []) // dsh-lab:action-unmount`,
  },
  {
    id: 'live-filter-dependency',
    find: `  }, [data, sort])`,
    replace: `  }, [data, sort, filter]) // dsh-lab:live-filter-dependency`,
  },
  {
    id: 'panel-body-notice-prop',
    entry: 'client/explorer/tree-panel.tsx',
    find: `  full?: boolean`,
    replace: `  full?: boolean
  /** A fail-closed body state; keeps the original toolbar mounted. */
  bodyNotice?: ReactNode`,
  },
  {
    id: 'panel-body-notice-destructure',
    entry: 'client/explorer/tree-panel.tsx',
    find: `  const [query, setQuery] = useState('')`,
    replace: `  const { bodyNotice } = props // dsh-lab:body-notice
  const [query, setQuery] = useState('')`,
  },
  {
    id: 'panel-body-notice-start',
    entry: 'client/explorer/tree-panel.tsx',
    find: `      {/* Search results: parked (not unmounted) while the query is empty.`,
    replace: `      {bodyNotice !== undefined ? <div className={css.editorSearchHint}>{bodyNotice}</div> : <>
      {/* Search results: parked (not unmounted) while the query is empty.`,
  },
  {
    id: 'panel-body-notice-end',
    entry: 'client/explorer/tree-panel.tsx',
    find: `      {upload !== null && (`,
    replace: `      </>}
      {upload !== null && (`,
  },
  {
    id: 'panel-search-pause',
    entry: 'client/explorer/tree-panel.tsx',
    find: `    if (needle === '') {`,
    replace: `    if (needle === '' || bodyNotice !== undefined) {`,
  },
  {
    id: 'panel-search-pause-dependency',
    entry: 'client/explorer/tree-panel.tsx',
    find: `  }, [sessionId, cwd, needle, excludeKey])`,
    replace: `  }, [sessionId, cwd, needle, excludeKey, bodyNotice !== undefined])`,
  },
  {
    id: 'panel-search-filter',
    entry: 'client/explorer/tree-panel.tsx',
    find: `  const dirHits = useMemo(() => new Set(results?.dirs), [results])`,
    replace: `  const dirHits = useMemo(() => new Set(results?.dirs), [results])
  // dsh-lab:search-filter — apply the same predicate to global name-search hits.
  const filteredResults = results === null ? null : { ...results, matches: results.matches.filter(rel => !filter || filter(resolveSidebarPath(cwd, rel), dirHits.has(rel))) }`,
  },
  {
    id: 'panel-search-filter-empty',
    entry: 'client/explorer/tree-panel.tsx',
    find: `results.matches.length === 0`,
    replace: `filteredResults.matches.length === 0`,
  },
  {
    id: 'panel-search-filter-map',
    entry: 'client/explorer/tree-panel.tsx',
    find: `results.matches.map((rel) => {`,
    replace: `filteredResults.matches.map((rel) => {`,
  },
  {
    id: 'filter-prop',
    find: `  service?: BetterSidebarService
}) {`,
    replace: `  service?: BetterSidebarService
  // dsh-lab:begin filter-prop
  /**
   * Row filter applied to the live level cache: returning false hides the row.
   * The caller owns the predicate — the Agent file tree passes its
   * seen-directory set so only those checkouts appear.
   */
  filter?: (path: string, isDir: boolean) => boolean
  // dsh-lab:end filter-prop
}) {`,
  },
  {
    id: 'filter-destructure',
    find: `    hidden,
    visible,
    service,
  } = props`,
    replace: `    hidden,
    visible,
    service,
    filter, // dsh-lab:filter-destructure
  } = props`,
  },
  {
    id: 'filter-apply',
    find: `      const sorted = sortEntries(data[dir]?.entries ?? [], sort)`,
    replace: `      // dsh-lab:begin filter-apply
      const entries = data[dir]?.entries ?? []
      const sorted = sortEntries(filter ? entries.filter((entry) => filter(entry.path, entry.isDir)) : entries, sort)
      // dsh-lab:end filter-apply`,
  },
  {
    id: 'panel-filter-prop',
    entry: 'client/explorer/tree-panel.tsx',
    find: `  /** The sidebar registry service (file-icon registrations; passed through to FileTree). */
  service?: BetterSidebarService
}) {`,
    replace: `  /** The sidebar registry service (file-icon registrations; passed through to FileTree). */
  service?: BetterSidebarService
  // dsh-lab:begin panel-filter-prop
  /** Row filter for the tree below (see FileTree); absent → every row shows. */
  filter?: (path: string, isDir: boolean) => boolean
  // dsh-lab:end panel-filter-prop
}) {`,
  },
  {
    id: 'panel-filter-destructure',
    entry: 'client/explorer/tree-panel.tsx',
    find: `    visible,
    full,
    service,
  } = props`,
    replace: `    visible,
    full,
    service,
    filter, // dsh-lab:panel-filter-destructure
  } = props`,
  },
  {
    id: 'row-meta-prop',
    find: `  filter?: (path: string, isDir: boolean) => boolean
  // dsh-lab:end filter-prop`,
    replace: `  filter?: (path: string, isDir: boolean) => boolean
  // dsh-lab:end filter-prop
  // dsh-lab:begin row-meta-prop
  /** Extra node rendered after a directory row's name (branch, status, …). */
  rowMeta?: (path: string, isDir: boolean, chainPaths?: readonly string[]) => ReactNode
  // dsh-lab:end row-meta-prop`,
  },
  {
    id: 'row-meta-destructure',
    find: `    filter, // dsh-lab:filter-destructure`,
    replace: `    filter, // dsh-lab:filter-destructure
    rowMeta, // dsh-lab:row-meta-destructure`,
  },
  {
    id: 'dirrow-meta-field',
    find: `  /** A change exists at or below this directory (tinted, never lettered). */
  gitChanged: boolean
  copied: boolean
  actions: RowActions
}`,
    replace: `  /** A change exists at or below this directory (tinted, never lettered). */
  gitChanged: boolean
  copied: boolean
  meta?: ReactNode // dsh-lab:dirrow-meta
  actions: RowActions
}`,
  },
  {
    id: 'dirrow-meta-render',
    // Anchored on the chain-aware name span: the same symlink line also exists on
    // file rows, so the bare symlink element is not unique.
    find: `        {chain.length > 1
          ? chain.map(link => link.name).join('/')
          : entry.name}
      </span>
      {entry.isSymlink && <IconLinkOutlineRegular size={12} className={css.explorerSymlink} />}`,
    replace: `        {chain.length > 1
          ? chain.map(link => link.name).join('/')
          : entry.name}
      </span>
      {props.meta /* dsh-lab:dirrow-meta-render */}
      {entry.isSymlink && <IconLinkOutlineRegular size={12} className={css.explorerSymlink} />}`,
  },
  {
    id: 'dirrow-meta-pass',
    find: `                  copied={copiedPath === entry.path}
                  actions={actions}
                />`,
    replace: `                  copied={copiedPath === entry.path}
                  meta={rowMeta?.(entry.path, true, chain.map(link => link.path))} // dsh-lab:dirrow-meta-pass
                  actions={actions}
                />`,
  },
  {
    id: 'rootrow-meta-field',
    find: `  copied: boolean
  actions: RowActions
}

const RootRow = memo((props: RootRowProps): ReactNode => {`,
    replace: `  copied: boolean
  meta?: ReactNode // dsh-lab:rootrow-meta
  actions: RowActions
}

const RootRow = memo((props: RootRowProps): ReactNode => {`,
  },
  {
    id: 'rootrow-meta-render',
    find: `      <span className={clsx(css.explorerName, gitChanged && css.explorerDirChanged)}>{baseName(path)}</span>`,
    replace: `      <span className={clsx(css.explorerName, gitChanged && css.explorerDirChanged)}>{baseName(path)}</span>
      {props.meta /* dsh-lab:rootrow-meta-render */}`,
  },
  {
    id: 'rootrow-meta-pass',
    find: `                copied={copiedPath === root}
                actions={actions}
              />`,
    replace: `                copied={copiedPath === root}
                meta={rowMeta?.(root, true)} // dsh-lab:rootrow-meta-pass
                actions={actions}
              />`,
  },
  {
    id: 'file-action-submenu',
    // A registered action may declare its own submenu; the primitives Menu takes
    // `submenu` on a row, and the id carries the child so the dispatcher can tell
    // which branch ran.
    find: `      ...applicable.map((action): MenuItem => ({
        id: \`file-action:\${action.id}\`,
        label: actionLabelOf(action),
        ...(action.icon === undefined
          ? {}
          : {
              icon: actionIconOf(action, 14),
            }),
      })),`,
    replace: `      ...applicable.map((action): MenuItem => {
        const children = (action as { submenu?: readonly { id: string; label: string | (() => string); icon?: unknown }[] }).submenu
        return {
          id: \`file-action:\${action.id}\`,
          label: actionLabelOf(action),
          ...(action.icon === undefined
            ? {}
            : {
                icon: actionIconOf(action, 14),
              }),
          // dsh-lab:begin file-action-submenu
          ...(children === undefined
            ? {}
            : {
                submenu: children.map((child) => ({
                  id: \`file-action:\${action.id}|\${child.id}\`,
                  label: typeof child.label === 'function' ? child.label() : child.label,
                })),
              }),
          // dsh-lab:end file-action-submenu
        }
      }),`,
  },
  {
    id: 'file-action-child-dispatch',
    find: `          if (id.startsWith('file-action:')) {
            handleFileAction(id.slice('file-action:'.length), target.path, target.isDir)`,
    replace: `          if (id.startsWith('file-action:')) {
            // dsh-lab:begin file-action-child
            const [actionId, child] = id.slice('file-action:'.length).split('|')
            handleFileAction(actionId!, target.path, target.isDir, child)
            // dsh-lab:end file-action-child`,
  },
  {
    id: 'file-action-child-run',
    find: `      const pending = action.run({
        path,
        root: current.cwd,
        sessionId: current.sessionId,
        isDir,
        fail,
      })`,
    replace: `      // dsh-lab:begin file-action-child-run
      const pending = action.run({
        path,
        root: current.cwd,
        sessionId: current.sessionId,
        isDir,
        fail,
        ...(current.navigation ? { navigation: current.navigation } : {}),
        ...(child === undefined ? {} : { child }),
      } as never)
      // dsh-lab:end file-action-child-run`,
  },
  {
    id: 'file-action-child-param',
    find: `  const handleFileAction = useCallback((id: string, path: string, isDir: boolean): void => {`,
    replace: `  const handleFileAction = useCallback((id: string, path: string, isDir: boolean, child?: string): void => {`,
  },
  {
    id: 'panel-reactnode-import',
    entry: 'client/explorer/tree-panel.tsx',
    find: `import { createElement, useEffect, useMemo, useRef, useState } from 'react'`,
    replace: `import { createElement, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'`,
  },
  {
    id: 'panel-toolbar-extra-prop',
    entry: 'client/explorer/tree-panel.tsx',
    find: `  /** Row filter for the tree below (see FileTree); absent → every row shows. */
  filter?: (path: string, isDir: boolean) => boolean
  // dsh-lab:end panel-filter-prop`,
    replace: `  /** Row filter for the tree below (see FileTree); absent → every row shows. */
  filter?: (path: string, isDir: boolean) => boolean
  /** Extra control rendered inside the search row, before the built-in icons. */
  toolbarExtra?: ReactNode
  // dsh-lab:end panel-filter-prop`,
  },
  {
    id: 'panel-toolbar-extra-render',
    entry: 'client/explorer/tree-panel.tsx',
    find: `          <IconButton
            label={t('refresh')}`,
    replace: `          {toolbarExtra /* dsh-lab:toolbar-extra */}
          <IconButton
            label={t('refresh')}`,
  },
  {
    id: 'panel-toolbar-extra-destructure',
    entry: 'client/explorer/tree-panel.tsx',
    find: `    filter, // dsh-lab:panel-filter-destructure`,
    replace: `    filter, // dsh-lab:panel-filter-destructure
    toolbarExtra, // dsh-lab:toolbar-extra-destructure`,
  },
  {
    id: 'panel-rowmeta-prop',
    entry: 'client/explorer/tree-panel.tsx',
    find: `  /** Extra control rendered inside the search row, before the built-in icons. */
  toolbarExtra?: ReactNode`,
    replace: `  /** Extra control rendered inside the search row, before the built-in icons. */
  toolbarExtra?: ReactNode
  /** Extra node after a directory row's name (branch, status, …). */
  rowMeta?: (path: string, isDir: boolean, chainPaths?: readonly string[]) => ReactNode`,
  },
  {
    id: 'panel-rowmeta-destructure',
    entry: 'client/explorer/tree-panel.tsx',
    find: `    toolbarExtra, // dsh-lab:toolbar-extra-destructure`,
    replace: `    toolbarExtra, // dsh-lab:toolbar-extra-destructure
    rowMeta, // dsh-lab:panel-rowmeta-destructure`,
  },
  {
    id: 'panel-filter-pass',
    entry: 'client/explorer/tree-panel.tsx',
    find: `        sort={sort}
        service={service}`,
    replace: `        sort={sort}
        service={service}
        {...(filter ? { filter } : {})} // dsh-lab:panel-filter-pass
        {...(rowMeta ? { rowMeta } : {})} // dsh-lab:panel-rowmeta-pass`,
  },
  // Directory choice is an optional mode of the SAME explorer, never a second tree.
  {
    id: 'picker-toolbar-fit-modal',
    entry: 'client/explorer/tree-panel.tsx',
    find: `      <div className={css.editorTreeSearch}>`,
    replace: `      <div className={css.editorTreeSearch} style={directoryPicker ? { paddingInline: 0, paddingBlockStart: 0, flexWrap: 'wrap' } : undefined}>`,
  },
  {
    id: 'picker-search-own-row',
    entry: 'client/explorer/tree-panel.tsx',
    find: `          className={css.editorSearchInput}`,
    replace: `          className={css.editorSearchInput}
          style={directoryPicker ? { flexBasis: '100%', width: '100%', boxSizing: 'border-box' } : undefined}`,
  },
  {
    id: 'picker-search-results-use-modal-inset',
    entry: 'client/explorer/tree-panel.tsx',
    find: `        className={clsx(css.explorerBody, !searching && css.explorerHiddenPane)}`,
    replace: `        className={clsx(css.explorerBody, !searching && css.explorerHiddenPane)}
        style={directoryPicker ? { paddingInline: 0 } : undefined}`,
  },
  {
    id: 'picker-body-use-modal-inset',
    find: `      className={clsx(css.explorerBody, hidden === true && css.explorerHiddenPane)}`,
    replace: `      className={clsx(css.explorerBody, hidden === true && css.explorerHiddenPane)}
      style={directoryPicker ? { paddingInline: 0 } : undefined} // dsh-lab:picker-modal-inset`,
  },
  ...['client/explorer/file-tree.tsx', 'client/explorer/tree-panel.tsx'].map((entry) => ({
    id: `directory-picker-prop-${entry}`,
    entry,
    find: `  service?: BetterSidebarService`,
    replace: `  /** Read-only directory selection; absent preserves the original file manager. */
  directoryPicker?: import('../../../agent-tree.tsx').DirectoryPicker
  service?: BetterSidebarService`,
  })),
  {
    id: 'picker-panel-destructure',
    entry: 'client/explorer/tree-panel.tsx',
    find: `  const { bodyNotice } = props // dsh-lab:body-notice`,
    replace: `  const { bodyNotice, directoryPicker } = props // dsh-lab:body-notice`,
  },
  {
    id: 'picker-panel-pass',
    entry: 'client/explorer/tree-panel.tsx',
    find: `        {...(rowMeta ? { rowMeta } : {})} // dsh-lab:panel-rowmeta-pass`,
    replace: `        {...(rowMeta ? { rowMeta } : {})} // dsh-lab:panel-rowmeta-pass
        {...(directoryPicker ? { directoryPicker } : {})} // dsh-lab:directory-picker-pass`,
  },
  {
    id: 'picker-panel-upload-guard',
    entry: 'client/explorer/tree-panel.tsx',
    find: `    if (items.length === 0 || cwd === undefined || upload !== null)
      return`,
    replace: `    if (directoryPicker || items.length === 0 || cwd === undefined || upload !== null)
      return`,
  },
  {
    id: 'picker-panel-upload-hide-start',
    entry: 'client/explorer/tree-panel.tsx',
    find: `          <IconButton
            label={t('uploadFiles')}`,
    replace: `          {!directoryPicker && <>
          <IconButton
            label={t('uploadFiles')}`,
  },
  {
    id: 'picker-panel-upload-hide-end',
    entry: 'client/explorer/tree-panel.tsx',
    find: `              />
            )
          })}
        </div>`,
    replace: `              />
            )
          })}
          </>}
        </div>`,
  },
  {
    id: 'picker-panel-upload-inputs-hide-start',
    entry: 'client/explorer/tree-panel.tsx',
    find: `        <input
          ref={fileInputRef}`,
    replace: `        {!directoryPicker && <>
        <input
          ref={fileInputRef}`,
  },
  {
    id: 'picker-panel-upload-inputs-hide-end',
    entry: 'client/explorer/tree-panel.tsx',
    find: `          }}
        />
      </div>
      {treeActionError !== null && (`,
    replace: `          }}
        />
        </>}
      </div>
      {treeActionError !== null && (`,
  },
  {
    id: 'picker-search-visible',
    entry: 'client/explorer/tree-panel.tsx',
    find: `    if (needle === '' || bodyNotice !== undefined) {`,
    replace: `    if (visible === false || needle === '' || bodyNotice !== undefined) {`,
  },
  {
    id: 'picker-search-visible-dependency',
    entry: 'client/explorer/tree-panel.tsx',
    find: `  }, [sessionId, cwd, needle, excludeKey, bodyNotice !== undefined])`,
    replace: `  }, [sessionId, cwd, needle, excludeKey, bodyNotice !== undefined, visible])`,
  },
  {
    id: 'picker-search-late-answer',
    entry: 'client/explorer/tree-panel.tsx',
    find: `        setResults(found)`,
    replace: `        if (controller.signal.aborted) return // dsh-lab:search-lifetime
        setResults(found)`,
  },
  {
    id: 'picker-search-directories-only',
    entry: 'client/explorer/tree-panel.tsx',
    find: `matches: results.matches.filter(rel => !filter || filter(resolveSidebarPath(cwd, rel), dirHits.has(rel)))`,
    replace: `matches: results.matches.filter(rel => (!directoryPicker || dirHits.has(rel)) && (!filter || filter(resolveSidebarPath(cwd, rel), dirHits.has(rel))))`,
  },
  {
    id: 'picker-search-select',
    entry: 'client/explorer/tree-panel.tsx',
    find: `    const target = resolveSidebarPath(cwd, rel)`,
    replace: `    const target = resolveSidebarPath(cwd, rel)
    if (directoryPicker) {
      if (visible === false || !validPath(target)) return
      directoryPicker.onSelect(target) // dsh-lab:search-directory-choice
    }`,
  },
  {
    id: 'picker-search-path-validation',
    entry: 'client/explorer/tree-panel.tsx',
    find: `import { isWithinWorkspace, resolveSidebarPath } from './paths.ts'`,
    replace: `import { isWithinWorkspace, resolveSidebarPath } from './paths.ts'
import { validPath } from '../../../../directory-validation.ts'`,
  },
  {
    id: 'picker-search-file-guard',
    entry: 'client/explorer/tree-panel.tsx',
    find: `                    else onOpenFile(resolveSidebarPath(cwd, rel))`,
    replace: `                    else if (!directoryPicker) onOpenFile(resolveSidebarPath(cwd, rel))`,
  },
  {
    id: 'picker-search-selected',
    entry: 'client/explorer/tree-panel.tsx',
    find: `className={clsx(css.editorSearchResult, isDirHit && css.editorSearchResultDir)}`,
    replace: `className={clsx(css.editorSearchResult, isDirHit && css.editorSearchResultDir, directoryPicker?.selectedPath === resolveSidebarPath(cwd, rel) && css.explorerRowSelected)}
                  aria-pressed={directoryPicker ? directoryPicker.selectedPath === resolveSidebarPath(cwd, rel) : undefined}`,
  },
  {
    id: 'picker-file-destructure',
    find: `    rowMeta, // dsh-lab:row-meta-destructure`,
    replace: `    rowMeta, // dsh-lab:row-meta-destructure
    directoryPicker, // dsh-lab:directory-picker`,
  },
  {
    id: 'picker-file-path-validation',
    find: `import { relativeTo, resolveSidebarPath } from './paths.ts'`,
    replace: `import { relativeTo, resolveSidebarPath } from './paths.ts'
import { validPath } from '../../../../directory-validation.ts'`,
  },
  {
    id: 'picker-row-actions-mode',
    find: `interface RowActions {`,
    replace: `interface RowActions {
  readOnly?: boolean // dsh-lab:directory-picker-readonly`,
  },
  {
    id: 'picker-activate-select',
    find: `    if (event.ctrlKey || event.metaKey) {`,
    replace: `    const picker = propsRef.current.directoryPicker
    if (picker) {
      if (!isDir || !visibleRef.current) return
      const target = chain?.[chain.length - 1]?.path ?? path
      if (!validPath(target)) return
      picker.onSelect(target) // dsh-lab:directory-choice-deepest
      if (path === propsRef.current.cwd) return // the original root is always expanded
    }
    if (!picker && (event.ctrlKey || event.metaKey)) {`,
  },
  {
    id: 'picker-activate-no-range',
    find: `    if (event.shiftKey) {`,
    replace: `    if (!picker && event.shiftKey) {`,
  },
  {
    id: 'picker-context-menu-guard',
    find: `    // VSCode semantics: right-clicking outside the selection collapses it`,
    replace: `    if (propsRef.current.directoryPicker) return // dsh-lab:picker-no-row-menu
    // VSCode semantics: right-clicking outside the selection collapses it`,
  },
  {
    id: 'picker-reference-guard',
    find: `    propsRef.current.onReferenceFile(path, isDir)`,
    replace: `    if (!propsRef.current.directoryPicker) propsRef.current.onReferenceFile(path, isDir)`,
  },
  {
    id: 'picker-file-action-guard',
    find: `    const action = current.service?.getFileActions().find(candidate => candidate.id === id)`,
    replace: `    if (current.directoryPicker) return
    const action = current.service?.getFileActions().find(candidate => candidate.id === id)`,
  },
  {
    id: 'picker-row-actions-drop-guard',
    find: `  const actions = useMemo<RowActions>(() => ({
    activate: handleActivate,
    contextMenu: handleContextMenu,
    touchStart: handleRowTouchStart,
    touchMove: handleRowTouchMove,
    touchEnd: handleRowTouchEnd,
    takeLongPressClick,
    reference: handleReference,
    fileAction: handleFileAction,
    dragOver: handleRowDragOver,
    drop: handleDrop,
  }), [
    handleActivate,
    handleContextMenu,
    handleRowTouchStart,
    handleRowTouchMove,
    handleRowTouchEnd,
    takeLongPressClick,
    handleReference,
    handleFileAction,
    handleRowDragOver,
    handleDrop,
  ])`,
    replace: `  const actions = useMemo<RowActions>(() => ({
    readOnly: directoryPicker !== undefined,
    activate: handleActivate,
    contextMenu: handleContextMenu,
    touchStart: handleRowTouchStart,
    touchMove: handleRowTouchMove,
    touchEnd: handleRowTouchEnd,
    takeLongPressClick,
    reference: handleReference,
    fileAction: handleFileAction,
    dragOver: directoryPicker ? blockPickerDrop : handleRowDragOver,
    drop: directoryPicker ? blockPickerDrop : handleDrop,
  }), [
    handleActivate,
    handleContextMenu,
    handleRowTouchStart,
    handleRowTouchMove,
    handleRowTouchEnd,
    takeLongPressClick,
    handleReference,
    handleFileAction,
    handleRowDragOver,
    handleDrop,
    directoryPicker !== undefined,
  ])`,
  },
  {
    id: 'picker-drop-blocker',
    find: `  const actions = useMemo<RowActions>(() => ({`,
    replace: `  const blockPickerDrop = useCallback((event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'none'
  }, [])
  const actions = useMemo<RowActions>(() => ({`,
  },
  {
    id: 'picker-body-drop-guard',
    find: `      onDragEnter={handleBodyDragEnter}
      onDragOver={handleBodyDragOver}
      onDragLeave={handleBodyDragLeave}
      onDrop={handleBodyDrop}`,
    replace: `      onDragEnter={directoryPicker ? blockPickerDrop : handleBodyDragEnter}
      onDragOver={directoryPicker ? blockPickerDrop : handleBodyDragOver}
      onDragLeave={directoryPicker ? blockPickerDrop : handleBodyDragLeave}
      onDrop={directoryPicker ? blockPickerDrop : handleBodyDrop}`,
  },
  {
    id: 'picker-dir-reference-hide-start',
    find: `      {props.meta /* dsh-lab:dirrow-meta-render */}
      {entry.isSymlink && <IconLinkOutlineRegular size={12} className={css.explorerSymlink} />}
      {copied`,
    replace: `      {props.meta /* dsh-lab:dirrow-meta-render */}
      {entry.isSymlink && <IconLinkOutlineRegular size={12} className={css.explorerSymlink} />}
      {!actions.readOnly && (copied`,
  },
  {
    id: 'picker-dir-reference-hide-end',
    find: `                actions.reference(target.path, true)
              }}
            >
              {t('referenceFile')}
            </button>
          )}`,
    replace: `                actions.reference(target.path, true)
              }}
            >
              {t('referenceFile')}
            </button>
          ))}`,
  },
  {
    id: 'picker-root-reference-hide-start',
    find: `      {props.meta /* dsh-lab:rootrow-meta-render */}
      {copied`,
    replace: `      {props.meta /* dsh-lab:rootrow-meta-render */}
      {!actions.readOnly && (copied`,
  },
  {
    id: 'picker-root-reference-hide-end',
    find: `                actions.reference(path, true)
              }}
            >
              {t('referenceFile')}
            </button>
          )}`,
    replace: `                actions.reference(path, true)
              }}
            >
              {t('referenceFile')}
            </button>
          ))}`,
  },
  {
    id: 'picker-root-selected-prop',
    find: `interface RootRowProps {
  path: string`,
    replace: `interface RootRowProps {
  path: string
  selected?: boolean`,
  },
  {
    id: 'picker-root-activation',
    find: `      className={clsx(css.explorerRow, dropTarget && css.explorerRowDropTarget)}`,
    replace: `      className={clsx(css.explorerRow, dropTarget && css.explorerRowDropTarget, props.selected && css.explorerRowSelected)}
      role={actions.readOnly ? 'button' : undefined}
      tabIndex={actions.readOnly ? 0 : undefined}
      aria-pressed={actions.readOnly ? props.selected === true : undefined}
      data-dsh-selected={props.selected ? 'true' : undefined}
      onClick={actions.readOnly ? event => actions.activate(event, path, true) : undefined}
      onKeyDown={actions.readOnly ? event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          actions.activate(event, path, true)
        }
      } : undefined}`,
  },
  {
    id: 'picker-root-selected-pass',
    find: `            meta={rowMeta?.(root, true)} // dsh-lab:rootrow-meta-pass`,
    replace: `            meta={rowMeta?.(root, true)} // dsh-lab:rootrow-meta-pass
            selected={directoryPicker?.selectedPath === root}`,
  },
  {
    id: 'picker-dir-selected-pass',
    find: `                  selected={selected.has(entry.path)}`,
    replace: `                  selected={directoryPicker ? chain.some(link => link.path === directoryPicker.selectedPath) : selected.has(entry.path)}`,
  },
  {
    id: 'picker-file-filter',
    find: `      const entries = data[dir]?.entries ?? []`,
    replace: `      const entries = directoryPicker ? (data[dir]?.entries ?? []).filter(entry => entry.isDir) : (data[dir]?.entries ?? [])`,
  },
  {
    id: 'picker-file-filter-dependency',
    find: `  }, [data, sort, filter]) // dsh-lab:live-filter-dependency`,
    replace: `  }, [data, sort, filter, directoryPicker !== undefined]) // dsh-lab:live-filter-dependency`,
  },
  {
    id: 'picker-no-compact-chain',
    find: `      const chain: readonly FsEntry[] = entry.compact === true
        ? compactChain(entry, path => data[path])
        : [entry]`,
    replace: `      const chain: readonly FsEntry[] = !directoryPicker && entry.compact === true
        ? compactChain(entry, path => data[path])
        : [entry] // dsh-lab:picker-every-directory`,
  },
  {
    id: 'picker-no-compact-chain-dependency',
    find: `  }, [data])`,
    replace: `  }, [data, directoryPicker !== undefined])`,
  },
  {
    id: 'picker-no-compact-preload',
    find: `    if (cwd === undefined || visibleRef.current === false)
      return
    loadLevels(compactLoadTargets`,
    replace: `    if (cwd === undefined || visibleRef.current === false || propsRef.current.directoryPicker)
      return
    loadLevels(compactLoadTargets`,
  },
  {
    id: 'picker-no-git-poll',
    find: `  const gitStatus = useGitStatus({ sessionId, cwd }, { visible: visible !== false })`,
    replace: `  const gitStatus = useGitStatus({ sessionId, cwd }, { visible: visible !== false && !directoryPicker })`,
  },
  {
    id: 'picker-no-action-registry',
    find: `    return service?.getFileActions() ?? []
  }, [service, iconsVersion])`,
    replace: `    return directoryPicker ? [] : (service?.getFileActions() ?? [])
  }, [service, iconsVersion, directoryPicker !== undefined])`,
  },
  ...[
    ['rename', `  const commitRename = (path: string, raw: string): void => {`],
    ['mkdir', `  const commitNewFolder = (dir: string, raw: string): void => {`],
    ['create', `  const commitNewFile = (dir: string, raw: string): void => {`],
    ['delete', `  const performDelete = (target: { path: string, isDir: boolean, scope: FsScope }): void => {`],
    ['batch-delete', `  const performBatchDelete = (armed: FsScope): void => {`],
  ].map(([id, anchor]) => ({
    id: `picker-no-mutation-${id}`,
    find: anchor,
    replace: `${anchor}\n    if (propsRef.current.directoryPicker) return // dsh-lab:picker-no-mutation`,
  })),
  {
    id: 'picker-no-inline-creator',
    find: `    const head = newFolder?.dir === dir`,
    replace: `    const head = directoryPicker ? null : newFolder?.dir === dir`,
  },
  {
    id: 'picker-no-inline-rename',
    find: `          if (renaming !== null && (renaming.path === entry.path || chain?.some(link => link.path === renaming.path) === true)) {`,
    replace: `          if (!directoryPicker && renaming !== null && (renaming.path === entry.path || chain?.some(link => link.path === renaming.path) === true)) {`,
  },
  {
    id: 'picker-no-selection-bar',
    find: `          {selected.size > 0 && (`,
    replace: `          {!directoryPicker && selected.size > 0 && (`,
  },
  {
    id: 'picker-no-drop-overlay',
    find: `      {dropOver && dropRect !== null && createPortal(`,
    replace: `      {!directoryPicker && dropOver && dropRect !== null && createPortal(`,
  },
  {
    id: 'picker-no-management-start',
    find: `      <input
        ref={fileInputRef}`,
    replace: `      {!directoryPicker && <>
      <input
        ref={fileInputRef}`,
  },
  {
    id: 'picker-no-management-end',
    find: `        onClose={() => { setConfirmDeleteSelected(null) }}
      />`,
    replace: `        onClose={() => { setConfirmDeleteSelected(null) }}
      />
      </>}`,
  },
  {
    id: 'picker-menu-dispatch-guard',
    find: `          if (target === null)
            return`,
    replace: `          if (target === null || propsRef.current.directoryPicker)
            return`,
  },
  {
    id: 'tree-load-mounted-ref',
    find: `  const generationRef = useRef(0)`,
    replace: `  const generationRef = useRef(0)
  const mountedRef = useRef(true) // dsh-lab:fs-lifetime`,
  },
  {
    id: 'tree-load-mounted-start',
    find: `    if (visibleRef.current === false)
      return
    const force = options?.force === true`,
    replace: `    if (!mountedRef.current || visibleRef.current === false)
      return
    const force = options?.force === true`,
  },
  {
    id: 'tree-load-mounted-answer',
    find: `    })).then((settled) => {
      if (generation !== generationRef.current) {`,
    replace: `    })).then((settled) => {
      if (!mountedRef.current) return // never self-heal a disposed tree
      if (generation !== generationRef.current) {`,
  },
  {
    id: 'tree-load-mounted-cleanup',
    find: `  useEffect(() => () => { generationRef.current += 1 }, [])`,
    replace: `  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false; generationRef.current += 1 }
  }, [])`,
  },
  ...['client/explorer/file-tree.tsx', 'client/explorer/tree-panel.tsx'].map((entry) => ({
    id: `navigation-prop-${entry}`,
    entry,
    find: `  service?: BetterSidebarService`,
    replace: `  /** Optional per-instance navigation handoff; no generic menu acceptance. */
  navigation?: import('../../../../tree-action-navigation.ts').TreeActionNavigation
  service?: BetterSidebarService`,
  })),
  // One refresh control, two readers: the panel's own refresh button also asks the
  // caller to re-read what it decorates (the Agent tree's RPX markers), instead of
  // the caller injecting a second, identically shaped refresh icon beside it.
  {
    id: 'panel-refresh-prop',
    entry: 'client/explorer/tree-panel.tsx',
    find: `  /** Extra control rendered inside the search row, before the built-in icons. */
  toolbarExtra?: ReactNode`,
    replace: `  /** Extra control rendered inside the search row, before the built-in icons. */
  toolbarExtra?: ReactNode
  /** Runs with the built-in refresh, so the caller re-reads its own data too. */
  onRefresh?: () => void`,
  },
  {
    id: 'panel-refresh-destructure',
    entry: 'client/explorer/tree-panel.tsx',
    find: `  const { bodyNotice, directoryPicker } = props // dsh-lab:body-notice`,
    replace: `  const { bodyNotice, directoryPicker } = props // dsh-lab:body-notice
  // dsh-lab:begin refresh-hook
  const { onRefresh } = props
  // dsh-lab:end refresh-hook`,
  },
  {
    id: 'panel-refresh-hook',
    entry: 'client/explorer/tree-panel.tsx',
    find: `          onClick={() => { setRefreshTick(tick => tick + 1) }}`,
    replace: `          onClick={() => { setRefreshTick(tick => tick + 1); onRefresh?.() }} // dsh-lab:refresh-hook`,
  },
  // The picker opens this menu inside a scrolling Modal; without a portal the
  // surface is clipped and painted under the tree rows.
  {
    id: 'panel-sort-menu-portal',
    entry: 'client/explorer/tree-panel.tsx',
    find: `            align="end"
            compact`,
    replace: `            align="end"
            portal // dsh-lab:sort-menu-portal
            compact`,
  },
  // Lint autofixes for code we consume from upstream; keep them as replayable
  // patches so `--check` still reports vendored copies as upstream + patch.
  {
    id: 'lint-use-dir-watch-array-from',
    entry: 'client/explorer/use-dir-watch.ts',
    find: `      for (const dir of [...watching]) {`,
    replace: `      for (const dir of Array.from(watching)) {`,
  },
  {
    id: 'lint-state-evict-sessions-array-from',
    entry: 'client/shell/state.ts',
    find: `    for (const id of [
      ...this.bySession.keys(),
    ]) {`,
    replace: `    for (const id of Array.from(this.bySession.keys())) {`,
  },
  {
    id: 'lint-state-notify-array-from',
    entry: 'client/shell/state.ts',
    find: `    for (const listener of [...this.listeners]) {`,
    replace: `    for (const listener of Array.from(this.listeners)) {`,
  },
  {
    id: 'lint-shell-api-git-payload',
    entry: 'client/shell/api.ts',
    find: `  gitStage: (scope: SessionScope, path?: string, worktree?: string) =>
    call<{ ok: true }>('git.stage', gitPayload(scope, worktree, {
      ...(path !== undefined
        ? { path }
        : {}),
    })),
  gitUnstage: (scope: SessionScope, path?: string, worktree?: string) =>
    call<{ ok: true }>('git.unstage', gitPayload(scope, worktree, {
      ...(path !== undefined
        ? { path }
        : {}),
    })),`,
    replace: `  gitStage: (scope: SessionScope, path?: string, worktree?: string) =>
    call<{ ok: true }>('git.stage', gitPayload(scope, worktree, path !== undefined ? { path } : {})),
  gitUnstage: (scope: SessionScope, path?: string, worktree?: string) =>
    call<{ ok: true }>('git.unstage', gitPayload(scope, worktree, path !== undefined ? { path } : {})),`,
  },
  {
    id: 'lint-controls-arrow-step-parentheses',
    entry: 'client/ui/controls.tsx',
    find: `            const step = event.key === 'ArrowRight' !== rtl`,
    replace: `            const step = (event.key === 'ArrowRight') !== rtl`,
  },
]

/**
 * Every specifier a module pulls in for its VALUE.
 *
 * Both `import … from` and `export … from` count: the explorer's `ui/index.ts`
 * is nothing but re-exports, so treating only imports as edges silently dropped
 * its two modules and the bundle failed with "Module not found".
 */
function valueSpecifiers(source) {
  const out = []
  const pattern = /^(import|export)\s+([\s\S]*?)\s+from\s+'([^']+)'/gm
  for (const match of source.matchAll(pattern)) {
    const clause = match[2].trim()
    if (clause.startsWith('type ')) continue
    out.push(match[3])
  }
  return out
}

async function exists(path) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/**
 * Walk the entry's value-import graph inside the package.
 *
 * The closure is computed rather than hardcoded so an upstream version that
 * pulls in a new sibling module is vendored automatically instead of failing at
 * build time with a missing file.
 */
async function runtimeClosure() {
  const seen = new Set()
  const queue = [...ENTRIES]
  while (queue.length > 0) {
    const rel = queue.pop()
    if (seen.has(rel)) continue
    if (!(await exists(join(packageSrc, rel)))) {
      throw new Error(`sync-better-sidebar-tree: closure member missing: src/${rel}`)
    }
    seen.add(rel)
    const source = await readFile(join(packageSrc, rel), 'utf8')
    for (const specifier of valueSpecifiers(source)) {
      if (!specifier.startsWith('.')) continue
      const joined = posix.normalize(posix.join(posix.dirname(rel), specifier))
      const candidates = [joined, `${joined}.ts`, `${joined}.tsx`]
      for (const candidate of candidates) {
        if (await exists(join(packageSrc, candidate))) {
          queue.push(candidate)
          break
        }
      }
    }
  }
  return [...seen].sort()
}

/**
 * Alpha-line specifier adaptation.
 *
 * Earlier upstream releases (e.g. `0.33.0`) imported Client components from the bare
 * package roots, which is correct on the `0.2.2-rc` Host line. Newer Hosts keep the root as a Client-row stub
 * (`apply` only) and publish the components at `/client`; importing the root there
 * yields `undefined` at runtime. This rewrite is applied to the vendored copy so the
 * tree matches the Host line this checkout targets, and `--check` stays authoritative
 * because the output is regenerated from here rather than edited in place.
 *
 * Keep this list to packages whose root is a stub on the target line.
 */
const ALPHA_CLIENT_ROOTS = [
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-session',
  '@deepseek-ai/dsh-client-ui-workspace',
  '@deepseek-ai/dsh-client-locale',
  '@deepseek-ai/dsh-client-ui-conversation',
]

/** Point bare Client-package specifiers at the `/client` entry the target Host publishes. */
function alphaClientSpecifiers(source) {
  let result = source
  for (const name of ALPHA_CLIENT_ROOTS) {
    result = result.replaceAll(`'${name}'`, `'${name}/client'`)
  }
  return result
}

/**
 * The upstream commit each vendored version was published from.
 *
 * The published package carries no `gitHead`, and the registry metadata has none either, so
 * the version alone cannot be traced back to a commit. These were resolved by shallow-cloning
 * the tag and diffing its `src/` against the installed package: `v0.33.0` and `v0.37.0` match
 * byte for byte apart from build-generated `*.generated.ts`. Add an entry whenever the pin
 * moves.
 */
const UPSTREAM_COMMITS = {
  '0.33.0': '0f4b87c49dc6ae4aef7371be0a78f9d277a7b4e0',
  '0.37.0': 'ede7f7dc2fe9ea822af932f53b7f925e0de3c03d',
}

const HEADER = (rel, version) => {
  const commit = UPSTREAM_COMMITS[version]
  return (
    `// @ts-nocheck — vendored from dsh-better-sidebar ${version} (src/${rel})\n` +
    `// ${commit === undefined ? 'at an unrecorded commit.' : `at commit ${commit} (tag v${version}).`}\n` +
    `// Regenerate with \`node scripts/sync-better-sidebar-tree.mjs\`; CI runs the same\n` +
    `// script with --check, so a manual edit fails instead of drifting. Upstream does\n` +
    `// not satisfy this repo's exactOptionalPropertyTypes, hence the file-level opt-out.\n`
  )
}

function applyPatches(rel, source) {
  let result = source
  for (const patch of PATCHES) {
    if ((patch.entry ?? ENTRY) !== rel) continue
    const occurrences = result.split(patch.find).length - 1
    if (occurrences !== 1) {
      throw new Error(
        `sync-better-sidebar-tree: anchor "${patch.id}" matched ${occurrences} times (expected 1).\n` +
          `Upstream ${ENTRY} changed shape; align the patch by hand and update PATCHES.\n` +
          `Anchor was:\n${patch.find}`,
      )
    }
    result = result.replace(patch.find, patch.replace)
  }
  return result
}

async function build() {
  const manifest = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'))
  const version = manifest.devDependencies?.['dsh-better-sidebar'] ?? 'unknown'
  const files = new Map()
  for (const rel of await runtimeClosure()) {
    const source = await readFile(join(packageSrc, rel), 'utf8')
    // Stylesheets keep their bytes; the class map is compiled by our CSS plugin.
    if (rel.endsWith('.css')) {
      files.set(rel, source)
      continue
    }
    files.set(rel, HEADER(rel, version) + alphaClientSpecifiers(applyPatches(rel, source)))
  }
  return files
}

const check = process.argv.includes('--check')
const files = await build()
await mkdir(outDir, { recursive: true })

const drifted = []
for (const [rel, content] of files) {
  const target = join(outDir, rel)
  let existing = null
  try {
    existing = await readFile(target, 'utf8')
  } catch {
    existing = null
  }
  if (existing === content) continue
  if (check) {
    drifted.push(rel)
    continue
  }
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content)
}

// A file we vendored but upstream no longer ships would linger and still compile.
const stale = []
for await (const rel of walk(outDir)) {
  // `*.module.css.d.ts` is generated by the build's css-module-types step.
  if (rel.endsWith('.module.css.d.ts')) continue
  if (!files.has(rel)) stale.push(rel)
}

if (check && (drifted.length > 0 || stale.length > 0)) {
  console.error(
    `sync-better-sidebar-tree: vendored copy differs from upstream + patch.` +
      (drifted.length > 0 ? `\n  changed upstream: ${drifted.join(', ')}` : '') +
      (stale.length > 0 ? `\n  no longer upstream: ${stale.join(', ')}` : '') +
      `\nRun \`node scripts/sync-better-sidebar-tree.mjs\` and re-apply intended changes as PATCHES entries.`,
  )
  process.exit(1)
}
if (!check) {
  for (const rel of stale) console.log(`sync-better-sidebar-tree: stale (not removed): ${rel}`)
  console.log(`sync-better-sidebar-tree: ${files.size} files vendored`)
} else {
  console.log(`sync-better-sidebar-tree: ${files.size} files match upstream + patch`)
}

async function* walk(root, prefix = '') {
  let entries
  try {
    entries = await readdir(join(root, prefix), { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const rel = prefix === '' ? entry.name : posix.join(prefix, entry.name)
    if (entry.isDirectory()) yield* walk(root, rel)
    else yield rel
  }
}
