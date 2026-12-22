import { afterEach, describe, expect, it, vi } from 'vitest'
import { ScopedToolExecutor } from '../../src/network/scoped-tool-executor.js'

type QuestionListener = (request: any, next: () => Promise<unknown>) => Promise<unknown>

interface FakeAgent {
  id: string
  session: { id: string; header: Record<string, unknown> }
  preset?: string
  disposed: number
}

const executors: ScopedToolExecutor[] = []

afterEach(async () => {
  await Promise.all(executors.splice(0).map((executor) => executor.close()))
})

function textResult(text: string, value?: unknown) {
  return { results: [{ result: { isError: false, content: [{ type: 'text', text }], value } }] }
}

function setup(options?: {
  toolsByScope?: Record<string, string[]>
  execute?: (input: any, agent: FakeAgent) => Promise<any>
  mountIds?: Record<string, string>
  askCaller?: ScopedToolExecutor extends never
    ? never
    : ConstructorParameters<typeof ScopedToolExecutor>[1]['askCaller']
  listPlugins?: string[]
}) {
  const questionListeners: QuestionListener[] = []
  const created: FakeAgent[] = []
  const mounted: Array<{ scope: string; agent?: FakeAgent }> = []
  const started: Array<{ agent: FakeAgent; tool: string; arguments: unknown; signal: AbortSignal }> = []
  const disposed: string[] = []
  let seq = 0
  const toolsByScope = options?.toolsByScope ?? {
    standard: ['cua_run_code', 'ask'],
    ptc: ['ptc_only'],
  }
  const agents = {
    createFromData: vi.fn(async (data: any, creation: any) => {
      seq += 1
      const agent: FakeAgent = {
        id: `agent-${String(seq)}`,
        session: { id: String(data.header.id), header: data.header },
        disposed: 0,
      }
      created.push(agent)
      await creation.setup?.({ fakeAgent: agent })
      if (agent.preset === undefined) agent.preset = String(data.header.agentPreset ?? '')
      return {
        agent,
        dispose: async () => {
          agent.disposed += 1
          disposed.push(agent.id)
        },
      }
    }),
    withInitiator: vi.fn(async (agent: FakeAgent, operation: () => Promise<unknown>) => operation()),
  }
  const presets = {
    mount: vi.fn(async (agentCtx: { fakeAgent?: FakeAgent }, id?: string) => {
      const agent = agentCtx?.fakeAgent
      mounted.push({ ...(agent === undefined ? {} : { agent }), scope: id ?? '' })
      const mapped = options?.mountIds?.[id ?? ''] ?? id ?? ''
      if (!(mapped in toolsByScope)) throw new Error('no such preset')
      if (agent !== undefined) agent.preset = mapped
      return { id: mapped }
    }),
  }
  const tools = {
    get: vi.fn((name: string, agent: FakeAgent) => {
      const names = toolsByScope[String(agent?.preset)] ?? []
      return names.includes(name) ? { name } : undefined
    }),
    getAll: vi.fn((agent: FakeAgent) => (toolsByScope[String(agent?.preset)] ?? []).map((name) => ({ name }))),
    execute: vi.fn(async (input: any) => {
      const call = input.calls[0]
      const argumentsValue = JSON.parse(call.arguments)
      started.push({ agent: input.agent, tool: call.name, arguments: argumentsValue, signal: input.signal })
      if (options?.execute !== undefined) return await options.execute(input, input.agent)
      return textResult(`ran ${call.name}`, { echoed: argumentsValue })
    }),
  }
  const questionListenerOptions: Array<{ prepend?: boolean } | undefined> = []
  const ctx: any = {
    tools,
    agents,
    agentPresets: presets,
    on: (name: string, listener: QuestionListener, options?: { prepend?: boolean }) => {
      if (name === 'user-questions/request') {
        questionListeners.push(listener)
        questionListenerOptions.push(options)
      }
      return () => {
        const index = questionListeners.indexOf(listener)
        if (index >= 0) questionListeners.splice(index, 1)
      }
    },
  }
  const askCaller = options?.askCaller ?? vi.fn(async () => ({ answers: [{ id: 'q1', selected: ['Allow'] }] }))
  const executor = new ScopedToolExecutor(ctx, { askCaller })
  executors.push(executor)
  return {
    ctx,
    executor,
    agents,
    presets,
    tools,
    created,
    mounted,
    started,
    disposed,
    askCaller,
    questionListeners,
    questionListenerOptions,
    callQuestion: (request: any, next: () => Promise<unknown> = async () => 'next') => {
      const listener = questionListeners[0]
      if (listener === undefined) throw new Error('no question listener')
      return listener(request, next)
    },
  }
}

