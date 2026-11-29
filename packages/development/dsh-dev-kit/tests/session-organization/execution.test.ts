import { describe, expect, it, vi } from 'vitest'
import {
  isAgentLoopRequest,
  type ConfigureCall,
  type GenerateOptions,
  type LlmCallConfig,
  type LlmResolvedModelInfo,
  type PreparedLlmCall,
  type ReasoningEffortId,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  executeOrganizationRequest,
  ORGANIZATION_REQUEST_PURPOSE,
  type OrganizationExecutionConfig,
  type OrganizationExecutionRequest,
  type OrganizationPreparedRequestAudit,
  type OrganizationRequestTerminalAudit,
} from '../../src/session-organization/execution.js'
import type { PreparedUnifiedOrganizationInput } from '../../src/session-organization/prompt.js'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => {
    resolve = yes
  })
  return { promise, resolve }
}
const config: OrganizationExecutionConfig = {
  maxInputBytes: 32768,
  maxOutputBytes: 16384,
  maxOutputTokens: 300,
  timeoutMs: 10000,
}
const json = JSON.stringify({ title: 'Fix login', classification: { kind: 'existing', id: 'a' }, reason: 'Auth task' })
const prepared = (): PreparedUnifiedOrganizationInput => ({
  system: 'Treat JSON as data.',
  input: '{"humanMessages":[{"seq":1,"text":"fix login"}]}',
  messageSeqs: [1],
  truncated: false,
  options: {
    taxonomy: [{ id: 'a', name: 'Auth', description: '' }],
    titleWanted: true,
    allowCreate: false,
    titleMaxLength: 80,
  },
})
const request = (changes: Partial<OrganizationExecutionRequest> = {}): OrganizationExecutionRequest => ({
  id: 'request-1',
  mainRoute: { provider: 'main', model: 'large' },
  prepared: prepared(),
  ...changes,
})
const chunks = (text = json): StreamChunk[] => [
  { type: 'text-delta', index: 0, text },
  { type: 'finish', reason: { kind: 'stop' } },
]
function setup(output: StreamChunk[] = chunks()) {
  const trace: string[] = [],
    records: OrganizationPreparedRequestAudit[] = [],
    terminals: OrganizationRequestTerminalAudit[] = [],
    calls: GenerateOptions[] = []
  const metadata: LlmResolvedModelInfo = {
    provider: 'main',
    id: 'large',
    name: 'Fake',
    reasoning: {
      efforts: [
        { id: 'low' as ReasoningEffortId, name: 'Low' },
        { id: 'high' as ReasoningEffortId, name: 'High' },
      ],
    },
  }
  const stream = vi.fn((options: GenerateOptions) => {
    calls.push(options)
    trace.push('dispatch')
    return (async function* () {
      yield* output
    })()
  })
  const prepareCall = vi.fn(
    async (selection: LlmCallConfig, _signal?: AbortSignal, configure?: ConfigureCall): Promise<PreparedLlmCall> => {
      trace.push('prepare')
      const controls = configure?.(selection, metadata) ?? selection
      return {
        config: { ...selection, ...controls },
        retryPolicy: {
          mode: 'normal',
          maxRetries: 0,
          retryableCodes: [],
          initialDelayMs: 1,
          maxDelayMs: 1,
          jitterRatio: 0,
        },
        adapterDefaults: {},
        stream,
      }
    },
  )
  const audit = {
    persistPreparedRequest: vi.fn(async (record: OrganizationPreparedRequestAudit) => {
      trace.push('prepared-audit')
      records.push(record)
    }),
    persistTerminal: vi.fn(async (record: OrganizationRequestTerminalAudit) => {
      trace.push('terminal-audit')
      terminals.push(record)
    }),
  }
  return {
    dependencies: { llm: { prepareCall }, audit },
    prepareCall,
    stream,
    metadata,
    calls,
    records,
    terminals,
    trace,
    audit,
  }
}

