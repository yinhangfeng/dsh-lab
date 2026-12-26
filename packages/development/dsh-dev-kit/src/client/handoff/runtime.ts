/**
 * The handoff runtime: read one message's text, then put it somewhere else.
 *
 * Everything the plugin is allowed to do to Sessions lives here, so the dialog
 * stays a pure component and the entry stays React glue. The rules that matter:
 *
 * - The source Session is only read. A handoff that fails leaves no event in it.
 * - The text is the message the reader picked, verbatim; this module never
 *   writes a prompt of its own and never names a skill.
 * - Delivered text lands in the target's composer as a draft by default; the
 *   reader still owns the send.
 */
import type { ISessions, SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { IConversation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-tools'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { HandoffDelivery, HandoffExit, HandoffTarget } from './model.ts'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** References a handoff takes on the source or a delivery target. */
    devKitHandoff: unknown
  }
}

/** Read-only view of where each Session lives, for the target roster. */
export interface HandoffClassifier {
  /** Display name of the Workspace that accounts for a Session. */
  workspaceName(sessionId: SessionId): string | undefined
  /** Category (task set) the Session is filed under. */
  categoryName(sessionId: SessionId): string | undefined
  /** Keep those names live for the listed Sessions; returns the release. */
  watch(sessionIds: readonly SessionId[], listener: () => void): () => void
}

/** The services one handoff needs, narrowed to the verbs it actually calls. */
export interface HandoffServices {
  readonly sessions: Pick<ISessions, 'list' | 'retain' | 'using' | 'binding'>
  readonly workspace: Pick<UiWorkspace, 'startSession' | 'openSession'>
  readonly conversation: Pick<IConversation, 'input'>
  /** Absent when the Workspace registry or classification is unavailable. */
  readonly classify?: HandoffClassifier | undefined
}

/** One entry of the Session event window, narrowed to what reading a message needs. */
interface WindowEntryLike {
  readonly type: 'event' | 'transient'
  readonly event: {
    readonly type: string
    readonly seq: number
    readonly data?: unknown
  }
}

const MESSAGE_EVENTS = new Set(['user/message', 'assistant/message'])

/** Plain text of one durable message, its non-text blocks dropped. */
function messageBlocksText(entry: WindowEntryLike, messageId: string): string | undefined {
  if (entry.type !== 'event' || !MESSAGE_EVENTS.has(entry.event.type)) return undefined
  const data = entry.event.data as
    | {
        id?: string
        content?: readonly { type: string; text?: string }[]
        message?: { id?: string; content?: readonly { type: string; text?: string }[] }
      }
    | undefined
  // `user/message` / `assistant/message` carry the message fields at the top
  // level; a few hosts nest them under `message`, so read whichever is there.
  const message = data?.message ?? data
  if (message?.id !== messageId) return undefined
  return (message.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('')
}

/**
 * Read one message's text out of a Session's event window.
 *
 * The row knows only its `messageId`, and the snapshot it renders from carries
 * no message bodies, so the window is the source: retain the Session briefly,
 * match `data.message.id`, fold its text blocks. Reading the DOM instead would
 * lose the parts a collapsed turn hides.
 *
 * `undefined` means the message is not in the window (it was paged out, or the
 * window never became ready) — distinct from `''`, a message that is present but
 * carries no text (a tool-only turn). The caller shows a different notice.
 */
export async function messageText(
  sessions: Pick<ISessions, 'retain'>,
  sessionId: SessionId,
  messageId: string,
): Promise<string | undefined> {
  // The event window only follows the Session while a reference retains the
  // Conversation facet; without it the window is empty and every message reads
  // as "no text".
  const reference = sessions.retain(sessionId, {
    source: 'devKitHandoff',
    // A reference that does not ask for a connection never gets a live window
    // when the Session is not already open, so the read would hang forever.
    connection: true,
    facets: { conversation: true },
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timedOut = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), 5000)
    })
    const binding = await Promise.race([reference.ready, timedOut])
    if (binding === undefined) return undefined
    const entries = binding.eventSource.getSnapshot().entries as readonly WindowEntryLike[]
    for (const entry of entries) {
      const text = messageBlocksText(entry, messageId)
      if (text !== undefined) return text
    }
    return undefined
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    reference.release()
  }
}

/** The notice to show when a message read produced no usable text. */
export type MessageReadNotice = 'handoffMessageUnavailable' | 'handoffMessageEmpty'

/** Map a `messageText` result to the notice the row should show, if any. */
export function messageReadNotice(text: string | undefined): MessageReadNotice | undefined {
  if (text === undefined) return 'handoffMessageUnavailable'
  if (text.trim() === '') return 'handoffMessageEmpty'
  return undefined
}

/**
 * Why a Session cannot hand off at all, as a locale key; undefined when it can.
 *
 * Only a subagent's conversation is off limits — nobody is reading it. A fork is
 * an ordinary conversation the reader can hand off from.
 */
export function blockedReason(
  sessions: Pick<ISessions, 'list'>,
  sessionId: SessionId,
): 'handoffNoTurn' | 'handoffSourceIsSubagent' | undefined {
  const row = sessions.list.getSnapshot().byId[sessionId]
  if (row === undefined) return 'handoffNoTurn'
  if (row.origin === 'subagent') return 'handoffSourceIsSubagent'
  if (row.blank) return 'handoffNoTurn'
  return undefined
}

