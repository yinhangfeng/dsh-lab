import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, checkSessionLog, SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData, type SessionDataService } from '@deepseek-ai/dsh-session-data'
import {
  answerMatchesQuestions,
  normalizeRemoteAnswer,
  normalizeRemoteQuestions,
  type RemoteQuestionAnswerPayload,
  type RemoteQuestionPayload,
} from './interaction-policy.js'
import { sanitizeToolErrorCode, sanitizeToolErrorMessage } from './proxy-policy.js'
import { prepareRemoteToolOutcome, ToolResultContentError, type PreparedRemoteToolOutcome } from './tool-result-wire.js'
import type { CatalogToolShape } from './tool-catalog.js'
import type { NodeToolCallErrorCode, NodeToolExecutionOutcome } from './types.js'
import { DEVKIT_CUA_MODEL, DEVKIT_CUA_PROVIDER } from './virtual-cua-route.js'

const IDLE_TTL_MS = 10 * 60_000
const PROBE_TTL_MS = 5 * 60_000
const MAX_EXECUTORS = 32
const MAX_PROBES = 8
const SWEEP_INTERVAL_MS = 60_000
/** Bound how long an aborted tool call may keep an entry busy before the Agent is discarded. */
export const ABORT_SETTLE_GRACE_MS = 100

interface ProxyToolResultShape {
  readonly isError?: unknown
  readonly value?: unknown
  readonly content?: unknown
  readonly error?: { readonly message?: unknown; readonly info?: { readonly code?: unknown } }
}

interface ProxyToolBatchShape {
  readonly results?: readonly { readonly result?: ProxyToolResultShape }[]
}

interface ScopedToolsFace {
  get?: (name: string, scope?: unknown) => unknown
  getAll?: (scope?: unknown) => readonly CatalogToolShape[]
  execute?: (input: {
    calls: readonly { type: 'tool-call'; id: ToolCallId; name: string; arguments: string }[]
    agent?: Agent
    signal: AbortSignal
  }) => Promise<ProxyToolBatchShape>
}

interface AgentHandleShape {
  agent: Agent
  dispose(): Promise<void>
}

interface AgentsFace {
  createFromData?: (
    data: ArraySessionData,
    options: {
      mode: 'create'
      agentOptions?: { provider: string; model: string }
      setup?: (agentCtx: unknown) => Promise<void>
    },
  ) => Promise<AgentHandleShape>
  withInitiator?: <T>(agent: Agent, operation: () => T) => T
}

interface PresetMountFace {
  mount?: (ctx: unknown, id?: string) => Promise<{ id?: unknown } | undefined>
}

interface UserQuestionEventRequest {
  readonly questions: unknown
  readonly agent?: Agent
  readonly signal?: AbortSignal
}

type UserQuestionAnswerer = (request: UserQuestionEventRequest, next: () => Promise<unknown>) => Promise<unknown>

interface ScopedContextHolder {
  get?: (name: string) => unknown
  agents?: unknown
  tools?: unknown
  sessionData?: unknown
}

/** Stable internal failure with a node-tool error code. */
export class ScopedToolError extends Error {
  constructor(
    readonly code: NodeToolCallErrorCode,
    message: string = code,
  ) {
    super(message)
  }
}

export interface ScopedExecutionRequest {
  callerNodeId: string
  callerSessionId: string
  scope: string
  cwd?: string
  callId: string
  toolName: string
  arguments: unknown
  timeoutMs: number
  signal?: AbortSignal
}

export interface ScopedToolExecutorOptions {
  /** Forward one structured question to the caller Session; resolves with its structured answer. */
  askCaller: (
    callerNodeId: string,
    callId: string,
    questions: RemoteQuestionPayload[],
    signal: AbortSignal,
  ) => Promise<RemoteQuestionAnswerPayload | unknown>
  log?: (message: string) => void
  now?: () => number
  idleTtlMs?: number
  probeTtlMs?: number
  maxExecutors?: number
}

interface ExecutionEntry {
  readonly key: string
  readonly callerNodeId: string
  readonly scope: string
  readonly cwd?: string
  readonly handle: AgentHandleShape
  lastUsedAt: number
  inFlight: number
  queue: Promise<void>
  active?: { controller: AbortController; callId: string } | undefined
  disposed: boolean
}