const request = (overrides: Record<string, unknown> = {}) => ({
  callerNodeId: 'caller-node',
  callerSessionId: 'caller-session',
  scope: 'standard',
  callId: 'call-1',
  toolName: 'cua_run_code',
  arguments: { code: 'return 1' },
  timeoutMs: 5_000,
  ...overrides,
})

describe('ScopedToolExecutor', () => {
  it('creates a detached ephemeral Agent bound to the preset, executes with initiator and disposes on close', async () => {
    const h = setup()
    const outcome = await h.executor.execute(request({ cwd: '/shared/repo' }))
    expect(outcome).toEqual({ isError: false, value: { echoed: { code: 'return 1' } }, text: 'ran cua_run_code' })
    expect(h.agents.createFromData).toHaveBeenCalledTimes(1)
    const agent = h.created[0]!
    expect(agent.session.id).toMatch(/^devkit-scoped-/)
    expect(agent.session.header).toMatchObject({ cwd: '/shared/repo', agentPreset: 'standard', isSeeded: false })
    expect(h.presets.mount).toHaveBeenCalledWith(expect.objectContaining({ fakeAgent: agent }), 'standard')
    expect(h.agents.withInitiator).toHaveBeenCalledWith(agent, expect.any(Function))
    expect(h.started[0]).toMatchObject({ agent, tool: 'cua_run_code', arguments: { code: 'return 1' } })
    expect(h.mounted).toEqual([{ agent, scope: 'standard' }])
    await h.executor.close()
    expect(agent.disposed).toBeGreaterThan(0)
  })

  it('isolates agents by caller node, caller session, scope and cwd, and serializes calls per key', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let inFlight = 0
    let maxInFlight = 0
    const h = setup({
      toolsByScope: { standard: ['cua_run_code'], ptc: ['ptc_only'] },
      execute: async (input: any) => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        if (String(input.calls[0].id) === 'call-1') await firstGate
        inFlight -= 1
        return textResult('ok')
      },
    })
    const first = h.executor.execute(request({ callId: 'call-1' }))
    const second = h.executor.execute(request({ callId: 'call-2' }))
    await vi.waitFor(() => expect(h.started).toHaveLength(1))
    expect(h.agents.createFromData).toHaveBeenCalledTimes(1)
    releaseFirst()
    await Promise.all([first, second])
    expect(maxInFlight).toBe(1)
    expect(h.started.map((item) => item.agent.id)).toEqual(['agent-1', 'agent-1'])

    await h.executor.execute(request({ callerNodeId: 'other-node', toolName: 'cua_run_code' }))
    await h.executor.execute(request({ callerSessionId: 'other-session', toolName: 'cua_run_code' }))
    await h.executor.execute(request({ cwd: '/other', toolName: 'cua_run_code' }))
    await h.executor.execute(request({ scope: 'ptc', toolName: 'ptc_only' }))
    const newAgents = h.created.slice(1).map((agent) => agent.session.header)
    expect(newAgents).toHaveLength(4)
    expect(newAgents.map((header: any) => [header.agentPreset, header.cwd ?? null])).toEqual([
      ['standard', null],
      ['standard', null],
      ['standard', '/other'],
      ['ptc', null],
    ])
  })

  it('lists probe tools with per-scope cache, resets on preset invalidation and falls back when unavailable', async () => {
    const h = setup()
    expect((await h.executor.listTools('standard')).map((tool: any) => tool.name)).toEqual(['cua_run_code', 'ask'])
    expect((await h.executor.listTools('standard')).map((tool: any) => tool.name)).toEqual(['cua_run_code', 'ask'])
    expect(h.tools.getAll).toHaveBeenCalledWith(h.created[0])
    await h.executor.resetPresets()
    await expect(h.executor.listTools('standard')).resolves.toHaveLength(2)
    expect(h.created[0]!.disposed).toBe(1)
    expect(h.created).toHaveLength(2)

    const noAgent = setup()
    ;(noAgent.agents.createFromData as any).mockRejectedValue(new Error('unsupported'))
    await expect(noAgent.executor.listTools('standard')).rejects.toMatchObject({ code: 'preset-unavailable' })
    await expect(noAgent.executor.listTools('')).rejects.toMatchObject({ code: 'invalid-request' })
  })

  it('maps tool failures, missing tools, invalid results, oversized results, timeout and cancellation', async () => {
    const h = setup({
      execute: async (input: any) => {
        const name = input.calls[0].name
        if (name === 'ask') {
          return { results: [{ result: { isError: true, error: { message: 'bad', info: { code: 'E_BAD' } } } }] }
        }
        if (name === 'bad-text') return { results: [{ result: { isError: false, content: [{ type: 'image' }] } }] }
        if (name === 'big') return textResult('x'.repeat(1_100_000))
        if (name === 'throw') throw new Error('boom')
        return textResult('ok')
      },
    })
    ;(h.ctx.tools.get as any).mockImplementation((name: string) => (name === 'missing' ? undefined : { name }))
    await expect(h.executor.execute(request({ toolName: 'missing' }))).rejects.toMatchObject({ code: 'tool-not-found' })
    await expect(h.executor.execute(request({ toolName: 'ask' }))).resolves.toEqual({
      isError: true,
      error: { code: 'tool-failed', message: 'bad' },
    })
    await expect(h.executor.execute(request({ toolName: 'bad-text' }))).rejects.toMatchObject({
      code: 'result-unsupported',
    })
    await expect(h.executor.execute(request({ toolName: 'big' }))).rejects.toMatchObject({ code: 'result-too-large' })
    await expect(h.executor.execute(request({ toolName: 'throw' }))).rejects.toMatchObject({ code: 'unavailable' })

    let sawAbort = false
    const slow = setup({
      execute: async (input: any) => {
        input.signal.addEventListener('abort', () => {
          sawAbort = true
        })
        await new Promise(() => undefined)
      },
    })
    const timed = slow.executor.execute(request({ timeoutMs: 20 }))
    await expect(timed).rejects.toMatchObject({ code: 'timeout' })
    expect(sawAbort).toBe(true)

    const cancelled = new AbortController()
    const waiting = h.executor.execute(
      request({ toolName: 'cua_run_code', signal: cancelled.signal, timeoutMs: 5_000 }),
    )
    cancelled.abort()
    await expect(waiting).rejects.toMatchObject({ code: 'cancelled' })
    await expect(h.executor.execute(request({ scope: 'default' }))).rejects.toMatchObject({ code: 'invalid-request' })
  })

  it('forwards structured questions only for active execution agents and fails closed on bad answers', async () => {
    const h = setup({
      execute: async (input: any) => {
        const q = {
          id: 'q1',
          question: 'Allow control?',
          detail: 'needs system input',
          options: [{ label: 'Allow' }, { label: 'Reject' }],
          intent: { kind: 'approval', approve: 'Allow', reject: 'Reject' },
        }
        const answer = await h.callQuestion({ agent: input.agent, questions: [q], signal: input.signal })
        return textResult(JSON.stringify(answer))
      },
    })
    expect(h.questionListenerOptions).toEqual([{ prepend: true }])
    const outcome = await h.executor.execute(request({ toolName: 'ask' }))
    expect(h.askCaller).toHaveBeenCalledWith(
      'caller-node',
      'call-1',
      [
        expect.objectContaining({
          id: 'q1',
          question: 'Allow control?',
          intent: { kind: 'approval', approve: 'Allow', reject: 'Reject' },
        }),
      ],
      expect.any(AbortSignal),
    )
    expect(JSON.parse(outcome.isError ? '' : outcome.text)).toEqual({ answers: [{ id: 'q1', selected: ['Allow'] }] })

    let passedNext = false
    await expect(
      h.callQuestion({ agent: { id: 'unrelated' }, questions: [] }, async () => {
        passedNext = true
        return 'next'
      }),
    ).resolves.toBe('next')
    expect(passedNext).toBe(true)
    const invalidQuestion = setup({
      execute: async (input: any) => {
        await invalidQuestion.callQuestion({ agent: input.agent, questions: [] })
        return textResult('unreachable')
      },
    })
    await expect(invalidQuestion.executor.execute(request({ toolName: 'ask' }))).rejects.toMatchObject({
      code: 'needs-approval',
    })

    // The active agent only exists during execute; trigger from inside a tool.
    const bad2 = setup({
      askCaller: vi.fn(async () => ({ answers: [{ id: 'other', selected: ['Allow'] }] })),
      execute: async (input: any) => {
        await bad2.callQuestion({
          agent: input.agent,
          questions: [{ id: 'q1', question: 'Allow?', options: [{ label: 'Allow' }] }],
        })
        return textResult('unreachable')
      },
    })
    await expect(bad2.executor.execute(request({ toolName: 'ask' }))).rejects.toMatchObject({ code: 'needs-approval' })
    expect(bad2.askCaller).toHaveBeenCalled()
  })

  it('disposes idle executions on TTL sweep and drops peers that are no longer online', async () => {
    vi.useFakeTimers()
    try {
      let now = 0
      const questionListeners: QuestionListener[] = []
      const created: FakeAgent[] = []
      const ctx: any = {
        on: (_name: string, listener: QuestionListener) => {
          questionListeners.push(listener)
          return () => undefined
        },
        agentPresets: { mount: async (_ctx: any, id: string) => ({ id }) },
        tools: {
          get: () => ({ name: 'cua_run_code' }),
          getAll: () => [{ name: 'cua_run_code' }],
          execute: async () => textResult('ok'),
        },
        agents: {
          createFromData: async (data: any) => {
            const agent: FakeAgent = {
              id: `a-${String(created.length + 1)}`,
              session: { id: String(data.header.id), header: data.header },
              disposed: 0,
            }
            created.push(agent)
            return { agent, dispose: async () => void (agent.disposed += 1) }
          },
          withInitiator: async (_agent: any, op: () => Promise<unknown>) => op(),
        },
      }
      const executor = new ScopedToolExecutor(ctx, {
        askCaller: async () => ({ answers: [] }),
        now: () => now,
        idleTtlMs: 100,
        probeTtlMs: 100,
      })
      executors.push(executor)
      await executor.execute(request())
      await executor.listTools('standard')
      expect(created).toHaveLength(2)
      now = 101
      await vi.advanceTimersByTimeAsync(60_000)
      expect(created.every((agent) => agent.disposed === 1)).toBe(true)

      const keep = setup()
      await keep.executor.execute(request({ callerNodeId: 'keep-node' }))
      await keep.executor.execute(request({ callerNodeId: 'drop-node' }))
      expect(keep.created).toHaveLength(2)
      keep.executor.retainPeers(new Set(['keep-node']))
      await vi.waitFor(() => expect(keep.created[1]!.disposed).toBe(1))
      expect(keep.created[0]!.disposed).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects mismatched mounted preset ids and concurrent create race reuses one agent', async () => {
    const mismatch = setup({ mountIds: { standard: 'ptc' } })
    await expect(mismatch.executor.execute(request())).rejects.toMatchObject({ code: 'preset-unavailable' })
    expect(mismatch.agents.createFromData).toHaveBeenCalledTimes(1)

    const h = setup()
    const [a, b] = await Promise.all([
      h.executor.execute(request({ callId: 'c1' })),
      h.executor.execute(request({ callId: 'c2' })),
    ])
    expect(a.isError).toBe(false)
    expect(b.isError).toBe(false)
    expect(h.agents.createFromData).toHaveBeenCalledTimes(1)
    expect(h.presets.mount).toHaveBeenCalledTimes(1)
  })
})
