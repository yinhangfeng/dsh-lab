// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { startSessionWithTemplate } from '../../src/client/classified-view.tsx'

/**
 * The entry template's creation path.
 *
 * The defect this guards: `connectWorkspace` resolves a Session but never opens it, so a
 * template that only prepared the draft created a Session nobody could see — the click
 * looked dead. Every path that resolves a Session must end in a navigation.
 */
function fixture(
  options: {
    readonly draft?: 'applied' | 'preserved' | 'blocked' | Error
    readonly connect?: Error
    readonly usingOk?: boolean
    readonly withConversation?: boolean
    readonly withRuntime?: boolean
  } = {},
) {
  const calls: string[] = []
  const initialize = vi.fn(() => {
    calls.push('initialize')
    if (options.draft instanceof Error) throw options.draft
    return options.draft ?? 'applied'
  })
  const uiWorkspace = {
    startSession: vi.fn(() => {
      calls.push('startSession')
    }),
    connectWorkspace: vi.fn(async () => {
      calls.push('connectWorkspace')
      if (options.connect) throw options.connect
      return 'blank-1'
    }),
    openSession: vi.fn(() => {
      calls.push('openSession')
    }),
  }
  const ctx = {
    uiWorkspace,
    get: (name: string) =>
      name === 'conversation' && options.withConversation !== false
        ? { input: { requestDraftInitialization: initialize } }
        : undefined,
  }
  const runtime =
    options.withRuntime === false
      ? undefined
      : {
          using: vi.fn(async (_id: string, _o: unknown, use: (reference: unknown) => Promise<unknown>) => {
            calls.push('using')
            if (options.usingOk === false) throw new Error('session unavailable')
            return await use({ binding: { sessionId: 'blank-1' }, ready: Promise.resolve({ sessionId: 'blank-1' }) })
          }),
        }
  return { ctx, runtime, uiWorkspace, initialize, calls }
}

describe('starting a Session from an entry template', () => {
  it('keeps the single atomic call when nothing is configured', async () => {
    const f = fixture()
    expect(await startSessionWithTemplate(f.ctx as never, f.runtime as never, 'ws', undefined)).toBeUndefined()
    expect(f.calls).toEqual(['startSession'])
    expect(f.uiWorkspace.startSession).toHaveBeenCalledWith('ws', {})
    expect(f.uiWorkspace.connectWorkspace).not.toHaveBeenCalled()
    expect(f.uiWorkspace.openSession).not.toHaveBeenCalled()
  })

  it('prepares the draft on the resolved Session and then opens it', async () => {
    const f = fixture({ draft: 'preserved' })
    const outcome = await startSessionWithTemplate(f.ctx as never, f.runtime as never, 'ws', {
      prompt: '先读 AGENTS.md',
      agentPreset: 'standard',
    })
    expect(f.calls).toEqual(['connectWorkspace', 'using', 'initialize', 'openSession'])
    expect(f.uiWorkspace.connectWorkspace).toHaveBeenCalledWith('ws', { agentPreset: 'standard' })
    expect(f.initialize).toHaveBeenCalledWith(
      { sessionId: 'blank-1' },
      { prompt: '先读 AGENTS.md', whenDraftExists: 'keep' },
    )
    expect(f.uiWorkspace.openSession).toHaveBeenCalledWith('blank-1')
    // The resolved Session is navigated to, not created a second time.
    expect(f.uiWorkspace.startSession).not.toHaveBeenCalled()
    expect(outcome).toBe('kept')
  })

  it('still opens the Session when the draft cannot be prepared', async () => {
    for (const options of [{ draft: new Error('editor gone') }, { usingOk: false }, { draft: 'blocked' as const }]) {
      const f = fixture(options)
      const outcome = await startSessionWithTemplate(f.ctx as never, f.runtime as never, 'ws', { prompt: 'x' })
      expect(f.calls.at(-1)).toBe('openSession')
      expect(outcome).toBe('failed')
    }
  })

  it('reports an ordinary resolution refusal without silently creating another session', async () => {
    const f = fixture({ connect: new Error('refused') })
    expect(await startSessionWithTemplate(f.ctx as never, f.runtime as never, 'ws', { prompt: 'x' })).toBe('failed')
    expect(f.calls).toEqual(['connectWorkspace'])
    expect(f.uiWorkspace.openSession).not.toHaveBeenCalled()
    expect(f.uiWorkspace.startSession).not.toHaveBeenCalled()
  })

  it('opens the resolved session and reports missing draft services honestly', async () => {
    for (const options of [{ withConversation: false }, { withRuntime: false }]) {
      const f = fixture(options)
      expect(await startSessionWithTemplate(f.ctx as never, f.runtime as never, 'ws', { prompt: 'x' })).toBe('failed')
      expect(f.calls).toEqual(['connectWorkspace', 'openSession'])
      expect(f.uiWorkspace.startSession).not.toHaveBeenCalled()
    }
  })

  it.each(['agent-preset/not-found', 'agent-preset/invalid'])(
    'falls back only for %s and preserves the draft notification',
    async (code) => {
      const f = fixture({ draft: 'preserved' })
      f.uiWorkspace.connectWorkspace.mockRejectedValueOnce(
        Object.assign(new Error(code), { name: 'SessionCreateError', rpcError: { code } }),
      )
      expect(
        await startSessionWithTemplate(f.ctx as never, f.runtime as never, 'ws', {
          prompt: 'x',
          agentPreset: 'retired',
        }),
      ).toEqual({ presetFallback: 'retired', promptOutcome: 'kept' })
      expect(f.uiWorkspace.connectWorkspace.mock.calls).toEqual([['ws', { agentPreset: 'retired' }], ['ws']])
      expect(f.uiWorkspace.openSession).toHaveBeenCalledExactlyOnceWith('blank-1')
    },
  )

  it('never opens or prepares a late workspace resolution after supersession', async () => {
    const f = fixture()
    let resolve!: (id: string) => void
    f.uiWorkspace.connectWorkspace.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done
        }),
    )
    const abort = new AbortController()
    const work = startSessionWithTemplate(
      f.ctx as never,
      f.runtime as never,
      'ws',
      { prompt: 'x' },
      { current: () => !abort.signal.aborted, signal: abort.signal },
    )
    abort.abort()
    resolve('blank-1')
    expect(await work).toBe('cancelled')
    expect(f.uiWorkspace.openSession).not.toHaveBeenCalled()
    expect(f.initialize).not.toHaveBeenCalled()
  })

  it('rechecks the creation intent after waiting for the retained binding', async () => {
    const f = fixture()
    let ready!: () => void
    let acquired!: () => void
    const entered = new Promise<void>((done) => {
      acquired = done
    })
    const wait = new Promise<void>((done) => {
      ready = done
    })
    f.runtime!.using.mockImplementationOnce(async (_id, options, use) => {
      acquired()
      return use({ binding: {}, ready: wait })
    })
    const abort = new AbortController()
    const work = startSessionWithTemplate(
      f.ctx as never,
      f.runtime as never,
      'ws',
      { prompt: 'x' },
      { current: () => !abort.signal.aborted, signal: abort.signal },
    )
    await entered
    abort.abort()
    ready()
    expect(await work).toBe('cancelled')
    expect(f.runtime!.using.mock.calls[0]![1]).toEqual({ source: 'workspaceOperation', signal: abort.signal })
    expect(f.initialize).not.toHaveBeenCalled()
    expect(f.uiWorkspace.openSession).not.toHaveBeenCalled()
  })
})