interface ProbeEntry {
  readonly scope: string
  readonly handle: AgentHandleShape
  lastUsedAt: number
  disposed: boolean
}

interface ActiveQuestionContext {
  readonly callerNodeId: string
  readonly callId: string
  readonly signal: AbortSignal
}

function validScopedCallerSessionId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return false
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(false)
    }, ms)
    timer.unref?.()
    const done = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(true)
    }
    promise.then(done, done)
  })
}

function resource(holder: ScopedContextHolder, name: string): unknown {
  try {
    return typeof holder.get === 'function' ? holder.get(name) : undefined
  } catch {
    return undefined
  }
}

/**
 * Generic Agent-scoped tool executor for DevKit node peers.
 *
 * It materializes preset/agent-scoped tools inside a non-persistent, in-memory Agent
 * bound to the matched preset through the public `agentPresets.mount` API. Calls are
 * isolated by (caller node, caller Session, preset scope, cwd), serialized per key and
 * cleaned up on idle TTL, peer disconnect, preset change or service disposal.
 */
export class ScopedToolExecutor {
  private readonly entries = new Map<string, ExecutionEntry>()
  private readonly creating = new Map<string, Promise<ExecutionEntry>>()
  private readonly probes = new Map<string, ProbeEntry>()
  private readonly probeCreating = new Map<string, Promise<ProbeEntry>>()
  private readonly peerEpochs = new Map<string, number>()
  private readonly activeQuestions = new Map<Agent, ActiveQuestionContext>()
  private readonly now: () => number
  private readonly log: (message: string) => void
  private readonly idleTtlMs: number
  private readonly probeTtlMs: number
  private readonly maxExecutors: number
  private readonly sweepTimer: ReturnType<typeof setInterval>
  private stopQuestions: (() => void) | undefined
  private disposed = false
  private presetEpoch = 0
  private probeEpoch = 0