/** Human-facing names a target row can carry besides its title. */
export interface HandoffTargetNames {
  /** Display name of the Workspace that accounts for a Session. */
  workspace?(sessionId: SessionId): string | undefined
  /** Category (task set) name the Session is filed under. */
  category?(sessionId: SessionId): string | undefined
}

/** The last segment of a path, the same label a Workspace defaults to. */
function baseName(path: string): string | undefined {
  const parts = path.split(/[\\/]/u).filter((part) => part !== '')
  return parts.at(-1)
}

/** Sessions a handoff can be delivered to: ordinary, listed, not the source. */
export function handoffTargets(
  sessions: Pick<ISessions, 'list'>,
  sourceId: SessionId,
  names?: HandoffTargetNames,
): readonly HandoffTarget[] {
  const state = sessions.list.getSnapshot()
  const rows: HandoffTarget[] = []
  for (const id of state.ids) {
    if (id === sourceId) continue
    const row = state.byId[id]
    if (row === undefined) continue
    if (row.origin === 'side' || row.origin === 'subagent' || row.parentId !== undefined) continue
    // A blank Session is the New Session placeholder the Workspace browser reuses;
    // it carries no conversation to join, and its title is only the directory name.
    if (row.blank === true) continue
    // The registry owns the real name; a Session in no Workspace still gets the
    // directory's last segment, never the whole path.
    const directory =
      (row.projectionValues as { readonly workingDirectory?: string | null } | undefined)?.workingDirectory ?? row.cwd
    const workspace = names?.workspace?.(id) ?? (directory === undefined ? undefined : baseName(directory))
    const category = names?.category?.(id)
    rows.push({
      id,
      title: row.displayTitle,
      ...(workspace === undefined ? {} : { workspace }),
      ...(category === undefined ? {} : { category }),
      ...(row.running ? { running: true } : {}),
    })
  }
  return rows
}

/** Why a delivery failed, so the dialog can say more than "it did not work". */
export type DeliveryFailure = 'missing' | 'blocked' | 'rejected' | 'failed'

/** What a delivery did, for the notice and for the dialog's failure state. */
export type DeliveryOutcome =
  | { readonly ok: true; readonly kind: 'new' }
  | { readonly ok: true; readonly kind: 'existing'; readonly name: string }
  | { readonly ok: false; readonly reason: DeliveryFailure }

export interface DeliveryInput {
  readonly exit: HandoffExit
  readonly delivery: HandoffDelivery
  readonly targetId: string | null
  readonly text: string
}

/** Wait one frame, so navigation can retain the Session it just opened. */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame !== 'function') {
      setTimeout(resolve, 16)
      return
    }
    requestAnimationFrame(() => resolve())
  })
}

/**
 * Resolve the binding of a Session that was just opened. The shell retains it as
 * part of publishing the selection; a few frames cover the gap without a poller.
 */
async function openedBinding(services: HandoffServices, target: SessionId): Promise<SessionBinding | undefined> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const binding = services.sessions.binding(target)
    if (binding !== undefined) return binding
    await nextFrame()
  }
  return undefined
}

/**
 * Put the text into a Session's composer as a draft, then leave the reader to send.
 *
 * The target keeps whatever its reader had typed, so the handoff appends instead
 * of replacing.
 */
async function fillDraft(
  services: HandoffServices,
  target: SessionId,
  text: string,
): Promise<'ok' | 'missing' | 'blocked'> {
  services.workspace.openSession(target)
  const binding = await openedBinding(services, target)
  if (binding === undefined) return 'missing'
  const result = services.conversation.input.requestDraftInitialization(binding, {
    prompt: text,
    whenDraftExists: 'append',
  })
  return result === 'blocked' ? 'blocked' : 'ok'
}

/** Deliver one message's text to the chosen destination. */
export async function deliver(services: HandoffServices, input: DeliveryInput): Promise<DeliveryOutcome> {
  try {
    if (input.exit === 'new') {
      services.workspace.startSession(undefined, { prompt: input.text, whenDraftExists: 'append' })
      return { ok: true, kind: 'new' }
    }
    const target = input.targetId
    if (target === null) return { ok: false, reason: 'missing' }
    const row = services.sessions.list.getSnapshot().byId[target as SessionId]
    if (row === undefined) return { ok: false, reason: 'missing' }
    if (input.delivery === 'send') {
      const accepted = await services.sessions.using(
        target as SessionId,
        { source: 'devKitHandoff', connection: false },
        (reference) => reference.binding.session.prompt([{ type: 'text', text: input.text }], 'queue'),
      )
      return accepted.ok ? { ok: true, kind: 'existing', name: row.displayTitle } : { ok: false, reason: 'rejected' }
    }
    const filled = await fillDraft(services, target as SessionId, input.text)
    if (filled === 'ok') return { ok: true, kind: 'existing', name: row.displayTitle }
    return { ok: false, reason: filled }
  } catch {
    return { ok: false, reason: 'failed' }
  }
}
