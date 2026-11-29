import {
  BlockAssembler,
  type GenerateOptions,
  type LlmCallConfig,
  type LlmRuntime,
  type RequestMessage,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  parseUnifiedOrganizationOutput,
  type PreparedUnifiedOrganizationInput,
  type UnifiedOrganizationResult,
} from './prompt.js'

/** Auxiliary attribution only: this does not mark a request as an AgentLoop call. */
declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'dev-kit-session-organization': true
  }
}
export const ORGANIZATION_REQUEST_PURPOSE = 'dev-kit-session-organization' as const
export interface OrganizationModelRoute {
  readonly provider: string
  readonly model: string
}
import type { OrganizationExecutionConfig } from './types.js'
export type { OrganizationExecutionConfig } from './types.js'
export type OrganizationExecutionStage = 'input' | 'prepare' | 'audit' | 'dispatch' | 'parse' | 'terminal'
export type OrganizationExecutionCode =
  | 'invalid-input'
  | 'no-route'
  | 'prepare-failed'
  | 'audit-failed'
  | 'cancelled'
  | 'timeout'
  | 'provider-failed'
  | 'invalid-output'
  | 'tool-call'
  | 'output-limit'
/** Public diagnostics never contain provider text, raw exceptions, prompts or credentials. */
export class OrganizationExecutionError extends Error {
  constructor(
    readonly code: OrganizationExecutionCode,
    readonly stage: OrganizationExecutionStage,
  ) {
    super(`organization:${stage}:${code}`)
  }
}
export interface OrganizationPreparedRequestAudit {
  readonly id: string
  readonly sessionId?: SessionId
  readonly purpose: typeof ORGANIZATION_REQUEST_PURPOSE
  readonly system: string
  readonly messages: readonly RequestMessage[]
  readonly config: Readonly<LlmCallConfig>
  readonly model: OrganizationModelRoute
  readonly sourceSeqs: readonly number[]
}
export interface OrganizationRequestTerminalAudit {
  readonly id: string
  /** An acknowledged prepared write, not proof that an unacknowledged write is absent. */
  readonly preparedAcknowledged: boolean
  /** Request completion only, never a claim that group/title acceptance committed. */
  readonly status: 'succeeded' | 'partial' | 'failed' | 'cancelled' | 'timed-out'
  readonly stage: OrganizationExecutionStage
  readonly code?: OrganizationExecutionCode
  readonly titleStatus?: UnifiedOrganizationResult['title']['status']
  readonly classificationStatus?: UnifiedOrganizationResult['classification']['status']
}
/** Required durable ports. There is no default/no-op audit implementation. */
export interface OrganizationExecutionAudit {
  persistPreparedRequest(record: OrganizationPreparedRequestAudit): Promise<void>
  persistTerminal(record: OrganizationRequestTerminalAudit): Promise<void>
}
/** Closed-vocabulary shape report for an unparseable answer; never model text. */
export interface OrganizationOutputDiagnosis {
  readonly stage: OrganizationExecutionStage
  readonly bytes: number
  readonly fenced: boolean
  readonly braced: boolean
  readonly title: string
  readonly classification: string
  readonly finish: string
  /** How many non-answer blocks (tool calls) the stream carried; 0 means none. */
  readonly toolBlocks: number
}
export interface OrganizationExecutionDependencies {
  readonly llm: Pick<LlmRuntime, 'prepareCall'>
  readonly audit: OrganizationExecutionAudit
  /** Optional safe diagnostics sink for unparseable provider answers. */
  readonly diagnose?: (report: OrganizationOutputDiagnosis) => void
  /** Monotonic elapsed-time source; timers may be delayed on the shared event loop. */
  readonly now?: () => number
}
export interface OrganizationExecutionRequest {
  readonly id: string
  readonly sessionId?: SessionId
  readonly mainRoute?: OrganizationModelRoute
  readonly prepared: PreparedUnifiedOrganizationInput
  /** Shared-job cancellation, never a title waiter's private cancellation. */
  readonly signal?: AbortSignal
}
export interface OrganizationExecutionResult {
  readonly id: string
  readonly model: OrganizationModelRoute
  readonly messageSeqs: readonly number[]
  readonly result: UnifiedOrganizationResult
}
const textBytes = (text: string): number => Buffer.byteLength(text, 'utf8')
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0
const routeString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && !value.includes('\0')
function fail(code: OrganizationExecutionCode, stage: OrganizationExecutionStage): never {
  throw new OrganizationExecutionError(code, stage)
}