  constructor(
    private readonly ctx: Context,
    private readonly options: ScopedToolExecutorOptions,
  ) {
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? (() => undefined)
    this.idleTtlMs = options.idleTtlMs ?? IDLE_TTL_MS
    this.probeTtlMs = options.probeTtlMs ?? PROBE_TTL_MS
    this.maxExecutors = options.maxExecutors ?? MAX_EXECUTORS
    const holder = ctx as unknown as {
      on?: (name: string, listener: UserQuestionAnswerer, options?: boolean | { prepend?: boolean }) => unknown
      off?: (name: string, listener: UserQuestionAnswerer) => unknown
    }
    if (typeof holder.on === 'function') {
      try {
        // The Host's forwarded remote-event bridge is itself a root listener for
        // `user-questions/request` and forwards any Agent-scoped question to the UI.
        // A temporary scoped Agent has no visible UI session, so claiming our active
        // executions first is required; every other request falls through via next().
        const stop = holder.on.call(ctx, 'user-questions/request', this.answerQuestion, { prepend: true })
        if (typeof stop === 'function') {
          const disposeListener = stop as () => void
          this.stopQuestions = () => {
            try {
              disposeListener()
            } catch {
              // Listener removal is best effort.
            }
          }
        } else if (typeof holder.off === 'function') {
          const off = holder.off
          this.stopQuestions = () => {
            try {
              off.call(ctx, 'user-questions/request', this.answerQuestion)
            } catch {
              // Listener removal is best effort.
            }
          }
        }
      } catch {
        // A host without user-question events cannot forward remote questions; questions fail closed.
      }
    }
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS)
    this.sweepTimer.unref?.()
  }

  private holder(): ScopedContextHolder {
    return this.ctx as unknown as ScopedContextHolder
  }

  private tools(): ScopedToolsFace | undefined {
    const holder = this.holder()
    return (resource(holder, 'tools') ?? holder.tools) as ScopedToolsFace | undefined
  }

  private agents(): AgentsFace | undefined {
    const holder = this.holder()
    return (resource(holder, 'agents') ?? holder.agents) as AgentsFace | undefined
  }

  private presets(): PresetMountFace | undefined {
    const holder = this.holder()
    return (resource(holder, 'agentPresets') ?? (holder as { agentPresets?: unknown }).agentPresets) as
      | PresetMountFace
      | undefined
  }

  private sessionData(): SessionDataService | undefined {
    const holder = this.holder()
    return (resource(holder, 'sessionData') ?? holder.sessionData) as SessionDataService | undefined
  }

  private async createAgent(scope: string, cwd?: string): Promise<AgentHandleShape> {
    const agents = this.agents()
    const presets = this.presets()
    const sessionData = this.sessionData()
    if (typeof agents?.createFromData !== 'function' || typeof presets?.mount !== 'function') {
      throw new ScopedToolError('scoped-execution-unavailable')
    }
    const sessionId = SessionId(`devkit-scoped-${randomUUID()}`)
    const header = buildSessionHeader(sessionId, {
      ...(cwd === undefined ? {} : { cwd }),
      agentPreset: scope,
    })
    const log = checkSessionLog(sessionId, header, [], undefined, 'detached')
    const data = new ArraySessionData(log, sessionData as SessionDataService)
    try {
      const handle = await agents.createFromData(data, {
        mode: 'create',
        agentOptions: { provider: DEVKIT_CUA_PROVIDER, model: DEVKIT_CUA_MODEL },
        setup: async (agentCtx) => {
          const mounted = await presets.mount!(agentCtx, scope)
          if (mounted === undefined || typeof mounted !== 'object' || typeof mounted.id !== 'string') {
            throw new Error('preset-mount-invalid')
          }
          if (mounted.id !== scope) throw new Error('preset-mount-mismatch')
        },
      })
      if (!handle?.agent || typeof handle.dispose !== 'function') {
        throw new Error('invalid-agent-handle')
      }
      return handle
    } catch (error) {
      try {
        const close = (data as unknown as { close?: () => Promise<void> }).close
        if (typeof close === 'function') await close.call(data).catch(() => undefined)
      } catch {
        // Best-effort cleanup of the in-memory data when Agent creation failed.
      }
      if (error instanceof ScopedToolError) throw error
      throw new ScopedToolError('preset-unavailable')
    }
  }

  private async disposeEntry(entry: ExecutionEntry): Promise<void> {
    if (entry.disposed) return
    entry.disposed = true
    entry.active?.controller.abort()
    entry.active = undefined
    try {
      await entry.handle.dispose()
    } catch {
      // Agent teardown failures must not leave the registry stuck.
    }
  }

  private async disposeProbe(probe: ProbeEntry): Promise<void> {
    if (probe.disposed) return
    probe.disposed = true
    try {
      await probe.handle.dispose()
    } catch {
      // Probe teardown is best effort.
    }
  }

  private peerEpochOf(nodeId: string): number {
    return this.peerEpochs.get(nodeId) ?? 0
  }

  private discardEntry(entry: ExecutionEntry): void {
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key)
    void this.disposeEntry(entry)
  }

  private evictIdleExecution(): void {
    while (this.entries.size >= this.maxExecutors) {
      let oldest: ExecutionEntry | undefined
      for (const entry of this.entries.values()) {
        if (entry.inFlight > 0 || entry.disposed) continue
        if (oldest === undefined || entry.lastUsedAt < oldest.lastUsedAt) oldest = entry
      }
      if (oldest === undefined) return
      this.entries.delete(oldest.key)
      void this.disposeEntry(oldest)
    }
  }

  private async getEntry(request: ScopedExecutionRequest): Promise<ExecutionEntry> {
    if (this.disposed) throw new ScopedToolError('unavailable')
    const key = [request.callerNodeId, request.callerSessionId, request.scope, request.cwd ?? ''].join('\u0000')
    const existing = this.entries.get(key)
    if (existing !== undefined && !existing.disposed) {
      existing.lastUsedAt = this.now()
      return existing
    }
    if (existing?.disposed === true) this.entries.delete(key)
    const pending = this.creating.get(key)
    if (pending !== undefined) return pending
    const presetEpoch = this.presetEpoch
    const peerEpoch = this.peerEpochOf(request.callerNodeId)
    const creation = (async (): Promise<ExecutionEntry> => {
      const handle = await this.createAgent(request.scope, request.cwd)
      if (this.disposed || presetEpoch !== this.presetEpoch || peerEpoch !== this.peerEpochOf(request.callerNodeId)) {
        await handle.dispose().catch(() => undefined)
        throw new ScopedToolError('unavailable')
      }
      this.evictIdleExecution()
      const entry: ExecutionEntry = {
        key,
        callerNodeId: request.callerNodeId,
        scope: request.scope,
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
        handle,
        lastUsedAt: this.now(),
        inFlight: 0,
        queue: Promise.resolve(),
        disposed: false,
      }
      this.entries.set(key, entry)
      return entry
    })()
    this.creating.set(key, creation)
    try {
      return await creation
    } finally {
      if (this.creating.get(key) === creation) this.creating.delete(key)
    }
  }

  /** Execute one tool in an ephemeral Agent bound to the matched preset, serialized per entry. */
  async execute(request: ScopedExecutionRequest): Promise<NodeToolExecutionOutcome> {
    return (await this.executePrepared(request)).outcome
  }

  /** Same as execute, but also returns raw binary blobs for framed RPC responses. */
  async executePrepared(request: ScopedExecutionRequest): Promise<PreparedRemoteToolOutcome> {
    if (request.scope === 'default' || !validScopedCallerSessionId(request.callerSessionId)) {
      throw new ScopedToolError('invalid-request')
    }
    if (request.signal?.aborted) throw new ScopedToolError('cancelled')
    const entry = await this.getEntry(request)
    entry.inFlight += 1
    const run = async (): Promise<PreparedRemoteToolOutcome> => this.runOnEntry(entry, request)
    const result = entry.queue.then(run, run)
    entry.queue = result.then(
      () => undefined,
      () => undefined,
    )
    try {
      return await result
    } finally {
      entry.inFlight -= 1
      entry.lastUsedAt = this.now()
    }
  }

  private async runOnEntry(entry: ExecutionEntry, request: ScopedExecutionRequest): Promise<PreparedRemoteToolOutcome> {
    if (entry.disposed || this.disposed) throw new ScopedToolError('unavailable')
    if (request.signal?.aborted) throw new ScopedToolError('cancelled')
    const tools = this.tools()
    if (typeof tools?.execute !== 'function') throw new ScopedToolError('scoped-execution-unavailable')
    const agent = entry.handle.agent
    const exists =
      typeof tools.get === 'function'
        ? tools.get(request.toolName, agent) !== undefined
        : tools.getAll?.(agent).some((tool) => tool.name === request.toolName) === true
    if (!exists) throw new ScopedToolError('tool-not-found')

    const controller = new AbortController()
    let timedOut = false
    let cancelled = false
    const onAbort = (): void => {
      cancelled = true
      controller.abort()
    }
    request.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, request.timeoutMs)
    timer.unref?.()
    entry.active = { controller, callId: request.callId }
    this.activeQuestions.set(agent, {
      callerNodeId: request.callerNodeId,
      callId: request.callId,
      signal: controller.signal,
    })
    try {
      const agents = this.agents()
      const invoke = (): Promise<ProxyToolBatchShape> =>
        tools.execute!({
          calls: [
            {
              type: 'tool-call',
              id: request.callId as ToolCallId,
              name: request.toolName,
              arguments: JSON.stringify(request.arguments),
            },
          ],
          agent,
          signal: controller.signal,
        })
      let stopAbortRace: (() => void) | undefined
      const abortPromise = new Promise<never>((_resolve, reject) => {
        const onAbort = (): void => reject(new Error('aborted'))
        controller.signal.addEventListener('abort', onAbort, { once: true })
        stopAbortRace = () => controller.signal.removeEventListener('abort', onAbort)
      })
      const operation =
        typeof agents?.withInitiator === 'function'
          ? Promise.resolve().then(() => agents.withInitiator!(agent, invoke))
          : invoke()
      let batch: ProxyToolBatchShape
      try {
        batch = await Promise.race([operation, abortPromise])
      } catch (error) {
        if (controller.signal.aborted) {
          // Keep the per-key queue held until the tool operation unwinds. If it does not
          // settle within the grace window, discard the Agent so the next call cannot share it.
          const settled = await settlesWithin(operation, ABORT_SETTLE_GRACE_MS)
          if (!settled) this.discardEntry(entry)
        }
        throw error
      } finally {
        stopAbortRace?.()
      }
      if (timedOut) throw new ScopedToolError('timeout')
      if (cancelled || request.signal?.aborted) throw new ScopedToolError('cancelled')
      const result = batch?.results?.[0]?.result
      if (result === undefined || typeof result !== 'object') throw new ScopedToolError('unavailable')
      if (result.isError === true) {
        return {
          outcome: {
            isError: true,
            error: {
              code: sanitizeToolErrorCode(result.error?.info?.code),
              message: sanitizeToolErrorMessage(result.error?.message),
            },
          },
          binary: [],
          blobs: [],
        }
      }
      if (result.isError !== false) throw new ScopedToolError('unavailable')
      const blocks = Array.isArray(result.content) ? result.content : []
      const value = result.value === undefined ? null : result.value
      return await prepareRemoteToolOutcome({ ctx: this.ctx, blocks, value, signal: controller.signal })
    } catch (error) {
      if (error instanceof ScopedToolError) throw error
      if (timedOut) throw new ScopedToolError('timeout')
      if (cancelled || request.signal?.aborted || controller.signal.aborted) throw new ScopedToolError('cancelled')
      if (error instanceof ToolResultContentError) throw new ScopedToolError(error.code)
      throw new ScopedToolError(
        'unavailable',
        sanitizeToolErrorMessage(error instanceof Error ? error.message : undefined),
      )
    } finally {
      clearTimeout(timer)
      request.signal?.removeEventListener('abort', onAbort)
      if (entry.active?.controller === controller) entry.active = undefined
      if (this.activeQuestions.get(agent)?.callId === request.callId) this.activeQuestions.delete(agent)
    }
  }

  /** Legacy/host question event answerer: only requests from active DevKit execution agents are forwarded. */
  private readonly answerQuestion: UserQuestionAnswerer = async (request, next) => {
    const agent = request?.agent
    if (agent === undefined) return next()
    const active = this.activeQuestions.get(agent)
    if (active === undefined) return next()
    const questions = normalizeRemoteQuestions(request.questions)
    if (questions === undefined) throw new ScopedToolError('needs-approval')
    if (active.signal.aborted) throw new ScopedToolError('cancelled')
    const controller = new AbortController()
    const onActiveAbort = (): void => controller.abort()
    const onRequestAbort = (): void => controller.abort()
    active.signal.addEventListener('abort', onActiveAbort, { once: true })
    request.signal?.addEventListener('abort', onRequestAbort, { once: true })
    try {
      const raw = await this.options.askCaller(active.callerNodeId, active.callId, questions, controller.signal)
      const answer = normalizeRemoteAnswer(raw)
      if (answer === undefined || !answerMatchesQuestions(questions, answer)) {
        throw new ScopedToolError('needs-approval')
      }
      return answer
    } finally {
      active.signal.removeEventListener('abort', onActiveAbort)
      request.signal?.removeEventListener('abort', onRequestAbort)
    }
  }

  /** List tools visible in an ephemeral Agent bound to a preset; falls back to the caller when unavailable. */
  async listTools(scope: string): Promise<readonly CatalogToolShape[]> {
    if (this.disposed) throw new ScopedToolError('unavailable')
    if (scope === '' || scope === 'default') throw new ScopedToolError('invalid-request')
    const existing = this.probes.get(scope)
    let probe: ProbeEntry
    if (existing !== undefined && !existing.disposed) {
      existing.lastUsedAt = this.now()
      probe = existing
    } else {
      if (existing !== undefined) this.probes.delete(scope)
      const pending = this.probeCreating.get(scope)
      if (pending !== undefined) {
        probe = await pending
        if (this.disposed) throw new ScopedToolError('unavailable')
      } else {
        if (this.probes.size >= MAX_PROBES) {
          const oldest = [...this.probes.values()].sort((left, right) => left.lastUsedAt - right.lastUsedAt)[0]
          if (oldest !== undefined) {
            this.probes.delete(oldest.scope)
            await this.disposeProbe(oldest)
          }
        }
        const epoch = this.probeEpoch
        const creation = (async (): Promise<ProbeEntry> => {
          const handle = await this.createAgent(scope)
          if (this.disposed || epoch !== this.probeEpoch) {
            await handle.dispose().catch(() => undefined)
            throw new ScopedToolError('unavailable')
          }
          const probe: ProbeEntry = { scope, handle, lastUsedAt: this.now(), disposed: false }
          this.probes.set(scope, probe)
          return probe
        })()
        this.probeCreating.set(scope, creation)
        try {
          probe = await creation
        } finally {
          if (this.probeCreating.get(scope) === creation) this.probeCreating.delete(scope)
        }
      }
    }
    if (this.disposed) throw new ScopedToolError('unavailable')
    const tools = this.tools()
    if (typeof tools?.getAll !== 'function') throw new ScopedToolError('unavailable')
    return tools.getAll(probe.handle.agent)
  }

  /** Dispose execution entries and probes for a protocol/preset invalidation. */
  async resetPresets(): Promise<void> {
    this.presetEpoch += 1
    this.probeEpoch += 1
    const entries = Array.from(this.entries.values())
    this.entries.clear()
    const probes = Array.from(this.probes.values())
    this.probes.clear()
    this.creating.clear()
    this.probeCreating.clear()
    await Promise.allSettled([
      ...entries.map((entry) => this.disposeEntry(entry)),
      ...probes.map((probe) => this.disposeProbe(probe)),
    ])
  }

  /** Drop execution agents belonging to peers that are no longer online/compatible. */
  retainPeers(onlinePeerIds: ReadonlySet<string>): void {
    const affected = new Set<string>()
    for (const [key, entry] of Array.from(this.entries)) {
      if (onlinePeerIds.has(entry.callerNodeId)) continue
      this.entries.delete(key)
      affected.add(entry.callerNodeId)
      void this.disposeEntry(entry)
    }
    for (const key of Array.from(this.creating.keys())) {
      const nodeId = key.split('\u0000')[0] ?? ''
      if (onlinePeerIds.has(nodeId)) continue
      this.creating.delete(key)
      affected.add(nodeId)
    }
    for (const nodeId of [...this.peerEpochs.keys()]) {
      if (!onlinePeerIds.has(nodeId)) affected.add(nodeId)
    }
    for (const nodeId of affected) this.peerEpochs.set(nodeId, this.peerEpochOf(nodeId) + 1)
  }

  private sweep(): void {
    if (this.disposed) return
    const now = this.now()
    for (const [key, entry] of Array.from(this.entries)) {
      if (entry.inFlight > 0 || entry.disposed) continue
      if (now - entry.lastUsedAt < this.idleTtlMs) continue
      this.entries.delete(key)
      void this.disposeEntry(entry)
    }
    for (const [scope, probe] of Array.from(this.probes)) {
      if (probe.disposed) continue
      if (now - probe.lastUsedAt < this.probeTtlMs) continue
      this.probes.delete(scope)
      void this.disposeProbe(probe)
    }
  }

  async close(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.presetEpoch += 1
    this.probeEpoch += 1
    clearInterval(this.sweepTimer)
    try {
      this.stopQuestions?.()
    } catch {
      // Listener removal is best effort.
    }
    this.stopQuestions = undefined
    const entries = Array.from(this.entries.values())
    this.entries.clear()
    const probes = Array.from(this.probes.values())
    this.probes.clear()
    const creating = [...this.creating.values()]
    this.creating.clear()
    const probeCreating = [...this.probeCreating.values()]
    this.probeCreating.clear()
    this.activeQuestions.clear()
    await Promise.allSettled([
      ...entries.map((entry) => this.disposeEntry(entry)),
      ...probes.map((probe) => this.disposeProbe(probe)),
      ...creating,
      ...probeCreating,
    ])
  }
}