describe('owned Unified auxiliary execution', () => {
  it('captures route/least effort/fixed cap and awaits exact durable audit before one prepared dispatch', async () => {
    const fake = setup(),
      gate = deferred(),
      started = deferred()
    fake.audit.persistPreparedRequest.mockImplementationOnce(async (record) => {
      fake.records.push(record)
      started.resolve()
      await gate.promise
    })
    const parent = new AbortController()
    const result = executeOrganizationRequest(
      fake.dependencies,
      { ...config, provider: 'aux', model: 'small' },
      request({ signal: parent.signal }),
    )
    await started.promise
    expect(fake.stream).not.toHaveBeenCalled()
    gate.resolve()
    const answer = await result
    expect(fake.prepareCall).toHaveBeenCalledTimes(1)
    expect(fake.stream).toHaveBeenCalledTimes(1)
    expect(fake.calls[0]).toMatchObject({
      provider: 'aux',
      model: 'small',
      maxTokens: 300,
      reasoningEffort: 'low',
      purpose: ORGANIZATION_REQUEST_PURPOSE,
      system: 'Treat JSON as data.',
    })
    expect(fake.calls[0]?.signal).not.toBe(parent.signal)
    expect(isAgentLoopRequest(fake.calls[0]!)).toBe(false)
    expect(fake.records[0]).toMatchObject({
      id: 'request-1',
      sourceSeqs: [1],
      model: { provider: 'aux', model: 'small' },
      config: { provider: 'aux', model: 'small', maxTokens: 300, reasoningEffort: 'low' },
    })
    expect(fake.records[0]?.messages).toEqual(fake.calls[0]?.messages)
    expect(fake.records[0]?.messages[0]).not.toHaveProperty('source')
    expect(Object.isFrozen(fake.records[0]?.messages)).toBe(true)
    expect(answer.result.title).toEqual({ status: 'valid', value: 'Fix login' })
    expect(fake.terminals[0]).toMatchObject({ status: 'succeeded', preparedAcknowledged: true })
  })

  it('uses only the logged route when no explicit pair is supplied and allows non-reasoning metadata', async () => {
    const fake = setup()
    delete fake.metadata.reasoning
    await executeOrganizationRequest(fake.dependencies, config, request())
    expect(fake.records[0]?.config).not.toHaveProperty('reasoningEffort')
    expect(fake.calls[0]).toMatchObject({ provider: 'main', model: 'large' })
    const missing = setup()
    await expect(
      executeOrganizationRequest(
        missing.dependencies,
        config,
        request({ mainRoute: undefined } as unknown as Partial<OrganizationExecutionRequest>),
      ),
    ).rejects.toMatchObject({ code: 'no-route', stage: 'input' })
    expect(missing.prepareCall).not.toHaveBeenCalled()
  })

  it('fails audit before dispatch and emits no raw failure text', async () => {
    const fake = setup()
    fake.audit.persistPreparedRequest.mockRejectedValueOnce(new Error('secret credential from medium'))
    await expect(executeOrganizationRequest(fake.dependencies, config, request())).rejects.toMatchObject({
      code: 'audit-failed',
      stage: 'audit',
      message: 'organization:audit:audit-failed',
    })
    expect(fake.stream).not.toHaveBeenCalled()
    expect(fake.terminals[0]).toMatchObject({ status: 'failed', code: 'audit-failed', preparedAcknowledged: false })
    expect(JSON.stringify(fake.terminals)).not.toContain('secret')
  })

  it('captures volatile policy/options before async preparation and keeps audit equal to dispatch', async () => {
    const fake = setup(),
      gate = deferred(),
      started = deferred()
    const originalPrepare = fake.prepareCall.getMockImplementation()!
    fake.prepareCall.mockImplementationOnce(async (...args) => {
      started.resolve()
      await gate.promise
      return originalPrepare(...args)
    })
    const policy = { ...config },
      input = prepared(),
      req = request({ prepared: input })
    const pending = executeOrganizationRequest(fake.dependencies, policy, req)
    await started.promise
    policy.maxOutputTokens = 999
    ;(input.options as { titleWanted: boolean }).titleWanted = false
    ;(req as { id: string }).id = 'mutated'
    gate.resolve()
    const result = await pending
    expect(result.id).toBe('request-1')
    expect(result.result.title.status).toBe('valid')
    expect(fake.calls[0]?.maxTokens).toBe(300)
    expect(fake.records[0]?.config.maxTokens).toBe(300)
  })

  it('cancel during preparation/audit/stream prevents late dispatch or acceptance and drains cooperatively', async () => {
    for (const boundary of ['prepare', 'audit', 'stream'] as const) {
      const fake = setup(),
        gate = deferred(),
        started = deferred(),
        cancel = new AbortController()
      if (boundary === 'prepare') {
        const original = fake.prepareCall.getMockImplementation()!
        fake.prepareCall.mockImplementationOnce(async (...args) => {
          started.resolve()
          await gate.promise
          return original(...args)
        })
      } else if (boundary === 'audit')
        fake.audit.persistPreparedRequest.mockImplementationOnce(async (record) => {
          fake.records.push(record)
          started.resolve()
          await gate.promise
        })
      else
        fake.stream.mockImplementationOnce(() =>
          (async function* () {
            started.resolve()
            await gate.promise
            yield* chunks()
          })(),
        )
      const pending = executeOrganizationRequest(fake.dependencies, config, request({ signal: cancel.signal }))
      await started.promise
      cancel.abort(new Error('private cancellation detail'))
      gate.resolve()
      await expect(pending).rejects.toMatchObject({ code: 'cancelled' })
      if (boundary !== 'stream') expect(fake.stream).not.toHaveBeenCalled()
      expect(fake.terminals[0]?.status).toBe('cancelled')
    }
  })

  it('rejects pre-abort and a delayed timer late success using monotonic elapsed time', async () => {
    const pre = setup(),
      cancelled = new AbortController()
    cancelled.abort()
    await expect(
      executeOrganizationRequest(pre.dependencies, config, request({ signal: cancelled.signal })),
    ).rejects.toMatchObject({ code: 'cancelled' })
    expect(pre.prepareCall).not.toHaveBeenCalled()
    let clock = 0
    const fake = setup()
    fake.stream.mockImplementationOnce(() =>
      (async function* () {
        clock = 10001
        yield* chunks()
      })(),
    )
    await expect(
      executeOrganizationRequest({ ...fake.dependencies, now: () => clock }, config, request()),
    ).rejects.toMatchObject({ code: 'timeout' })
    expect(fake.terminals[0]?.status).toBe('timed-out')
  })

  it('uses canonical block-end assembly without double-counting text or accepting closed-block stragglers', async () => {
    const fake = setup([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: json.slice(0, 5) },
      { type: 'text-delta', index: 0, text: json.slice(5) },
      { type: 'block-end', index: 0, block: { type: 'text', text: json } },
      { type: 'text-delta', index: 0, text: 'ignored closed-block text' },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    const result = await executeOrganizationRequest(
      fake.dependencies,
      { ...config, maxOutputBytes: Buffer.byteLength(json) },
      request(),
    )
    expect(result.result.title).toEqual({ status: 'valid', value: 'Fix login' })
  })

  it('owns a timer deadline during cooperative async preparation', async () => {
    vi.useFakeTimers()
    try {
      const fake = setup(),
        started = deferred()
      fake.prepareCall.mockImplementationOnce(
        (_config, signal) =>
          new Promise((_resolve, reject) => {
            signal!.addEventListener('abort', () => reject(new Error('private aborted preparation')), { once: true })
            started.resolve()
          }),
      )
      const pending = executeOrganizationRequest(fake.dependencies, { ...config, timeoutMs: 10 }, request())
      const rejection = expect(pending).rejects.toMatchObject({ code: 'timeout', stage: 'prepare' })
      await started.promise
      await vi.advanceTimersByTimeAsync(11)
      await rejection
      expect(fake.stream).not.toHaveBeenCalled()
      expect(fake.terminals[0]).toMatchObject({ status: 'timed-out', stage: 'prepare' })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['full-boundaries', 'delta-only', 'end-only'] as const)(
    'accepts reasoning plus a text decision, without parsing scratchpad JSON (%s)',
    async (form) => {
      const thought = '{"classification":{"kind":"existing","id":"not-a-real-category"}}'
      const reasoning: StreamChunk[] =
        form === 'full-boundaries'
          ? [
              { type: 'block-start', index: 0, blockType: 'reasoning' },
              { type: 'reasoning-delta', index: 0, text: thought.slice(0, 10) },
              { type: 'reasoning-delta', index: 0, text: thought.slice(10) },
              { type: 'block-end', index: 0, block: { type: 'reasoning', text: thought } },
              // A closed-block delta is ignored, as in the native assembler.
              { type: 'reasoning-delta', index: 0, text: 'ignored late scratchpad' },
            ]
          : form === 'delta-only'
            ? [{ type: 'reasoning-delta', index: 0, text: thought }]
            : [{ type: 'block-end', index: 0, block: { type: 'reasoning', text: thought } }]
      const fake = setup([
        ...reasoning,
        { type: 'block-start', index: 1, blockType: 'text' },
        { type: 'text-delta', index: 1, text: json },
        { type: 'block-end', index: 1, block: { type: 'text', text: json } },
        { type: 'finish', reason: { kind: 'stop' } },
      ])
      const answer = await executeOrganizationRequest(
        fake.dependencies,
        { ...config, maxOutputBytes: Buffer.byteLength(thought) + Buffer.byteLength(json) },
        request(),
      )
      expect(answer.result.title).toEqual({ status: 'valid', value: 'Fix login' })
      expect(answer.result.classification).toMatchObject({ status: 'valid', decision: { kind: 'existing', id: 'a' } })
      expect(fake.terminals[0]).toMatchObject({ status: 'succeeded', preparedAcknowledged: true })
      expect(JSON.stringify(fake.terminals)).not.toContain('not-a-real-category')
    },
  )
  it.each(['delta', 'canonical-end'] as const)('bounds reasoning before assembly can grow (%s)', async (form) => {
    const output: StreamChunk[] =
      form === 'delta'
        ? [{ type: 'reasoning-delta', index: 0, text: 'x'.repeat(101) }]
        : [{ type: 'block-end', index: 0, block: { type: 'reasoning', text: 'x'.repeat(101) } }]
    const fake = setup(output)
    await expect(
      executeOrganizationRequest(fake.dependencies, { ...config, maxOutputBytes: 100 }, request()),
    ).rejects.toMatchObject({ code: 'output-limit', stage: 'dispatch' })
  })
  it('ignores tool-call traffic and still reads the answer text', async () => {
    // The provider may stream a tool call even though this request offers no tools.
    // That is not the answer, and it must not fail an otherwise valid classification.
    const fake = setup([
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: 'call-1' as never, argumentsDelta: '{"path":' },
      { type: 'tool-call-delta', index: 0, id: 'call-1' as never, argumentsDelta: '"a"}' },
      {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id: 'call-1' as never, name: 'read', arguments: '{}' } as never,
      },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: json },
      { type: 'block-end', index: 1, block: { type: 'text', text: json } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    const answer = await executeOrganizationRequest(fake.dependencies, config, request())
    expect(answer.result.title).toEqual({ status: 'valid', value: 'Fix login' })
    expect(answer.result.classification).toMatchObject({ status: 'valid', decision: { kind: 'existing', id: 'a' } })
  })
  it('reads the answer when the model also chose to call a tool', async () => {
    const fake = setup([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: json },
      { type: 'block-end', index: 0, block: { type: 'text', text: json } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ])
    const answer = await executeOrganizationRequest(fake.dependencies, config, request())
    expect(answer.result.title).toEqual({ status: 'valid', value: 'Fix login' })
  })
  it('reports a tool-only answer as its own outcome, not a malformed stream', async () => {
    const fake = setup([
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: 'call-1' as never, argumentsDelta: '{}' },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ])
    await expect(executeOrganizationRequest(fake.dependencies, config, request())).rejects.toMatchObject({
      code: 'tool-call',
    })
  })
  it('still rejects a stream whose only content is a tool call', async () => {
    const fake = setup([
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: 'call-1' as never, argumentsDelta: '{}' },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    await expect(executeOrganizationRequest(fake.dependencies, config, request())).rejects.toMatchObject({
      code: 'tool-call',
    })
  })
  it('rejects a stopped reasoning-only answer rather than using it as the decision', async () => {
    const fake = setup([
      { type: 'reasoning-delta', index: 0, text: json },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    await expect(executeOrganizationRequest(fake.dependencies, config, request())).rejects.toMatchObject({
      code: 'invalid-output',
      stage: 'parse',
    })
  })
  it('rejects active-index kind conflicts and malformed reasoning payloads before assembly', async () => {
    const outputs: StreamChunk[][] = [
      [
        { type: 'block-start', index: 0, blockType: 'text' },
        { type: 'reasoning-delta', index: 0, text: json },
      ],
      [
        { type: 'reasoning-delta', index: 0, text: 'thought' },
        { type: 'text-delta', index: 0, text: json },
      ],
      [
        { type: 'block-start', index: 0, blockType: 'reasoning' },
        { type: 'block-end', index: 0, block: { type: 'text', text: json } },
      ],
      [{ type: 'reasoning-delta', index: 0, text: undefined } as unknown as StreamChunk],
      [
        {
          type: 'block-end',
          index: 0,
          block: { type: 'reasoning', summary: 'not the rc.5 field' },
        } as unknown as StreamChunk,
      ],
      [{ type: 'text-delta', index: -0, text: json }],
    ]
    for (const output of outputs) {
      const fake = setup([...output, { type: 'finish', reason: { kind: 'stop' } }])
      await expect(executeOrganizationRequest(fake.dependencies, config, request())).rejects.toMatchObject({
        code: 'invalid-output',
        stage: 'dispatch',
      })
    }
  })
  it('counts UTF-8 reasoning together with text and still refuses a truncated final answer', async () => {
    const thought = '思考'
    const output: StreamChunk[] = [
      { type: 'reasoning-delta', index: 0, text: thought },
      { type: 'text-delta', index: 1, text: json },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    const bytes = Buffer.byteLength(thought) + Buffer.byteLength(json)
    await expect(
      executeOrganizationRequest(setup(output).dependencies, { ...config, maxOutputBytes: bytes }, request()),
    ).resolves.toHaveProperty('result.classification.status', 'valid')
    await expect(
      executeOrganizationRequest(setup(output).dependencies, { ...config, maxOutputBytes: bytes - 1 }, request()),
    ).rejects.toMatchObject({ code: 'output-limit', stage: 'dispatch' })
    const limited = [...output.slice(0, -1), { type: 'finish', reason: { kind: 'max-tokens' } }] as StreamChunk[]
    await expect(executeOrganizationRequest(setup(limited).dependencies, config, request())).rejects.toMatchObject({
      code: 'output-limit',
      stage: 'dispatch',
    })
  })
  it('requires explicit stop and a text decision, rejecting tools/maxTokens/errors', async () => {
    const outputs: StreamChunk[][] = [
      [{ type: 'text-delta', index: 0, text: json }],
      [{ type: 'block-start', index: 0, blockType: 'tool-call' }],
      [{ type: 'reasoning-delta', index: 0, text: 'private reasoning' }],
      [{ type: 'finish', reason: { kind: 'max-tokens' } }],
      [{ type: 'finish', reason: { kind: 'tool-calls' } }],
      [
        {
          type: 'finish',
          reason: { kind: 'error', failure: { code: 'private-code', message: 'private provider error' } },
        },
      ],
      [...chunks(), { type: 'text-delta', index: 0, text: 'late' }],
    ]
    for (const output of outputs) {
      const fake = setup(output)
      await expect(executeOrganizationRequest(fake.dependencies, config, request())).rejects.toHaveProperty('code')
      expect(fake.terminals[0]?.status).toBe('failed')
      expect(JSON.stringify(fake.terminals)).not.toContain('private')
    }
  })

  it('reports a truncated answer as output-limit rather than a malformed one', async () => {
    const truncated = setup([{ type: 'finish', reason: { kind: 'max-tokens' } }])
    await expect(executeOrganizationRequest(truncated.dependencies, config, request())).rejects.toHaveProperty(
      'code',
      'output-limit',
    )
  })

  it('refuses source-seq attribution that does not match the exact framed human fragments', async () => {
    const fake = setup(),
      input = prepared()
    const mismatched = { ...input, input: '{"humanMessages":[{"seq":2,"text":"different source"}]}' }
    await expect(
      executeOrganizationRequest(fake.dependencies, config, request({ prepared: mismatched })),
    ).rejects.toMatchObject({ code: 'invalid-input', stage: 'input' })
    expect(fake.prepareCall).not.toHaveBeenCalled()
    expect(fake.stream).not.toHaveBeenCalled()
  })

  it('bounds JSON input, streamed/final output and block count before assembly grows', async () => {
    const small = setup()
    await expect(
      executeOrganizationRequest(small.dependencies, { ...config, maxInputBytes: 2 }, request()),
    ).rejects.toMatchObject({ code: 'invalid-input' })
    expect(small.prepareCall).not.toHaveBeenCalled()
    const delta = setup(chunks('x'.repeat(1000)))
    await expect(
      executeOrganizationRequest(delta.dependencies, { ...config, maxOutputBytes: 100 }, request()),
    ).rejects.toMatchObject({ code: 'output-limit' })
    const final = setup([
      { type: 'text-delta', index: 0, text: '{}' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'x'.repeat(1000) } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    await expect(
      executeOrganizationRequest(final.dependencies, { ...config, maxOutputBytes: 100 }, request()),
    ).rejects.toMatchObject({ code: 'output-limit' })
    const blocks = setup(
      Array.from({ length: 65 }, (_, index) => ({ type: 'block-start' as const, index, blockType: 'text' as const })),
    )
    await expect(executeOrganizationRequest(blocks.dependencies, config, request())).rejects.toMatchObject({
      code: 'output-limit',
    })
  })

  it('rejects malformed output and accepts a title-only request without a lock override', async () => {
    const input = prepared()
    const malformed = setup(chunks('not JSON'))
    await expect(
      executeOrganizationRequest(malformed.dependencies, config, request({ prepared: input })),
    ).rejects.toMatchObject({ code: 'invalid-output' })
    // Without the retired lock a title-only request is ordinary work, not invalid input.
    ;(input.options as { titleWanted: boolean }).titleWanted = false
    const titleOnly = setup(chunks(JSON.stringify({ title: null, classification: { kind: 'keep' }, reason: 'r' })))
    const result = await executeOrganizationRequest(titleOnly.dependencies, config, request({ prepared: input }))
    expect(result.result.title).toEqual({ status: 'not-requested' })
  })

  it('keeps partial channel validation and does not misreport failed terminal durability as success', async () => {
    const partial = setup(
      chunks(
        JSON.stringify({ title: 'Valid title', classification: { kind: 'existing', id: 'missing' }, reason: 'r' }),
      ),
    )
    const result = await executeOrganizationRequest(partial.dependencies, config, request())
    expect(result.result.title.status).toBe('valid')
    expect(result.result.classification.status).toBe('invalid')
    expect(partial.terminals[0]?.status).toBe('partial')
    const bad = setup(chunks('not json'))
    await expect(executeOrganizationRequest(bad.dependencies, config, request())).rejects.toMatchObject({
      code: 'invalid-output',
    })
    const terminal = setup()
    terminal.audit.persistTerminal.mockRejectedValueOnce(new Error('medium secret'))
    await expect(executeOrganizationRequest(terminal.dependencies, config, request())).rejects.toMatchObject({
      code: 'audit-failed',
      stage: 'terminal',
    })
  })
})
