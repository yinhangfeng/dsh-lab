/**
 * The outline as a right-sidebar pane body.
 *
 * Data chain: the tab registration hands over the Session id, the Chat view target
 * publishes the message list, `buildOutlineItems` flattens it, and `OutlineManager`
 * owns level/search/bookmark state. The body renders and forwards interaction only.
 *
 * The Chat target only carries the loaded window, so a long Session opens on its
 * newest messages. Scrolling the list to the top asks the Session for one older
 * page — the same history window the transcript pages — which grows the outline
 * upwards instead of leaving the older half of the conversation unreachable.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react'
import {
  TURN_OUTLINE_KEY,
  chatSource,
  readTurnOutline,
  sessionHistory,
  type SessionsLike,
  type TurnOutlineEntryLike,
  type UiConversationLike,
} from './dsh-contract.ts'
import { OutlineManager } from './model/outline-manager.ts'
import { resolveVisibleActiveId } from './model/outline-tree.ts'
import type { OutlineNode } from './model/types.ts'
import { buildOutlineItems } from './outline-source.ts'
import { nextArmed, shouldRequestOlder } from './model/history.ts'
import { ensureElementInView } from './model/scroll-utils.ts'
import {
  computeActiveItemId,
  findChatRoot,
  scrollChatToBottom,
  scrollChatToTop,
  scrollToItem,
  scrollToTurn,
} from './dom-anchor.ts'
import { loadBookmarks, loadExpanded, saveBookmarks, saveExpanded } from './store.ts'
import {
  CheckGlyph,
  CloseGlyph,
  CollapseAllGlyph,
  CopyGlyph,
  ExpandAllGlyph,
  OutlineGlyph,
  OutlineHistoryRow,
  OutlineRow,
  ScrollBottomGlyph,
  ScrollTopGlyph,
  SearchGlyph,
  StarGlyph,
} from './parts.tsx'
import css from './outline.module.css'

/** 没有投影的 Host：读到 undefined，大纲退回只覆盖已加载窗口。 */
const NO_PROJECTION = (): undefined => undefined

export interface OutlineBodyProps {
  /** Session the tab belongs to; absent only while the pane has no binding. */
  readonly sessionId: string | undefined
  /** Whether the pane is showing; hidden panes stop following the reading position. */
  readonly visible: boolean
  /**
   * Resolves the Chat view service at render time. A getter, not a value: the
   * service may register after this tab does, and an absent one just leaves the
   * outline empty instead of blocking registration.
   */
  readonly uiConversation: () => UiConversationLike | undefined
  /**
   * Resolves the Client session service at render time, for the same reason: it
   * is what can extend the loaded window, and without it the outline still
   * renders the window it has, it just cannot page further back.
   */
  readonly sessions: () => SessionsLike | undefined
  /**
   * Reads one Session projection. The Host folds `turnOutline` over the whole
   * log, which is how turns outside the loaded window stay listable; absent on
   * a Host without the projection, and then the outline covers the window only.
   */
  readonly projection?: ((key: string) => unknown) | undefined
  /** Localized copy. */
  readonly t: (key: string, params?: Record<string, unknown>) => string
}