export function resolveOrganizationRoute(
  config: OrganizationExecutionConfig,
  mainRoute?: OrganizationModelRoute,
): OrganizationModelRoute {
  const paired = config.provider !== undefined || config.model !== undefined
  if (paired && (!routeString(config.provider) || !routeString(config.model))) fail('invalid-input', 'input')
  const route = paired ? { provider: config.provider!, model: config.model! } : mainRoute
  if (!route || !routeString(route.provider) || !routeString(route.model)) fail('no-route', 'input')
  return Object.freeze({ provider: route.provider, model: route.model })
}

/** Execute exactly one captured-generation call, with acknowledged owned audit before dispatch. */
export async function executeOrganizationRequest(
  dependencies: OrganizationExecutionDependencies,
  config: OrganizationExecutionConfig,
  request: OrganizationExecutionRequest,
): Promise<OrganizationExecutionResult> {
  if (!routeString(request.id)) fail('invalid-input', 'input')
  // Capture policy and identity before awaits; volatile edits belong to a new job generation.
  config = Object.freeze({ ...config })
  const id = request.id,
    sessionId = request.sessionId
  const now = dependencies.now ?? (() => performance.now())
  const started = now()
  const controller = new AbortController()
  const signal = request.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, request.signal])
  let stage: OrganizationExecutionStage = 'input',
    acknowledged = false,
    timer: ReturnType<typeof setTimeout> | undefined
  let result: OrganizationExecutionResult | undefined, failure: OrganizationExecutionError | undefined
  const check = (): void => {
    if (positive(config.timeoutMs) && now() - started >= config.timeoutMs)
      controller.abort(new OrganizationExecutionError('timeout', stage))
    if (signal.aborted) {
      const timedOut =
        controller.signal.reason instanceof OrganizationExecutionError && controller.signal.reason.code === 'timeout'
      fail(timedOut ? 'timeout' : 'cancelled', stage)
    }
  }
  try {
    if (
      !positive(config.maxInputBytes) ||
      config.maxInputBytes > 1024 * 1024 ||
      !positive(config.maxOutputBytes) ||
      config.maxOutputBytes > 1024 * 1024 ||
      !positive(config.maxOutputTokens) ||
      !positive(config.timeoutMs) ||
      config.timeoutMs > 2147483647
    )
      fail('invalid-input', stage)
    timer = setTimeout(() => controller.abort(new OrganizationExecutionError('timeout', stage)), config.timeoutMs)
    timer.unref?.()
    check()
    const input = request.prepared
    if (
      typeof input.system !== 'string' ||
      input.system.length === 0 ||
      textBytes(input.system) > 16 * 1024 ||
      typeof input.input !== 'string' ||
      textBytes(input.input) > config.maxInputBytes ||
      !Array.isArray(input.messageSeqs) ||
      input.messageSeqs.length < 1 ||
      input.messageSeqs.length > 7 ||
      input.messageSeqs.some(
        (seq, index) =>
          !Number.isSafeInteger(seq) ||
          seq < 0 ||
          Object.is(seq, -0) ||
          (index > 0 && seq <= input.messageSeqs[index - 1]!),
      )
    )
      fail('invalid-input', stage)
    try {
      const value: unknown = JSON.parse(input.input)
      if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('invalid-input', stage)
      const body = value as Record<string, unknown>
      if (
        !Array.isArray(body.humanMessages) ||
        body.humanMessages.length !== input.messageSeqs.length ||
        body.humanMessages.some((message: unknown, index: number) => {
          if (!message || typeof message !== 'object' || Array.isArray(message)) return true
          const human = message as Record<string, unknown>
          return (
            human.seq !== input.messageSeqs[index] || typeof human.text !== 'string' || human.text.trim().length === 0
          )
        })
      )
        fail('invalid-input', stage)
    } catch {
      fail('invalid-input', stage)
    }
    const route = resolveOrganizationRoute(config, request.mainRoute)
    const system = input.system,
      preparedOptions = structuredClone(input.options)
    const sourceSeqs = Object.freeze([...input.messageSeqs])
    // Identity-free one-shot user input is public and does not fabricate a durable human message.
    const messages: RequestMessage[] = [{ role: 'user', content: [{ type: 'text', text: input.input }] }]
    Object.freeze(messages[0]!.content[0])
    Object.freeze(messages[0]!.content)
    Object.freeze(messages[0])
    Object.freeze(messages)
    stage = 'prepare'
    const call = await dependencies.llm.prepareCall(
      { ...route, maxTokens: config.maxOutputTokens },
      signal,
      (controls, model) => {
        const effort = model.reasoning?.efforts[0]?.id
        return {
          ...controls,
          maxTokens: config.maxOutputTokens,
          ...(effort === undefined ? {} : { reasoningEffort: effort }),
        }
      },
    )
    check()
    if (
      call.config.provider !== route.provider ||
      call.config.model !== route.model ||
      call.config.maxTokens !== config.maxOutputTokens
    )
      fail('prepare-failed', stage)
    const finalConfig: LlmCallConfig = Object.freeze({
      ...call.config,
      ...(call.config.stop === undefined ? {} : { stop: Object.freeze([...call.config.stop]) as unknown as string[] }),
    })
    const options: GenerateOptions = Object.freeze({
      ...finalConfig,
      messages,
      system,
      purpose: ORGANIZATION_REQUEST_PURPOSE,
      signal,
      ...(sessionId === undefined ? {} : { sessionId }),
    })
    stage = 'audit'
    await dependencies.audit.persistPreparedRequest(
      Object.freeze({
        id,
        purpose: ORGANIZATION_REQUEST_PURPOSE,
        system,
        messages,
        config: finalConfig,
        model: route,
        sourceSeqs,
        ...(sessionId === undefined ? {} : { sessionId }),
      }),
    )
    acknowledged = true
    check()
    stage = 'dispatch'
    const assembler = new BlockAssembler()
    // `other` is any block that is not the answer — a tool call, most often. It is
    // budgeted and ignored: the contract is the final text, not the absence of tools.
    const blocks = new Map<
      number,
      { bytes: number; closed: boolean; kind: 'text' | 'reasoning' | 'other' | undefined }
    >()
    let toolBlocks = 0
    let sawToolFinish = false
    let size = 0,
      chunks = 0,
      finished = false
    const admit = (chunk: StreamChunk): void => {
      if (++chunks > 10000) fail('output-limit', stage)
      if (finished && chunk.type !== 'usage') fail('invalid-output', stage)
      if (chunk.type === 'finish') {
        finished = true
        if (chunk.reason.kind === 'tool-calls') {
          // The model chose to call a tool instead of answering. Any text it did emit
          // is still usable; with no text this is its own outcome, not a bad stream.
          sawToolFinish = true
          return
        }
        if (chunk.reason.kind !== 'stop')
          fail(
            chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted'
              ? 'provider-failed'
              : chunk.reason.kind === 'max-tokens'
                ? 'output-limit'
                : 'invalid-output',
            stage,
          )
        return
      }
      if (chunk.type === 'usage') return
      if (!Number.isSafeInteger(chunk.index) || chunk.index < 0 || Object.is(chunk.index, -0))
        fail('invalid-output', stage)
      const previous = blocks.get(chunk.index) ?? { bytes: 0, closed: false, kind: undefined }
      if (!blocks.has(chunk.index) && blocks.size >= 64) fail('output-limit', stage)
      let nextSize = previous.bytes,
        closed = previous.closed,
        kind = previous.kind
      switch (chunk.type) {
        case 'block-start':
          kind = chunk.blockType === 'text' || chunk.blockType === 'reasoning' ? chunk.blockType : 'other'
          if (kind === 'other') toolBlocks++
          break
        case 'text-delta':
        case 'reasoning-delta':
          if (typeof chunk.text !== 'string') fail('invalid-output', stage)
          kind = chunk.type === 'text-delta' ? 'text' : 'reasoning'
          // Scratchpad is not the answer, but still consumes the bounded stream budget.
          if (!closed) nextSize += textBytes(chunk.text)
          break
        case 'block-end':
          if (!chunk.block) fail('invalid-output', stage)
          if (chunk.block.type !== 'text' && chunk.block.type !== 'reasoning') {
            // A tool result is not the answer: close the block and move on.
            kind = 'other'
            toolBlocks++
            closed = true
            break
          }
          if (typeof chunk.block.text !== 'string') fail('invalid-output', stage)
          kind = chunk.block.type
          if (!closed) {
            nextSize = Math.max(previous.bytes, textBytes(chunk.block.text))
            closed = true
          }
          break
        case 'tool-call-delta':
          // The model may attempt a tool call even when none were offered. It is not
          // the answer, so it costs budget and is otherwise ignored.
          kind = 'other'
          if (!closed) nextSize += textBytes(chunk.argumentsDelta)
          break
        default:
          fail('invalid-output', stage)
      }
      // The native assembler infers missing starts, but does not enforce kind identity.
      // Fence open indices here so reasoning cannot be appended to a text answer.
      if (
        !previous.closed &&
        previous.kind !== undefined &&
        kind !== 'other' &&
        previous.kind !== 'other' &&
        kind !== previous.kind
      )
        fail('invalid-output', stage)
      size += nextSize - previous.bytes
      if (size > config.maxOutputBytes) fail('output-limit', stage)
      blocks.set(chunk.index, { bytes: nextSize, closed, kind: previous.closed ? previous.kind : kind })
    }
    for await (const chunk of call.stream(options)) {
      check()
      admit(chunk)
      assembler.push(chunk)
    }
    check()
    if (!finished) fail('invalid-output', stage)
    // A truncated answer is a budget outcome, not a malformed one: report it as
    // such so the caller's retry/budget accounting stays truthful.
    if (assembler.finish.kind !== 'stop' && assembler.finish.kind !== 'tool-calls') fail('invalid-output', stage)
    const content = assembler.blocks()
    // Reasoning is scratchpad and tool blocks are not answers; only text is the answer.
    const output = content.map((block) => (block.type === 'text' ? block.text : '')).join('')
    if (!output.trim() && (sawToolFinish || toolBlocks > 0)) fail('tool-call', stage)
    if (textBytes(output) > config.maxOutputBytes) fail('output-limit', stage)
    stage = 'parse'
    const parsed = parseUnifiedOrganizationOutput(output, {
      ...preparedOptions,
      maxOutputBytes: Math.min(preparedOptions.maxOutputBytes ?? config.maxOutputBytes, config.maxOutputBytes),
    })
    const groupAccepted = parsed.classification.status === 'valid'
    if (parsed.title.status !== 'valid' && !groupAccepted) {
      // Closed-vocabulary shape report only: never the prompt or the model text.
      dependencies.diagnose?.({
        stage,
        bytes: textBytes(output),
        fenced: output.trimStart().startsWith('```'),
        braced: output.includes('{'),
        title: parsed.title.status,
        classification: parsed.classification.status,
        finish: assembler.finish.kind,
        toolBlocks,
      })
      fail('invalid-output', stage)
    }
    check()
    Object.freeze(parsed.title)
    if (parsed.classification.status === 'valid') Object.freeze(parsed.classification.decision)
    Object.freeze(parsed.classification)
    Object.freeze(parsed)
    result = Object.freeze({ id, model: route, messageSeqs: sourceSeqs, result: parsed })
  } catch (error) {
    if (error instanceof OrganizationExecutionError) failure = error
    else if (signal.aborted) {
      try {
        check()
      } catch (cancelled) {
        failure = cancelled as OrganizationExecutionError
      }
    } else
      failure = new OrganizationExecutionError(
        stage === 'input'
          ? 'invalid-input'
          : stage === 'audit'
            ? 'audit-failed'
            : stage === 'prepare'
              ? 'prepare-failed'
              : stage === 'parse'
                ? 'invalid-output'
                : 'provider-failed',
        stage,
      )
  }
  try {
    const terminal: OrganizationRequestTerminalAudit = failure
      ? {
          id,
          preparedAcknowledged: acknowledged,
          status: failure.code === 'timeout' ? 'timed-out' : failure.code === 'cancelled' ? 'cancelled' : 'failed',
          stage: failure.stage,
          code: failure.code,
        }
      : {
          id,
          preparedAcknowledged: acknowledged,
          status:
            result!.result.title.status === 'invalid' || result!.result.classification.status === 'invalid'
              ? 'partial'
              : 'succeeded',
          stage: 'parse',
          titleStatus: result!.result.title.status,
          classificationStatus: result!.result.classification.status,
        }
    await dependencies.audit.persistTerminal(Object.freeze(terminal))
    if (failure) throw failure
    stage = 'terminal'
    check()
    return result!
  } catch (error) {
    if (error instanceof OrganizationExecutionError) throw error
    throw new OrganizationExecutionError('audit-failed', 'terminal')
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    controller.abort(new OrganizationExecutionError('cancelled', 'terminal'))
  }
}
