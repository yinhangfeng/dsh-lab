/**
 * The handoff runtime: one side conversation that drafts a brief, and three ways
 * to put that brief somewhere else.
 *
 * Everything the plugin is allowed to do to Sessions lives here, so the dialog
 * stays a pure component and the entry stays React glue. The rules that matter:
 *
 * - The generator receives the user's words verbatim; this module never writes a
 *   prompt of its own, never names a skill and never inspects what came back.
 * - The source Session is only read. A handoff that fails leaves no event in it.
 * - A delivered brief lands in the target's composer as a draft by default; the
 *   reader still owns the send.
 */
import type { ISessions, SessionBinding, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { IConversation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-tools'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { HANDOFF_LIMITS, type HandoffDelivery, type HandoffExit, type HandoffTarget } from './model.ts'

/** How long one generator attempt may hold the dialog before it is cancelled. */
const HANDOFF_GENERATION_TIMEOUT_MS = HANDOFF_LIMITS.generationMs

/**
 * How long a generator that already started writing may go silent before the
 * attempt is treated as stalled. A turn waiting on a tool nobody answers emits
 * nothing at all, so silence is the only signal that it stopped working.
 */
const HANDOFF_GENERATION_STALL_MS = 30_000

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** References a handoff takes on the source, a generator, or a delivery target. */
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
  readonly sessions: Pick<ISessions, 'list' | 'fork' | 'retain' | 'using' | 'binding'>
  readonly workspace: Pick<UiWorkspace, 'startSession' | 'openSession' | 'forkSession' | 'archiveSession'>
  readonly conversation: Pick<IConversation, 'input'>
  /** Absent when the Workspace registry or classification is unavailable. */
  readonly classify?: HandoffClassifier | undefined
}

/** One entry of the Session event window, narrowed to what folding needs. */
interface WindowEntryLike {
  readonly type: 'event' | 'transient'
  readonly event: {
    readonly type: string
    readonly seq: number
    readonly data?: unknown
  }
}

/** The folded assistant text of one window: the last durable message plus any live deltas after it. */
export function foldAssistantText(entries: readonly WindowEntryLike[], afterSeq: number): string {
  let lastDurable = -1
  let durable = ''
  entries.forEach((entry, index) => {
    if (entry.type !== 'event' || entry.event.type !== 'assistant/message' || entry.event.seq <= afterSeq) return
    const data = entry.event.data as { message?: { content?: readonly { type: string; text?: string }[] } } | undefined
    const text = (data?.message?.content ?? [])
      .filter((block) => block.type === 'text')
      .map((block) => block.text ?? '')
      .join('')
    if (text === '') return
    lastDurable = index
    durable = text
  })
  let live = ''
  entries.forEach((entry, index) => {
    if (index <= lastDurable) return
    if (entry.type !== 'transient' || entry.event.type !== 'assistant/live-chunk') return
    if (entry.event.seq <= afterSeq) return
    const data = entry.event.data as { chunk?: { type: string; text?: string } } | undefined
    if (data?.chunk?.type === 'text-delta') live += data.chunk.text ?? ''
  })
  return durable + live
}

/** The highest durable seq already in the window, so inherited history is never read as output. */
export function highestSeq(entries: readonly WindowEntryLike[]): number {
  let highest = 0
  for (const entry of entries) if (entry.type === 'event' && entry.event.seq > highest) highest = entry.event.seq
  return highest
}

/** Blocks of one durable assistant message that tell a tool call from prose. */
function assistantBlocks(entries: readonly WindowEntryLike[], afterSeq: number) {
  const blocks: { type: string; text?: string }[] = []
  for (const entry of entries) {
    if (entry.type !== 'event' || entry.event.type !== 'assistant/message' || entry.event.seq <= afterSeq) continue
    const data = entry.event.data as { message?: { content?: readonly { type: string; text?: string }[] } } | undefined
    blocks.push(...(data?.message?.content ?? []))
  }
  return blocks
}

/**
 * What one generator window says about the attempt so far.
 *
 * A generator that reaches for a tool is doing work instead of writing the brief,
 * and nobody is reading its approval prompts, so `usedTool` decides the attempt
 * more than any finished flag does: an intermediate step's assistant message is
 * durable but is not the brief, and treating it as one reports an empty result.
 */
export interface GeneratorSignal {
  readonly text: string
  readonly usedTool: boolean
  readonly finished: boolean
  /** Tool names the generator reached for, in the order it called them. */
  readonly tools: readonly string[]
}

export function generatorSignal(entries: readonly WindowEntryLike[], afterSeq: number): GeneratorSignal {
  const blocks = assistantBlocks(entries, afterSeq)
  const calls = blocks.some((block) => block.type === 'tool-call')
  const durableEvents = entries.filter(
    (entry) => entry.type === 'event' && entry.event.type !== 'assistant/message' && entry.event.seq > afterSeq,
  )
  const usedTool =
    calls || durableEvents.some((entry) => entry.event.type === 'tool/call' || entry.event.type === 'approval/asked')
  // A durable message made only of prose is a finished brief; one that still
  // carries a tool call is an intermediate step of a turn that is still working.
  const prose = blocks.some((block) => block.type === 'text' && (block.text ?? '') !== '') && !calls
  const finished = prose || durableEvents.some((entry) => entry.event.type === 'turn/end')
  const tools = durableEvents
    .filter((entry) => entry.event.type === 'tool/call')
    .map((entry) => (entry.event.data as { name?: string } | undefined)?.name ?? '')
    .filter((name) => name !== '')
  return { text: foldAssistantText(entries, afterSeq), usedTool, finished, tools }
}

/**
 * Why a Session cannot hand off at all, as a locale key; undefined when it can.
 *
 * A side conversation is a legitimate place to stand: it carries its parent's
 * history plus its own turn, and the Host forks it like any other Session. Only
 * a subagent's conversation is off limits — nobody is reading it.
 */
export function blockedReason(
  sessions: Pick<ISessions, 'list'>,
  sessionId: SessionId,
): 'handoffNoTurn' | 'handoffSourceIsSubagent' | undefined {
  const row = sessions.list.getSnapshot().byId[sessionId]
  if (row === undefined) return 'handoffNoTurn'
  // Only `origin` marks a subagent. A fork — ordinary or side — records its source
  // as `parentId` and is still a conversation the reader can hand off from.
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

/** Sessions a brief can be delivered to: ordinary, listed, not the source. */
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

/**
 * The fork that carries one generator.
 *
 * The Host refuses a side fork of a side conversation, and a side conversation is
 * a legitimate place to hand off from, so a side source forks an ordinary child
 * (the same seed; the entry archives it). A source missing from the list is not
 * guessed at: the caller reports failure instead.
 */
export function generatorFork(
  sessions: Pick<ISessions, 'list'>,
  sessionId: SessionId,
): {
  readonly sessionId: SessionId
  readonly origin?: 'side'
} {
  const row = sessions.list.getSnapshot().byId[sessionId]
  return row?.origin === 'side' ? { sessionId } : { sessionId, origin: 'side' }
}

/**
 * Appended to a retried attempt: the first turn reached for a tool, and this one has
 * to produce prose instead.
 */
export const NO_TOOLS_DIRECTIVE = '不要调用任何工具，也不要执行命令；直接用上面的上下文写出交接文案。'

/** Why a prompt was refused, preferring this turn's Host message over an older Agent error. */
export function promptRefusal(agentError: string | null | undefined, message: string | undefined): string {
  return message !== undefined && message !== '' ? message : (agentError ?? '')
}

export interface GenerationSettle {
  /** The generator's text so far, on every publish. */
  onText(text: string): void
  /** Tool names the attempt reached for, whenever that list changes. */
  onTrace?(tools: readonly string[]): void
  /** The turn ended with text. */
  onDone(text: string): void
  /** Nothing usable came back; `detail` is the Host's own error when it reported one. */
  onFailed(detail: string): void
}

export interface GenerationHandle {
  /** Cancel the running turn and release the generator; safe before the fork lands. */
  stop(): void
  /** The side conversation, once the fork landed; the entry archives it after delivery. */
  childId(): SessionId | undefined
}

/**
 * Start the generator: fork a side conversation, send the user's words, fold its
 * output, then report settlement. The fork is invisible in the sidebar, and the
 * source Session records nothing.
 */
export function startGeneration(
  services: HandoffServices,
  input: { readonly sessionId: SessionId; readonly requirement: string },
  settle: GenerationSettle,
): GenerationHandle {
  let stopped = false
  let child: SessionId | undefined
  let reference: SessionReference | undefined
  let unsubscribe: (() => void) | undefined
  /** Cancels the attempt when the generator stops behaving like a writer. */
  let watchdog: ReturnType<typeof setTimeout> | undefined
  /** Polls the window, so a turn that stops notifying is still noticed. */
  let stall: ReturnType<typeof setInterval> | undefined
  /** Reads the window and settles the attempt; assigned once the binding exists. */
  let inspect: (() => void) | undefined
  /** Last observed shape of the window, and when it last changed. */
  let lastSignature = ''
  let lastProgressAt = 0
  let prompted = false
  let sawRunning = false
  /** The generator's turn already closed, so an empty window is a settled failure. */
  let sawTurnEnd = false
  /** One attempt settles at most once, and the fork stays available for a retry. */
  let settled = true
  let binding: SessionBinding | undefined
  /** Durable seq this attempt started from; anything at or below it is history, not output. */
  let attemptStart = 0
  /** One corrective turn is allowed when the generator reaches for a tool first. */
  let retried = false
  /** The rejected turn is closing; the correction goes out once it ends. */
  let recovering = false
  /** Last published tool list, so the dialog only hears about changes. */
  let publishedTrace = ''

  const release = () => {
    unsubscribe?.()
    unsubscribe = undefined
    if (watchdog !== undefined) clearTimeout(watchdog)
    watchdog = undefined
    if (stall !== undefined) clearInterval(stall)
    stall = undefined
    reference?.release()
    reference = undefined
    binding = undefined
  }
  const stop = () => {
    if (stopped) return
    stopped = true
    const session = binding?.session
    if (session === undefined) {
      release()
      return
    }
    void session.cancel().finally(release)
  }
  // One budget covers the whole attempt: a fork that never lands and a turn that
  // never ends both have to end in a visible failure rather than a spinner.
  const armWatchdog = () => {
    if (watchdog !== undefined) clearTimeout(watchdog)
    watchdog = setTimeout(() => {
      if (settled || stopped) return
      settled = true
      const text = read()
      void binding?.session.cancel()
      // Whatever the generator managed to write is still usable; only a silent
      // budget overrun is a failure.
      if (text !== '') settle.onDone(text)
      else settle.onFailed('timeout')
    }, HANDOFF_GENERATION_TIMEOUT_MS)
    if (stall !== undefined) clearInterval(stall)
    stall = setInterval(() => {
      if (settled || stopped) return
      inspect?.()
      if (settled || stopped || lastProgressAt === 0) return
      if (Date.now() - lastProgressAt < HANDOFF_GENERATION_STALL_MS) return
      settled = true
      const text = read()
      void binding?.session.cancel()
      if (text !== '') settle.onDone(text)
      else settle.onFailed('timeout')
    }, 1_000)
  }

  const prompt = (text: string) => {
    if (binding === undefined || stopped) return
    const session = binding.session
    // Each attempt reads only its own turn: a regenerate keeps the previous
    // brief in the child's history, which must not be mistaken for new output.
    attemptStart = highestSeq(binding.eventSource.getSnapshot().entries as readonly WindowEntryLike[])
    prompted = false
    sawRunning = false
    sawTurnEnd = false
    settled = false
    lastSignature = ''
    lastProgressAt = 0
    armWatchdog()
    void session.prompt([{ type: 'text', text }], 'queue').then(
      (accepted) => {
        if (stopped) return
        if (!accepted.ok) {
          settled = true
          settle.onFailed(promptRefusal(session.getSnapshot().lastAgentError, accepted.error.message))
          return
        }
        prompted = true
        // A turn may already be running when the acknowledgement lands.
        if (session.getSnapshot().running) sawRunning = true
        read()
      },
      () => {
        if (stopped) return
        settled = true
        settle.onFailed('')
      },
    )
  }
  const read = (): string => {
    if (binding === undefined) return ''
    const text = foldAssistantText(
      binding.eventSource.getSnapshot().entries as readonly WindowEntryLike[],
      attemptStart,
    )
    // After settlement the window keeps replaying history; streaming then would
    // flip a finished brief back to a spinner.
    if (text !== '' && !settled) settle.onText(text)
    return text
  }

  settled = false
  armWatchdog()

  void (async () => {
    try {
      let childId: SessionId
      if (services.sessions.list.getSnapshot().byId[input.sessionId] === undefined) {
        throw new Error('handoffSourceMissing')
      }
      try {
        childId = await services.sessions.fork({
          ...generatorFork(services.sessions, input.sessionId),
          // The Host publishes the child before it attaches it to the source
          // workspace, so a failed attach still leaves a usable generator.
          onCreated: (created) => {
            child = created
          },
        })
      } catch (error) {
        // Attaching the child to the source workspace can fail for reasons that
        // have nothing to do with this generator — a source workspace whose
        // directory no longer exists, for one. The child is already created and
        // catalogued; only the workspace listing is missing, and a side
        // conversation is never listed anyway.
        if (child === undefined) throw error
        childId = child
      }
      child = childId
      if (stopped) {
        // The fork landed after the reader stopped: archive it instead of leaving an orphan.
        void services.workspace.archiveSession(childId, { stopActivity: true }).catch(() => {})
        return
      }
      const referenceValue = services.sessions.retain(childId, {
        source: 'devKitHandoff',
        connection: true,
        // The event window only follows the child while a reference retains the
        // Conversation facet; without it the window freezes at the fork's seed.
        facets: { conversation: true },
      })
      reference = referenceValue
      binding = await referenceValue.ready
      if (stopped) {
        release()
        return
      }
      const window = binding.eventSource.getSnapshot().entries as readonly WindowEntryLike[]
      attemptStart = highestSeq(window)
      // One inspection drives both the window subscription and the poller: a window
      // that stops notifying, or replays, must not be the only thing an attempt
      // relies on to notice that its turn ended (or that it reached for a tool).
      const inspectWindow = () => {
        if (stopped || settled || binding === undefined) return
        const snapshot = binding.session.getSnapshot()
        const entries = binding.eventSource.getSnapshot().entries as readonly WindowEntryLike[]
        const text = read()
        const signature = `${String(highestSeq(entries))}:${String(entries.length)}:${String(text.length)}`
        if (signature !== lastSignature) {
          lastSignature = signature
          lastProgressAt = Date.now()
        }
        if (snapshot.running) sawRunning = true
        if (!prompted) return
        // `running` comes from the Host list, which does not track a side
        // conversation, so it may stay true forever; the window's own end events
        // are the trustworthy signal.
        const signal = generatorSignal(entries, attemptStart)
        const traceKey = signal.tools.join('\u0000')
        if (traceKey !== publishedTrace) {
          publishedTrace = traceKey
          settle.onTrace?.(signal.tools)
        }
        sawTurnEnd = sawTurnEnd || signal.finished
        if (!sawTurnEnd && signal.usedTool) {
          // Reaching for a tool is doing work instead of writing the brief, but a
          // silent attempt wastes the whole fork: stop this turn, then ask once more
          // forbidding tools. Only a second reach is a failure worth reporting.
          if (!retried && text === '') {
            retried = true
            recovering = true
            void binding.session.cancel()
            return
          }
          settled = true
          void binding.session.cancel()
          const names = signal.tools.join(' · ')
          if (text !== '') settle.onDone(text)
          else settle.onFailed(names === '' ? 'tool-approval' : `tool-approval:${names}`)
          return
        }
        if (recovering) {
          // The cancelled turn has to close before the correction can be queued;
          // otherwise it would join the very turn it is meant to replace.
          if (snapshot.running) return
          recovering = false
          prompt(NO_TOOLS_DIRECTIVE)
          return
        }
        const finished = sawTurnEnd || (!signal.usedTool && !snapshot.running && (sawRunning || text !== ''))
        if (!finished) return
        settled = true
        if (text === '') settle.onFailed(snapshot.lastAgentError ?? '')
        else settle.onDone(text)
      }
      inspect = inspectWindow
      unsubscribe = binding.eventSource.subscribe(inspectWindow)
      // The fork already carries the whole source conversation, so no tool is needed
      // to write the brief; saying so up front keeps the first turn from stalling.
      prompt(`${input.requirement}\n\n${NO_TOOLS_DIRECTIVE}`)
    } catch {
      if (!stopped) settle.onFailed('')
      release()
    }
  })()

  return {
    stop,
    childId: () => child,
  }
}

/** What a delivery did, for the notice and for the dialog's failure state. */
export type DeliveryOutcome =
  | { readonly ok: true; readonly kind: 'new' }
  | { readonly ok: true; readonly kind: 'existing'; readonly name: string }
  | { readonly ok: true; readonly kind: 'fork' }
  | { readonly ok: false }

export interface DeliveryInput {
  readonly sourceId: SessionId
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
 * Empty the source composer once its text has been handed off.
 *
 * The reader typed that sentence to move it somewhere else; leaving it behind
 * invites the same handoff twice. A failed delivery keeps it.
 */
export async function clearComposer(services: HandoffServices, source: SessionId): Promise<void> {
  try {
    const reference = services.sessions.retain(source, { source: 'devKitHandoff', connection: false })
    try {
      const binding = await reference.ready
      services.conversation.input.requestDraftInitialization(binding, { prompt: '', whenDraftExists: 'replace' })
    } finally {
      reference.release()
    }
  } catch {
    // A composer that cannot be reached is not a delivery failure.
  }
}

/**
 * Put the text into a Session's composer as a draft, then leave the reader to send.
 *
 * A fork inherits the source's composer draft, and a handoff's own text is the
 * whole point of the fork, so it replaces what came across. An ordinary target
 * keeps whatever its reader had typed.
 */
async function fillDraft(
  services: HandoffServices,
  target: SessionId,
  text: string,
  whenDraftExists: 'append' | 'replace',
): Promise<boolean> {
  services.workspace.openSession(target)
  const binding = await openedBinding(services, target)
  if (binding === undefined) return false
  const result = services.conversation.input.requestDraftInitialization(binding, { prompt: text, whenDraftExists })
  return result !== 'blocked'
}

/** Deliver a brief (or a requirement, on the fork path) to the chosen destination. */
export async function deliver(services: HandoffServices, input: DeliveryInput): Promise<DeliveryOutcome> {
  try {
    if (input.exit === 'fork') {
      const childId = await services.workspace.forkSession(input.sourceId)
      const filled = await fillDraft(services, childId, input.text, 'replace')
      return filled ? { ok: true, kind: 'fork' } : { ok: false }
    }
    if (input.exit === 'new') {
      services.workspace.startSession(undefined, { prompt: input.text, whenDraftExists: 'append' })
      return { ok: true, kind: 'new' }
    }
    const target = input.targetId
    if (target === null) return { ok: false }
    const row = services.sessions.list.getSnapshot().byId[target as SessionId]
    if (row === undefined) return { ok: false }
    if (input.delivery === 'send') {
      const accepted = await services.sessions.using(
        target as SessionId,
        { source: 'devKitHandoff', connection: false },
        (reference) => reference.binding.session.prompt([{ type: 'text', text: input.text }], 'queue'),
      )
      return accepted.ok ? { ok: true, kind: 'existing', name: row.displayTitle } : { ok: false }
    }
    const filled = await fillDraft(services, target as SessionId, input.text, 'append')
    return filled ? { ok: true, kind: 'existing', name: row.displayTitle } : { ok: false }
  } catch {
    return { ok: false }
  }
}