export function OutlineBody(props: OutlineBodyProps) {
  const { sessionId, visible, uiConversation, sessions, projection, t } = props

  // 每个会话一个大纲管理器（书签按会话持久化，展开意图全局）
  const manager = useMemo(() => {
    if (sessionId === undefined) return null
    return new OutlineManager({
      expanded: loadExpanded(),
      bookmarks: loadBookmarks(sessionId),
      onExpandedChange: saveExpanded,
      onBookmarksChange: (ids) => saveBookmarks(sessionId, ids),
    })
  }, [sessionId])

  // Chat view target subscription (rc.5 keeps the message list under `legacy`).
  const source = chatSource(uiConversation(), sessionId)
  const subscribeSession = useCallback((fn: () => void) => source?.subscribe(fn) ?? (() => {}), [source])
  const snapshot = useSyncExternalStore(subscribeSession, () => source?.getSnapshot())

  // 整会话轮次投影：Host 折完整日志，所以窗口外的轮次也能列出来。
  // 每次渲染读同一个 key；值引用只在 Host 推新帧时变，useMemo 因此稳定。
  const rawOutline = (projection ?? NO_PROJECTION)(TURN_OUTLINE_KEY)
  const turns: readonly TurnOutlineEntryLike[] = useMemo(() => readTurnOutline(rawOutline), [rawOutline])

  const items = useMemo(() => (snapshot === undefined ? [] : buildOutlineItems(snapshot, turns)), [snapshot, turns])

  // Subscribe before the first setItems: the manager notifies synchronously, and a
  // listener registered afterwards would miss the only change that fills the list.
  const [, bump] = useReducer((x: number) => x + 1, 0)
  useEffect(() => {
    if (manager === null) return
    const off = manager.subscribe(bump)
    manager.setItems(items)
    return off
  }, [manager, items])
  const state = manager?.getState()

  // 阅读位置追踪（捕获阶段监听 chatRoot，覆盖滚动容器替换；rAF 节流）
  const activeIdRef = useRef<string | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const [, bumpActive] = useReducer((x: number) => x + 1, 0)
  useEffect(() => {
    if (!visible || state === undefined) return
    const root = findChatRoot()
    if (root === null) return
    const flat: OutlineNode[] = []
    const collect = (nodes: readonly OutlineNode[]): void => {
      for (const node of nodes) {
        flat.push(node)
        collect(node.children)
      }
    }
    collect(state.tree)
    const followActive = (id: string | null): void => {
      const list = listRef.current
      if (id === null || list === null) return
      const row = list.querySelector(`[data-dsho-id="${CSS.escape(id)}"]`)
      if (row instanceof HTMLElement) ensureElementInView(row, list)
    }
    let frame = 0
    const update = (): void => {
      frame = 0
      const next = computeActiveItemId(root, flat)
      if (next === activeIdRef.current) return
      activeIdRef.current = next
      const resolved = resolveVisibleActiveId(next, state.tree, state.visible)
      followActive(resolved)
      bumpActive()
    }
    const onScroll = (): void => {
      if (frame !== 0) return
      frame = window.requestAnimationFrame(update)
    }
    update()
    window.document.addEventListener('scroll', onScroll, true)
    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame)
      window.document.removeEventListener('scroll', onScroll, true)
    }
  }, [visible, state])

  // 历史分页：Chat 目标只有已加载的窗口，更早的消息要由 Session 逐页给。
  const history = sessionHistory(sessions(), sessionId)
  const subscribeHistory = useCallback((fn: () => void) => history?.subscribe(fn) ?? (() => {}), [history])
  const historySnapshot = useSyncExternalStore(subscribeHistory, () => history?.getSnapshot())
  const hasMore = historySnapshot?.hasMore === true
  const loadingOlder = historySnapshot?.loadingOlder === true
  // 闸门只在滚动回调之间传递，不参与渲染
  const armedRef = useRef(false)

  const requestOlder = useCallback(() => {
    const pending = history?.loadOlder()
    // 失败由 Session 快照的 historyLoadStatus 表达，这里只避免未处理的拒绝
    if (pending !== undefined) void pending.catch(() => {})
  }, [history])

  const onListScroll = useCallback(() => {
    const list = listRef.current
    if (list === null) return
    armedRef.current = nextArmed(armedRef.current, list.scrollTop)
    if (
      !shouldRequestOlder({
        armed: armedRef.current,
        scrollTop: list.scrollTop,
        hasMore,
        loading: loadingOlder,
        visible,
      })
    )
      return
    // 一次上滑只换一页：下一次要用户重新滑到顶
    armedRef.current = false
    requestOlder()
  }, [hasMore, loadingOlder, visible, requestOlder])

  // 前插补偿交给浏览器的滚动锚定（overflow-anchor，默认开启）：新行落在列表顶部
  // 时视口留在原来那一行上，正文侧分页也用同一机制。这里不再手动测量高度，
  // 也就没有「请求已结束、新行还没渲染」这段需要跟踪的中间态。
  const [query, setQuery] = useState('')
  const [copied, setCopied] = useState(false)
  const copiedTimer = useRef(0)
  const [unlocatable, setUnlocatable] = useState(false)
  const unlocatableTimer = useRef(0)
  useEffect(
    () => () => {
      window.clearTimeout(copiedTimer.current)
      window.clearTimeout(unlocatableTimer.current)
    },
    [],
  )

  const onQueryChange = useCallback(
    (value: string) => {
      setQuery(value)
      manager?.setSearchQuery(value)
    },
    [manager],
  )

  const flashUnlocatable = useCallback(() => {
    setUnlocatable(true)
    window.clearTimeout(unlocatableTimer.current)
    unlocatableTimer.current = window.setTimeout(() => setUnlocatable(false), 2000)
  }, [])

  /**
   * 翻到窗口之外的一轮再定位。
   *
   * 顺序与正文的轮次跳转一致：先把历史翻到该轮的 `turn/start` seq，再滚到它。
   * 翻页期间 `loadingOlder` 为真，列表顶部那一行会显示正在加载；翻完之后该轮已经在
   * 窗口里，占位行会被真正加载出来的行取代（id 按轮次生成，所以收藏和展开不跳位）。
   */
  const jumpToTurn = useCallback(
    async (turn: number) => {
      const entry = turns.find((candidate) => candidate.turn === turn)
      const loaded = findChatRoot()
      // 已经在窗口里：直接滚，不必再翻页。
      if (loaded !== null && scrollToTurn(loaded, turn)) return
      if (entry === undefined || history?.loadThrough === undefined) {
        flashUnlocatable()
        return
      }
      try {
        await history.loadThrough(entry.seq)
      } catch {
        flashUnlocatable()
        return
      }
      // 新的一页要等 React 提交后才在 DOM 里；给几帧时间再定位。
      for (let attempt = 0; attempt < 20; attempt++) {
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
        const root = findChatRoot()
        if (root !== null && scrollToTurn(root, turn)) return
      }
      flashUnlocatable()
    },
    [turns, history, flashUnlocatable],
  )

  const onRowActivate = useCallback(
    (node: OutlineNode) => {
      if (node.unloaded === true && node.turn !== undefined) {
        void jumpToTurn(node.turn)
        return
      }
      const root = findChatRoot()
      if (root === null || !scrollToItem(root, node)) {
        flashUnlocatable()
        return
      }
      manager?.revealNode(node.index)
    },
    [manager, jumpToTurn, flashUnlocatable],
  )

  const onCopy = useCallback(async () => {
    if (state === undefined) return
    const lines: string[] = []
    const walk = (nodes: readonly OutlineNode[], depth: number): void => {
      for (const node of nodes) {
        const indent = '  '.repeat(depth)
        lines.push(
          node.isUserQuery === true ? `${indent}- ${node.text}` : `${indent}${'#'.repeat(node.level)} ${node.text}`,
        )
        walk(node.children, depth + 1)
      }
    }
    walk(state.tree, 0)
    try {
      await window.navigator.clipboard.writeText(lines.join('\n'))
      setCopied(true)
      window.clearTimeout(copiedTimer.current)
      copiedTimer.current = window.setTimeout(() => setCopied(false), 2000)
    } catch {
      setCopied(false)
    }
  }, [state])

  if (sessionId === undefined) {
    return (
      <div className={css.empty}>
        <span className={css.emptyGlyph}>
          <OutlineGlyph />
        </span>
        <div>{t('empty')}</div>
        <div className={css.emptyHint}>{t('emptyHint')}</div>
      </div>
    )
  }

  return (
    <div className={css.body} role="region" aria-label={t('title')}>
      <div className={css.toolbar}>
        <button
          type="button"
          className={css.iconBtn}
          title={state?.isAllExpanded === true ? t('action.collapseAll') : t('action.expandAll')}
          aria-label={state?.isAllExpanded === true ? t('action.collapseAll') : t('action.expandAll')}
          onClick={() => (state?.isAllExpanded === true ? manager?.collapseAll() : manager?.expandAll())}
        >
          {state?.isAllExpanded === true ? <CollapseAllGlyph /> : <ExpandAllGlyph />}
        </button>
        <button
          type="button"
          className={state?.bookmarkMode === true ? `${css.iconBtn} ${css.iconBtnActive}` : css.iconBtn}
          title={t('action.bookmarkMode')}
          aria-label={t('action.bookmarkMode')}
          aria-pressed={state?.bookmarkMode ?? false}
          onClick={() => manager?.setBookmarkMode(state?.bookmarkMode !== true)}
        >
          <StarGlyph />
        </button>
        <button
          type="button"
          className={copied ? `${css.iconBtn} ${css.iconBtnCopied}` : css.iconBtn}
          title={copied ? t('action.copied') : t('action.copy')}
          aria-label={copied ? t('action.copied') : t('action.copy')}
          onClick={() => void onCopy()}
        >
          {copied ? <CheckGlyph /> : <CopyGlyph />}
        </button>
        <div className={css.searchBox}>
          <span className={css.searchIcon}>
            <SearchGlyph />
          </span>
          <input
            className={css.search}
            type="search"
            value={query}
            placeholder={t('search.placeholder')}
            aria-label={t('search.placeholder')}
            onChange={(event) => onQueryChange(event.target.value)}
          />
          {query === '' ? null : (
            <button
              type="button"
              className={css.searchClear}
              title={t('search.clear')}
              aria-label={t('search.clear')}
              onClick={() => onQueryChange('')}
            >
              <CloseGlyph />
            </button>
          )}
        </div>
      </div>

      <div className={css.list} ref={listRef} data-dsho-list="" onScroll={onListScroll}>
        {hasMore || loadingOlder ? (
          <OutlineHistoryRow
            loading={loadingOlder}
            t={t}
            onClick={() => {
              // 手动入口也算一次请求：闸门复位，免得紧接着的滚动又发一页
              armedRef.current = false
              requestOlder()
            }}
          />
        ) : null}
        {state === undefined || state.visible.length === 0 ? (
          <div className={css.empty}>
            <span className={css.emptyGlyph}>
              <OutlineGlyph />
            </span>
            <div>{t('empty')}</div>
            <div className={css.emptyHint}>{t('emptyHint')}</div>
          </div>
        ) : (
          state.visible.map((node) => (
            <OutlineRow
              key={node.id}
              node={node}
              active={node.id === activeIdRef.current}
              expandLevel={state.expandLevel}
              t={t}
              query={query}
              onClick={() => onRowActivate(node)}
              onToggle={() => manager?.toggleNode(node.index)}
              onBookmark={() => manager?.toggleBookmark(node.index)}
            />
          ))
        )}
      </div>

      <div className={css.footer}>
        <button
          type="button"
          className={css.footBtn}
          title={t('action.scrollTop')}
          aria-label={t('action.scrollTop')}
          onClick={() => {
            const root = findChatRoot()
            if (root !== null) scrollChatToTop(root)
          }}
        >
          <ScrollTopGlyph />
          <span>{t('action.scrollTop')}</span>
        </button>
        <button
          type="button"
          className={css.footBtn}
          title={t('action.scrollBottom')}
          aria-label={t('action.scrollBottom')}
          onClick={() => {
            const root = findChatRoot()
            if (root !== null) scrollChatToBottom(root)
          }}
        >
          <ScrollBottomGlyph />
          <span>{t('action.scrollBottom')}</span>
        </button>
      </div>

      {unlocatable ? (
        <div className={css.toast} role="status">
          {t('action.unlocatable')}
        </div>
      ) : null}
    </div>
  )
}
