/**
 * Quick commands: the saved-command library and its control surface.
 *
 * A command either injects a prompt or runs a shell action the Host already admitted;
 * no route here authorizes a path.
 */
import * as React from 'react'
import { element as h } from './element.ts'
import css from './Menu.module.css'
import {
  Button,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconFolderCloseRegular,
  MenuSurface,
  Modal,
  Tag,
  Tooltip,
  focusWithoutRing,
  useAnchoredMaxHeight,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DEFAULT_FAILURE_HINT, DEFAULT_SUCCESS_HINT, type QuickCommand } from '../quick-commands/types.js'
import type { LocaleKey, Translate } from './locale.ts'
import { validPath } from './directory-validation.ts'
import { currentDirectorySummary } from './markers.ts'
import { hostUrl, useDirectorySummary } from './directory-store.ts'
import { aggregateRecentDirectories, pathKey, relativeWorkspacePath } from './directory-model.ts'
import triggerCss from './composer-trigger.module.css'
import { record } from './directory-validation.ts'

/**
 * Design cap on the floating panel's height, matching the Host's popupSelect
 * shell family; the runtime clamp shrinks it to the space above the composer.
 */
const MAX_PANEL_HEIGHT = 320

/**
 * Where a shell command should run: the Agent's own directory once it moved there,
 * otherwise the newest checkout this Session worked in. The workspace root is the
 * container of repositories, never the default target of a repo command.
 */
export function defaultRunDirectory(
  tracked: string | undefined,
  workspaceRoot: string | undefined,
  recent: readonly { path: string }[],
): string | undefined {
  const key = pathKey(tracked)
  if (key !== undefined && key !== pathKey(workspaceRoot)) return tracked
  return recent[0]?.path ?? tracked
}

/** Display spelling for a directory row: workspace-relative when it is inside it. */
export function displayDirectory(path: string, workspaceRoot: string | undefined): string {
  const relative = relativeWorkspacePath(path, workspaceRoot)
  // The root itself has no relative spelling; "." would read like a file path.
  return relative === '' || relative === '.' ? path : relative
}

export interface LibraryValue {
  status: 'loading' | 'ready' | 'invalid' | 'stale' | 'failed'
  commands: QuickCommand[]
}
export interface CommandLibrary {
  getSnapshot(): LibraryValue
  subscribe(listener: () => void): () => void
  refresh(): Promise<void>
  dispose(): void
}
export interface CommandReply {
  rejected?: string
  result?: { status: string }
}
export interface CommandResponse {
  ok: boolean
  json(): Promise<unknown>
}
export type CommandFetch = (url: string, init: RequestInit) => Promise<CommandResponse>
/** The subset of one Host directory level the run-directory browser reads. */
export interface QuickDirectoryListing {
  path: string
  crumbs: Array<{ name: string; path: string }>
  entries: Array<{ name: string; path: string; hidden: boolean }>
}
/**
 * Result of putting a prompt into the draft. `busy` means the composer's submit
 * plane is not accepting edits yet; `unavailable` means the editor refused the
 * insert because the draft moved between the capture and the edit.
 */
export type FillOutcome = 'filled' | 'busy' | 'unavailable'
/**
 * The composer-side half of a prompt command, supplied by the registration that
 * holds the Session's input actions. The panel never reaches into the editor
 * itself: it hands over the body and reports what came back.
 */
export interface FillAction {
  /** Whether the composer accepts edits right now (`phase === 'plain'`). */
  readonly ready: boolean
  /** Insert like a paste: caret position when collapsed, the selection when not. */
  run(text: string): FillOutcome
}
export interface QuickProps {
  t: Translate
  library: CommandLibrary
  directoryStore: DirectoryStore
  summaryStore?: DirectorySummaryStore | undefined
  /** One Host directory level; absent when the Host exposes no browsing backend. */
  listDirectories?: ((path?: string) => Promise<QuickDirectoryListing>) | undefined
  /** Absent when the occurrence exposes no input actions, which hides the fill action. */
  fill?: FillAction | undefined
  /**
   * The composer sits behind a software keyboard here. Opening the panel then parks
   * focus on the card, so no text surface keeps the keyboard up over the list.
   */
  phone?: boolean | undefined
  sessionId: string
  visible: boolean
}
export interface QuickManagerProps {
  open: boolean
  onClose(): void
  t: Translate
  library: CommandLibrary
  value: LibraryValue
}
export interface CommandDraft {
  id: string
  kind: QuickCommand['kind']
  title: string
  body: string
  tags: string
  successHint: string
  failureHint: string
}

import type { DirectoryStore, DirectorySummaryStore } from './directory-types.ts'

export const COMMAND_ROUTES = [
  'dev-kit/api/commands',
  'dev-kit/api/commands/save',
  'dev-kit/api/commands/delete',
  'dev-kit/api/commands/run',
  'dev-kit/api/commands/send',
]
export const COMMAND_LIMITS = { title: 80, body: 8192, tags: 12, tag: 32, hint: 500, commands: 500 }
export function validCommandItem(value: unknown): value is QuickCommand {
  if (!record(value)) return false
  const { id, kind, title, body, tags, successHint, failureHint, uses, createdAt, updatedAt } = value
  return (
    typeof id === 'string' &&
    /^[A-Za-z0-9_-]{8,64}$/.test(id) &&
    (kind === 'prompt' || kind === 'shell') &&
    typeof title === 'string' &&
    title.length > 0 &&
    title.length <= COMMAND_LIMITS.title &&
    typeof body === 'string' &&
    body.length > 0 &&
    body.length <= COMMAND_LIMITS.body &&
    Array.isArray(tags) &&
    tags.length <= COMMAND_LIMITS.tags &&
    tags.every((tag) => typeof tag === 'string' && tag.length > 0 && tag.length <= COMMAND_LIMITS.tag) &&
    (successHint === undefined || (typeof successHint === 'string' && successHint.length <= COMMAND_LIMITS.hint)) &&
    (failureHint === undefined || (typeof failureHint === 'string' && failureHint.length <= COMMAND_LIMITS.hint)) &&
    typeof uses === 'number' &&
    Number.isSafeInteger(uses) &&
    uses >= 0 &&
    typeof createdAt === 'number' &&
    typeof updatedAt === 'number' &&
    Number.isFinite(createdAt) &&
    Number.isFinite(updatedAt)
  )
}
export function readCommandLibrary(value: unknown): QuickCommand[] | undefined {
  const list = record(value) && Array.isArray(value.commands) ? value.commands : undefined
  if (!list || list.length > COMMAND_LIMITS.commands || !list.every(validCommandItem)) return undefined
  return list
}
/** One shared library reader; a failed refresh keeps the last good list visible. */
export function createCommandLibrary(routeUrl: () => string, fetchImpl: CommandFetch): CommandLibrary {
  let value: LibraryValue = Object.freeze({ status: 'loading', commands: [] }),
    inflight: Promise<void> | undefined
  const listeners = new Set<() => void>()
  const publish = (next: LibraryValue) => {
    value = Object.freeze(next)
    for (const listener of listeners) listener()
  }
  const refresh = () => {
    if (inflight) return inflight
    inflight = (async () => {
      try {
        const response = await fetchImpl(routeUrl(), {
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
        })
        if (!response.ok) throw new Error('http')
        const commands = readCommandLibrary(await response.json())
        publish(commands ? { status: 'ready', commands } : { status: 'invalid', commands: [] })
      } catch {
        publish({ status: value.status === 'ready' ? 'stale' : 'failed', commands: value.commands })
      } finally {
        inflight = undefined
      }
    })()
    return inflight
  }
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    refresh,
    dispose() {
      listeners.clear()
    },
  }
}
export async function postCommand(
  fetchImpl: CommandFetch,
  url: string,
  payload: unknown,
): Promise<{ ok: boolean; data: CommandReply | undefined }> {
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const raw: unknown = await response.json().catch(() => undefined)
    if (!record(raw) || (raw.rejected !== undefined && typeof raw.rejected !== 'string'))
      return { ok: response.ok, data: undefined }
    const data: CommandReply = {}
    if (typeof raw.rejected === 'string') data.rejected = raw.rejected
    if (record(raw.result) && typeof raw.result.status === 'string') data.result = { status: raw.result.status }
    return { ok: response.ok, data }
  } catch {
    return { ok: false, data: undefined }
  }
}
export function rejectionText(reason: string, t: Translate): string {
  const keys: Partial<Record<string, LocaleKey>> = {
    'no-agent': 'quickNoAgent',
    'directory-required': 'quickDirectoryRequired',
    'directory-not-admitted': 'quickDirectoryNotAdmitted',
    'directory-missing': 'quickDirectoryMissing',
    'not-a-git-repository': 'quickNotGit',
    busy: 'quickBusy',
    'not-a-command': 'quickRejected',
    'invalid-request': 'quickRejected',
    'not-found': 'quickRejected',
  }
  return t(keys[reason] ?? 'quickRejected')
}
export interface QuickPanelValue {
  open: boolean
  sessionId: string | undefined
}
export interface QuickPanelState {
  subscribe(fn: () => void): () => void
  getSnapshot(): QuickPanelValue
  toggle(sessionId: string): void
  close(): void
  dispose(): void
}
export interface QuickButtonProps {
  t: Translate
  panelState: QuickPanelState
  sessionId: string
}
export interface QuickPanelProps extends QuickProps {
  panelState: QuickPanelState
}

/** One open panel per session, shared by the composer button and the dock entry. */
export function createQuickPanelState(): QuickPanelState {
  let value: QuickPanelValue = Object.freeze({ open: false, sessionId: undefined })
  const listeners = new Set<() => void>()
  const publish = (next: QuickPanelValue) => {
    value = Object.freeze(next)
    for (const listener of listeners) listener()
  }
  return {
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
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

/** Composer tool-row button: only toggles the docked panel, never sends or runs. */
export function QuickCommandButton({ t, panelState, sessionId }: QuickButtonProps) {
  const value = React.useSyncExternalStore(panelState.subscribe, panelState.getSnapshot)
  const open = value.open && value.sessionId === sessionId
  return h(
    Tooltip,
    { portal: true, label: t('quickTitle'), side: 'top', delayMs: 500 },
    h(Button, {
      variant: 'ghost',
      size: 'sm',
      className: triggerCss.trigger,
      icon: h(CommandGlyph),
      title: t('quickTitle'),
      'aria-label': t('quickTitle'),
      'aria-expanded': open,
      // The panel's outside-press dismissal exempts its own trigger.
      'data-quick-trigger': '',
      onClick: () => panelState.toggle(sessionId),
    }),
  )
}

export function QuickCommandPanel({
  t,
  library,
  directoryStore,
  summaryStore,
  listDirectories,
  fill,
  phone,
  panelState,
  sessionId,
  visible,
}: QuickPanelProps) {
  const panel = React.useSyncExternalStore(panelState.subscribe, panelState.getSnapshot)
  const open = panel.open && panel.sessionId === sessionId
  const value = React.useSyncExternalStore(
    React.useCallback((listener) => library.subscribe(listener), [library]),
    React.useCallback(() => library.getSnapshot(), [library]),
  )
  const directory = useDirectorySummary(summaryStore, sessionId, visible)
  // Legacy consumers may borrow an already-published cache, but never retain details for this control.
  const cached = !summaryStore && visible ? directoryStore.getSnapshot(sessionId) : undefined
  const [query, setQuery] = React.useState('')
  const [confirming, setConfirming] = React.useState<QuickCommand | null>(null)
  const [notice, setNotice] = React.useState<{ ok: boolean; text: string } | null>(null)
  const [managing, setManaging] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  // A user pick wins over the default for this panel session only.
  const [pickedCwd, setPickedCwd] = React.useState<string | null>(null)
  const [browsing, setBrowsing] = React.useState(false)
  // The lightweight summary carries the recent checkouts; the legacy cached snapshot
  // derives the same rows, so both paths default to the same directory.
  const summary = summaryStore && directory.status === 'ready' ? directory.summary : undefined
  const recent: readonly { path: string }[] = summary
    ? (summary.recent ?? [])
    : cached?.status === 'ready'
      ? aggregateRecentDirectories(cached.snapshot, { workspaceOnly: false })
      : []
  const workspaceRoot = summary?.workspaceRoot ?? undefined
  const cwd = summary
    ? defaultRunDirectory(
        summary && validPath(summary.currentCwd) ? summary.currentCwd : undefined,
        workspaceRoot,
        recent,
      )
    : cached?.status === 'ready' && cached.snapshot
      ? defaultRunDirectory(
          currentDirectorySummary(cached.snapshot)?.path,
          cached.snapshot.workspaceRoot ?? undefined,
          recent,
        )
      : undefined
  const runCwd = pickedCwd ?? cwd
  const life = React.useRef({ active: true, sessionId, visible, epoch: 0 })
  life.current.sessionId = sessionId
  life.current.visible = visible
  React.useEffect(() => {
    life.current.active = true
    return () => {
      life.current.active = false
    }
  }, [])
  React.useEffect(() => {
    ++life.current.epoch
    setBusy(false)
    setNotice(null)
    setConfirming(null)
    setPickedCwd(null)
    setBrowsing(false)
    panelState.close()
  }, [sessionId, visible, panelState])
  React.useEffect(() => {
    if (open || managing) void library.refresh()
  }, [open, managing, library])
  // A result notice belongs to the panel that produced it: reopening never greets
  // the user with the previous command's outcome.
  React.useEffect(() => {
    if (open) setNotice(null)
  }, [open])
  const close = React.useCallback(() => {
    setConfirming(null)
    panelState.close()
  }, [panelState])
  const panelRef = React.useRef<HTMLDivElement>(null)
  const panelMaxHeight = useAnchoredMaxHeight(panelRef, MAX_PANEL_HEIGHT, open)
  // A phone keeps the draft focused after a toolbar press (Safari does not focus the
  // pressed button), so the software keyboard stays up and covers the list while the
  // panel's own search field reads as the live target. Park focus on the card the way
  // the Host's own menus do: the keyboard closes and nothing accepts text until the
  // user asks for it. A layout effect wins over any focus the mount itself produced.
  React.useLayoutEffect(() => {
    if (!open || phone !== true) return
    const panel = panelRef.current
    if (panel !== null) focusWithoutRing(panel, { preventScroll: true })
  }, [open, phone])
  // Floating-overlay posture (the Host's popupSelect shell): the card hangs off
  // the composer card's top edge, so a press anywhere outside it dismisses. The
  // toggle button is exempt — its own click closes the panel it opened.
  React.useEffect(() => {
    // While a nested surface (directory menu or browser) is open it owns outside
    // presses and Escape; the panel itself only dismisses on its own.
    if (!open || browsing) return
    const onPointerDown = (event: PointerEvent): void => {
      const panel = panelRef.current
      if (panel === null || !(event.target instanceof Node)) return
      if (panel.contains(event.target)) return
      if (event.target instanceof Element && event.target.closest('[data-quick-trigger]') !== null) return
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
  }, [open, browsing, close])
  const send = async (command: QuickCommand): Promise<void> => {
    const owner = sessionId,
      epoch = life.current.epoch
    setBusy(true)
    const { ok, data } = await postCommand(window.fetch, hostUrl('dev-kit/api/commands/send'), {
      sessionId,
      commandId: command.id,
    })
    if (
      !life.current.active ||
      !life.current.visible ||
      life.current.sessionId !== owner ||
      life.current.epoch !== epoch
    )
      return
    setBusy(false)
    if (!ok) {
      setNotice({ ok: false, text: t('quickRejected') })
      return
    }
    if (data && data.rejected) {
      setNotice({ ok: false, text: rejectionText(data.rejected, t) })
      return
    }
    setNotice({ ok: true, text: t('quickSent') })
    close()
    void library.refresh()
  }
  /**
   * Put a prompt into the composer draft. The draft keeps its own content: the
   * registration inserts at the caret (or over the selection), so filling twice
   * appends instead of destroying earlier text or its reference chips.
   */
  const fillPrompt = (command: QuickCommand): void => {
    if (fill === undefined) return
    const outcome = fill.run(command.body)
    if (outcome === 'filled') {
      close()
      return
    }
    setNotice({ ok: false, text: t(outcome === 'busy' ? 'quickFillBusy' : 'quickFillUnavailable') })
  }
  const run = async (command: QuickCommand): Promise<void> => {
    const owner = sessionId,
      epoch = life.current.epoch
    if (!runCwd) {
      setNotice({ ok: false, text: t('quickDirectoryRequired') })
      return
    }
    setBusy(true)
    const { ok, data } = await postCommand(window.fetch, hostUrl('dev-kit/api/commands/run'), {
      sessionId,
      commandId: command.id,
      directory: runCwd,
    })
    if (
      !life.current.active ||
      !life.current.visible ||
      life.current.sessionId !== owner ||
      life.current.epoch !== epoch
    )
      return
    setBusy(false)
    if (!ok || !data) {
      setNotice({ ok: false, text: t('quickRejected') })
      return
    }
    if (data.rejected) {
      setNotice({ ok: false, text: rejectionText(data.rejected, t) })
      return
    }
    const status = data.result?.status
    setNotice({
      ok: status === 'success',
      text: t(status === 'success' ? 'quickSuccess' : 'quickFailed'),
    })
    setConfirming(null)
    void library.refresh()
  }
  const needle = query.trim().toLowerCase()
  const commands = value.commands.filter(
    (command) =>
      needle === '' ||
      command.title.toLowerCase().includes(needle) ||
      command.tags.some((tag) => tag.toLowerCase().includes(needle)),
  )
  const rows = commands.map((command) =>
    h(
      'div',
      { key: command.id, className: css.quickRow },
      // The row body is inert on purpose: only the explicit action runs the
      // command, so a stray click while reading the list cannot send or execute.
      h(
        'div',
        { className: css.quickMain, title: command.body },
        h('span', { className: css.launchText }, command.title),
        h(
          Tag,
          { tone: command.kind === 'shell' ? 'info' : 'quiet' },
          t(command.kind === 'shell' ? 'quickShell' : 'quickPrompt'),
        ),
      ),
      h(
        'div',
        { className: css.quickActions },
        // Fill comes first because it is the non-destructive half: it leaves the
        // existing draft and its reference chips in place.
        command.kind === 'prompt' && fill !== undefined
          ? h(
              Button,
              {
                key: 'fill',
                variant: 'ghost',
                size: 'sm',
                role: 'menuitem',
                className: css.launchAction,
                disabled: busy || !fill.ready,
                'aria-label': t('quickFill'),
                title: fill.ready ? t('quickFill') : t('quickFillBusy'),
                onClick: () => fillPrompt(command),
              },
              t('quickFill'),
            )
          : null,
        h(
          Button,
          {
            key: 'act',
            variant: 'ghost',
            size: 'sm',
            role: 'menuitem',
            className: css.launchAction,
            disabled: busy,
            'aria-label': t(command.kind === 'prompt' ? 'quickSend' : 'quickRun'),
            title: t(command.kind === 'prompt' ? 'quickSend' : 'quickRun'),
            onClick: () => {
              if (command.kind === 'prompt') void send(command)
              else setConfirming(command)
            },
          },
          t(command.kind === 'prompt' ? 'quickSend' : 'quickRun'),
        ),
      ),
    ),
  )
  const confirmRow =
    confirming === null
      ? null
      : h(
          'div',
          { key: 'confirm', className: css.quickForm },
          h('strong', null, t('quickConfirmTitle')),
          h('span', { className: css.quickHint }, t('quickConfirmBody')),
          h(
            'div',
            { key: 'directory', className: css.quickDirRow },
            h('span', { className: css.quickDirLabel }, t('quickDirectory')),
            h(
              Button,
              {
                variant: 'ghost',
                size: 'sm',
                title: runCwd ?? t('quickDirectoryRequired'),
                'aria-haspopup': 'dialog',
                'aria-expanded': browsing,
                onClick: () => setBrowsing(true),
              },
              runCwd ? displayDirectory(runCwd, workspaceRoot) : t('quickDirectoryRequired'),
              h(
                'span',
                { className: css.quickDirChevron, 'aria-hidden': true },
                h(IconChevronDownOutlineRegular, { size: 12 }),
              ),
            ),
          ),
          h('code', { className: css.quickHint }, confirming.body),
          h(
            'div',
            { className: css.quickActions },
            h(
              Button,
              { variant: 'primary', size: 'sm', disabled: busy, onClick: () => void run(confirming) },
              t('quickConfirm'),
            ),
            h(Button, { variant: 'ghost', size: 'sm', onClick: () => setConfirming(null) }, t('quickCancel')),
          ),
        )
  const content =
    confirming !== null
      ? [confirmRow]
      : [
          h(
            'div',
            { key: 'search', className: css.quickSearch },
            h('input', {
              className: css.quickInput,
              type: 'search',
              value: query,
              placeholder: t('quickSearch'),
              'aria-label': t('quickSearch'),
              onChange: (event) => setQuery(event.target.value),
            }),
          ),
          rows.length
            ? h('div', { key: 'list', className: css.quickList }, rows)
            : h('div', { key: 'empty', className: css.quickHint }, t('quickEmpty')),
          notice
            ? h(
                'div',
                {
                  key: 'notice',
                  className: `${css.quickHint} ${notice.ok ? css.quickOk : css.quickBad}`,
                  role: 'status',
                },
                notice.text,
              )
            : null,
          h(
            'div',
            { key: 'manage', className: css.quickFooter },
            h(
              Button,
              {
                variant: 'ghost',
                size: 'sm',
                onClick: () => {
                  setManaging(true)
                  panelState.close()
                },
              },
              t('quickManage'),
            ),
          ),
        ]
  if (!open && !managing) return null
  // Floating card above the composer: the overlay anchor is the input card's own
  // top edge, so the panel reads as that card's popup instead of a page-wide strip.
  const panelCard = open
    ? h(
        MenuSurface,
        {
          key: 'panel',
          ref: panelRef,
          className: css.quickPanel,
          style: { maxHeight: panelMaxHeight },
          role: 'region',
          // The phone keyboard parks focus here instead of on the search field.
          tabIndex: -1,
          'aria-label': t('quickTitle'),
        },
        content,
      )
    : null
  return [
    panelCard,
    h(QuickCommandManager, { key: 'manager', open: managing, onClose: () => setManaging(false), t, library, value }),
    h(QuickDirectoryBrowser, {
      key: 'browser',
      open: browsing,
      start: runCwd,
      recent,
      workspaceRoot,
      t,
      list: listDirectories,
      onPick: setPickedCwd,
      onClose: () => setBrowsing(false),
    }),
  ]
}
export interface QuickDirectoryBrowserProps {
  open: boolean
  start: string | undefined
  /** Newest-first checkouts already observed, offered above the browse levels. */
  recent: readonly { path: string }[]
  workspaceRoot: string | undefined
  t: Translate
  /** Absent when the Host exposes no browsing backend; only the recent half is offered. */
  list?: ((path?: string) => Promise<QuickDirectoryListing>) | undefined
  onPick(path: string): void
  onClose(): void
}

/**
 * One-level browser over the Host's own directory listing. The recent list covers the
 * usual targets; this reaches any other directory without inventing a path the Host
 * never reported.
 */
export function QuickDirectoryBrowser({
  open,
  start,
  recent,
  workspaceRoot,
  t,
  list,
  onPick,
  onClose,
}: QuickDirectoryBrowserProps) {
  const [listing, setListing] = React.useState<QuickDirectoryListing | null>(null)
  const [failed, setFailed] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const epoch = React.useRef(0)
  const go = React.useCallback(
    async (path?: string): Promise<void> => {
      if (list === undefined) return
      const mine = ++epoch.current
      setLoading(true)
      setFailed(false)
      try {
        const next = await list(path)
        if (epoch.current === mine) setListing(next)
      } catch {
        if (epoch.current === mine) setFailed(true)
      } finally {
        if (epoch.current === mine) setLoading(false)
      }
    },
    [list],
  )
  React.useEffect(() => {
    if (!open || list === undefined) {
      ++epoch.current
      setListing(null)
      setFailed(false)
      setLoading(false)
      return
    }
    void go(start)
  }, [open, start, go, list])
  const entries = (listing?.entries ?? []).filter((entry) => !entry.hidden)
  return h(Modal, { open, onClose, title: t('quickBrowseTitle'), headless: true, className: css.directoryDialog }, [
    h(
      'div',
      { key: 'heading', className: css.dialogHeading },
      h('h2', null, t('quickBrowseTitle')),
      h(Button, {
        variant: 'ghost',
        size: 'sm',
        className: css.launchAction,
        'aria-label': t('close'),
        title: t('close'),
        icon: h(IconCloseOutlineRegular, { size: 14 }),
        onClick: onClose,
      }),
    ),
    h(
      'div',
      { key: 'body', className: css.quickBrowseBody },
      recent.length
        ? h(
            'div',
            { key: 'recent', className: css.quickSection },
            h('div', { className: css.quickSectionLabel }, t('quickRecent')),
            ...recent.map((row) =>
              h(
                'button',
                {
                  key: row.path,
                  type: 'button',
                  className: css.quickDirItem,
                  title: row.path,
                  onClick: () => {
                    onPick(row.path)
                    onClose()
                  },
                },
                h('span', { className: css.quickDirItemIcon }, h(IconFolderCloseRegular, { size: 16 })),
                h('span', { className: css.quickDirItemName }, displayDirectory(row.path, workspaceRoot)),
              ),
            ),
          )
        : null,
      list === undefined
        ? recent.length
          ? null
          : h('div', { key: 'none', className: css.quickHint }, t('quickNoDirectory'))
        : h(
            'div',
            { key: 'browse', className: css.quickSection },
            h('div', { className: css.quickSectionLabel }, t('quickBrowseLabel')),
            h(
              'div',
              { key: 'crumbs', className: css.quickCrumbs },
              ...(listing?.crumbs ?? []).flatMap((crumb, index) => [
                ...(index === 0
                  ? []
                  : [
                      h(
                        'span',
                        { key: `${crumb.path}:sep`, className: css.quickCrumbChevron, 'aria-hidden': true },
                        h(IconChevronRightOutlineRegular, { size: 12 }),
                      ),
                    ]),
                h(
                  'button',
                  { key: crumb.path, type: 'button', className: css.quickCrumb, onClick: () => void go(crumb.path) },
                  crumb.name,
                ),
              ]),
            ),
            failed
              ? h('div', { key: 'error', className: css.quickHint, role: 'alert' }, t('quickBrowseFailed'))
              : listing === null && loading
                ? h('div', { key: 'loading', className: css.quickHint }, t('quickBrowseLoading'))
                : entries.length === 0
                  ? h('div', { key: 'empty', className: css.quickHint }, t('quickBrowseEmpty'))
                  : h(
                      'div',
                      { key: 'list', className: css.quickDirList },
                      ...entries.map((entry) =>
                        h(
                          'button',
                          {
                            key: entry.path,
                            type: 'button',
                            className: css.quickDirItem,
                            title: entry.path,
                            onClick: () => void go(entry.path),
                          },
                          h('span', { className: css.quickDirItemIcon }, h(IconFolderCloseRegular, { size: 16 })),
                          h('span', { className: css.quickDirItemName }, entry.name),
                          h(
                            'span',
                            { className: css.quickDirItemChevron, 'aria-hidden': true },
                            h(IconChevronRightOutlineRegular, { size: 12 }),
                          ),
                        ),
                      ),
                    ),
          ),
    ),
    h(
      'div',
      { key: 'actions', className: css.quickBrowseActions },
      list === undefined
        ? null
        : h(
            Button,
            {
              variant: 'primary',
              size: 'sm',
              disabled: listing === null,
              onClick: () => {
                if (listing !== null) onPick(listing.path)
                onClose()
              },
            },
            t('quickBrowsePick'),
          ),
      h(Button, { variant: 'ghost', size: 'sm', onClick: onClose }, t('quickCancel')),
    ),
  ])
}
export function QuickCommandManager({ open, onClose, t, library, value }: QuickManagerProps) {
  const [draft, setDraft] = React.useState<CommandDraft | null>(null)
  const [error, setError] = React.useState('')
  const startNew = () => {
    setError('')
    setDraft({ id: newCommandId(), kind: 'prompt', title: '', body: '', tags: '', successHint: '', failureHint: '' })
  }
  const startEdit = (command: QuickCommand) => {
    setError('')
    setDraft({
      id: command.id,
      kind: command.kind,
      title: command.title,
      body: command.body,
      tags: command.tags.join(', '),
      successHint: command.successHint ?? '',
      failureHint: command.failureHint ?? '',
    })
  }
  const save = async () => {
    if (!draft) return
    const title = draft.title.trim(),
      body = draft.body
    if (title === '' || body.trim() === '') {
      setError(t('quickRequired'))
      return
    }
    const tags = draft.tags
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean)
      .slice(0, COMMAND_LIMITS.tags)
    const now = Date.now(),
      existing = value.commands.find((command) => command.id === draft.id)
    const command = {
      id: draft.id,
      kind: draft.kind,
      title: title.slice(0, COMMAND_LIMITS.title),
      body: body.slice(0, COMMAND_LIMITS.body),
      tags,
      ...(draft.kind === 'shell'
        ? {
            ...(draft.successHint.trim()
              ? { successHint: draft.successHint.trim().slice(0, COMMAND_LIMITS.hint) }
              : {}),
            ...(draft.failureHint.trim()
              ? { failureHint: draft.failureHint.trim().slice(0, COMMAND_LIMITS.hint) }
              : {}),
          }
        : {}),
      uses: existing?.uses ?? 0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    const { ok } = await postCommand(window.fetch, hostUrl('dev-kit/api/commands/save'), { command })
    if (!ok) {
      setError(t('quickStoreFailed'))
      return
    }
    setDraft(null)
    void library.refresh()
  }
  const remove = async (id: string): Promise<void> => {
    const { ok } = await postCommand(window.fetch, hostUrl('dev-kit/api/commands/delete'), { id })
    if (!ok) {
      setError(t('quickStoreFailed'))
      return
    }
    setDraft(null)
    void library.refresh()
  }
  const field = (key: string, labelKey: LocaleKey, node: React.ReactNode) =>
    h('label', { key, className: css.quickField }, h('span', null, t(labelKey)), node)
  const editor =
    draft === null
      ? null
      : h(
          'div',
          { key: 'editor', className: css.quickForm },
          field(
            'title',
            'quickTitleLabel',
            h('input', {
              className: css.quickInput,
              value: draft.title,
              placeholder: t('quickTitlePlaceholder'),
              onChange: (event) => setDraft({ ...draft, title: event.target.value }),
            }),
          ),
          field(
            'kind',
            'quickKindLabel',
            h(
              'div',
              { className: css.quickKinds },
              h(
                Button,
                {
                  variant: draft.kind === 'prompt' ? 'primary' : 'ghost',
                  size: 'sm',
                  onClick: () => setDraft({ ...draft, kind: 'prompt' }),
                },
                t('quickPrompt'),
              ),
              h(
                Button,
                {
                  variant: draft.kind === 'shell' ? 'primary' : 'ghost',
                  size: 'sm',
                  onClick: () => setDraft({ ...draft, kind: 'shell' }),
                },
                t('quickShell'),
              ),
            ),
          ),
          field(
            'body',
            'quickBodyLabel',
            h('textarea', {
              className: css.quickArea,
              value: draft.body,
              placeholder: t('quickBodyPlaceholder'),
              onChange: (event) => setDraft({ ...draft, body: event.target.value }),
            }),
          ),
          draft.kind === 'shell'
            ? field(
                'successHint',
                'quickSuccessHintLabel',
                h('textarea', {
                  className: css.quickAreaHint,
                  value: draft.successHint,
                  placeholder: DEFAULT_SUCCESS_HINT,
                  onChange: (event) => setDraft({ ...draft, successHint: event.target.value }),
                }),
              )
            : null,
          draft.kind === 'shell'
            ? field(
                'failureHint',
                'quickFailureHintLabel',
                h('textarea', {
                  className: css.quickAreaHint,
                  value: draft.failureHint,
                  placeholder: DEFAULT_FAILURE_HINT,
                  onChange: (event) => setDraft({ ...draft, failureHint: event.target.value }),
                }),
              )
            : null,
          field(
            'tags',
            'quickTagsLabel',
            h('input', {
              className: css.quickInput,
              value: draft.tags,
              placeholder: t('quickTagsPlaceholder'),
              onChange: (event) => setDraft({ ...draft, tags: event.target.value }),
            }),
          ),
          error ? h('div', { className: `${css.quickHint} ${css.quickBad}`, role: 'alert' }, error) : null,
          h(
            'div',
            { className: css.quickActions },
            h(Button, { variant: 'primary', size: 'sm', onClick: () => void save() }, t('quickSave')),
            h(Button, { variant: 'ghost', size: 'sm', onClick: () => setDraft(null) }, t('quickBack')),
          ),
        )
  const list = value.commands.map((command) =>
    h(
      'div',
      { key: command.id, className: css.quickRow },
      h(
        'span',
        { className: css.quickMain },
        h('span', { className: css.launchText }, command.title),
        h(
          Tag,
          { tone: command.kind === 'shell' ? 'info' : 'quiet' },
          t(command.kind === 'shell' ? 'quickShell' : 'quickPrompt'),
        ),
      ),
      h(
        'div',
        { className: css.quickActions },
        h(Button, { variant: 'ghost', size: 'sm', onClick: () => startEdit(command) }, t('quickEdit')),
        h(Button, { variant: 'ghost', size: 'sm', onClick: () => void remove(command.id) }, t('quickDelete')),
      ),
    ),
  )
  return h(Modal, { open, onClose, title: t('quickTitle'), headless: true, className: css.directoryDialog }, [
    h(
      'div',
      { key: 'heading', className: css.dialogHeading },
      h('h2', null, t('quickTitle')),
      h(Button, {
        variant: 'ghost',
        size: 'sm',
        className: css.launchAction,
        'aria-label': t('close'),
        title: t('close'),
        icon: h(IconCloseOutlineRegular, { size: 14 }),
        onClick: onClose,
      }),
    ),
    editor ??
      h(
        'div',
        { key: 'list', className: `${css.recentMenu} ${css.dialogList}` },
        list.length ? list : h('div', { className: css.quickHint }, t('quickEmpty')),
      ),
    editor === null
      ? h(
          'div',
          { key: 'add', className: css.quickActions },
          h(Button, { variant: 'primary', size: 'sm', onClick: startNew }, t('quickAdd')),
        )
      : null,
  ])
}
export function newCommandId() {
  const bytes = new Uint8Array(9)
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes)
  else for (let index = 0; index < bytes.length; index++) bytes[index] = Math.floor(Math.random() * 256)
  return (
    'qc' +
    Array.from(bytes, (byte) => byte.toString(36).padStart(2, '0'))
      .join('')
      .slice(0, 16)
  )
}
export function CommandGlyph() {
  return h(
    'svg',
    { width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': true },
    h('path', { d: 'M4 5.5h12M4 10h8M4 14.5h12', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
  )
}

// Some Host faces forward an optional owner visibility bit; do not assume it exists in every version.
