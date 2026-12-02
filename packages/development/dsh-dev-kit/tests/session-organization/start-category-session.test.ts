import { describe, expect, it, vi } from 'vitest'
import type { ISessions, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { OrganizationClientController, OrganizationMutation } from '../../src/session-organization/types.js'
import { OrganizationStore } from '../../src/session-organization/store.js'
import { startCategorySession } from '../../src/client/organization/start-category-session.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
async function fixture(sessionId = 'new-blank') {
  const records = new Map<string, unknown>()
  const unit = {
    loadAll: async () => ({ tables: { workspaces: Object.fromEntries(records) }, global: null }),
    putRecord: vi.fn(async (_table: string, key: string, record: unknown) => {
      records.set(key, structuredClone(record))
    }),
    close: async () => {},
  }
  const store = new OrganizationStore(unit as never)
  await store.load()
  const snapshot = await store.mutate({
    action: 'create',
    workspaceId: 'ws',
    requestId: 'group',
    draft: { name: 'Selected', description: '' },
    expectedRosterRevision: 0,
  })
  const group = snapshot.taskSets[0]!
  const calls: string[] = []
  const organization = {
    getSnapshot: (workspaceId: string) => ({
      status: 'ready' as const,
      pending: false,
      snapshot: store.snapshot(workspaceId),
    }),
    mutate: vi.fn(async (operation: OrganizationMutation) => {
      calls.push('move')
      await store.mutate(operation)
      calls.push('ack')
      return true
    }),
    subscribe: () => () => {},
    retain: () => ({ dispose: () => {} }),
    refresh: () => {},
    dispose: () => {},
  } satisfies OrganizationClientController
  const workspace = {
    connectWorkspace: vi.fn(async () => {
      calls.push('connect')
      return sessionId
    }),
    openSession: vi.fn((id: string) => {
      // Navigation must see durable manual membership, not a promise to file a cwd later.
      expect(store.assignment('ws', id)).toMatchObject({ taskSetId: group.id, source: 'manual' })
      calls.push('open')
    }),
  }
  const input = {
    requestDraftInitialization: vi.fn((): 'applied' | 'preserved' | 'blocked' => {
      expect(store.assignment('ws', sessionId)?.taskSetId).toBe(group.id)
      calls.push('initialize')
      return 'applied'
    }),
  }
  const using: ISessions['using'] = async (_target, _options, use) => {
    calls.push('retain')
    try {
      return await use({ binding: { sessionId }, ready: Promise.resolve({ sessionId }) } as unknown as SessionReference)
    } finally {
      calls.push('release')
    }
  }
  let current = true
  const deps = {
    organization,
    workspace: workspace as never,
    input: input as never,
    sessions: { using },
    current: () => current,
  }
  const start = (template?: { prompt?: string; agentPreset?: string }) =>
    startCategorySession(deps, 'ws', group.id, template)
  return {
    start,
    deps,
    workspace,
    organization,
    input,
    store,
    group,
    unit,
    calls,
    cancel: () => {
      current = false
    },
  }
}

describe('exact category creation and blank reuse', () => {
  it.each(['agent-preset/not-found', 'agent-preset/invalid'])(
    'creates under the Host default for %s but still confirms exact membership',
    async (code) => {
      const f = await fixture()
      f.workspace.connectWorkspace.mockRejectedValueOnce(
        Object.assign(new Error(code), { name: 'SessionCreateError', rpcError: { code } }),
      )
      f.input.requestDraftInitialization.mockReturnValueOnce('preserved')
      expect(await f.start({ prompt: 'x', agentPreset: 'missing' })).toEqual({
        presetFallback: 'missing',
        promptOutcome: 'kept',
      })
      expect(f.workspace.connectWorkspace.mock.calls).toEqual([['ws', { agentPreset: 'missing' }], ['ws']])
      expect(f.workspace.openSession).toHaveBeenCalledExactlyOnceWith('new-blank')
      expect(f.store.assignment('ws', 'new-blank')).toMatchObject({ source: 'manual', taskSetId: f.group.id })
    },
  )

  it('does not downgrade or create a fallback on an authorization refusal', async () => {
    const f = await fixture()
    f.workspace.connectWorkspace.mockRejectedValueOnce(
      Object.assign(new Error('denied'), { name: 'SessionCreateError', rpcError: { code: 'gateway/forbidden' } }),
    )
    expect(await f.start({ prompt: 'x', agentPreset: 'standard' })).toBe('category-failed')
    expect(f.workspace.connectWorkspace).toHaveBeenCalledTimes(1)
    expect(f.organization.mutate).not.toHaveBeenCalled()
    expect(f.workspace.openSession).not.toHaveBeenCalled()
  })

  it.each(['new-blank', 'reused-blank'])(
    'files %s before draft/navigation without waiting for a created event',
    async (id) => {
      const f = await fixture(id)
      if (id === 'reused-blank') {
        await f.store.mutate({
          action: 'move',
          requestId: 'old-placement',
          workspaceId: 'ws',
          sessionId: id,
          taskSetId: null,
          expectedAssignmentRevision: 0,
        })
      }
      expect(await f.start({ prompt: 'Read the project guide', agentPreset: 'standard' })).toBe('applied')
      expect(f.calls).toEqual(['connect', 'move', 'ack', 'retain', 'initialize', 'open', 'release'])
      expect(f.workspace.connectWorkspace).toHaveBeenCalledWith('ws', { agentPreset: 'standard' })
      expect(f.organization.mutate).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'move',
          sessionId: id,
          taskSetId: f.group.id,
          expectedAssignmentRevision: id === 'reused-blank' ? 1 : 0,
        }),
      )
      const reopened = new OrganizationStore(f.unit as never)
      await reopened.load()
      expect(reopened.assignment('ws', id)?.taskSetId).toBe(f.group.id)
    },
  )

  it('files a category without a prompt or preset through the same exact-id path', async () => {
    const f = await fixture()
    expect(await f.start()).toBeUndefined()
    expect(f.calls).toEqual(['connect', 'move', 'ack', 'open'])
    expect(f.input.requestDraftInitialization).not.toHaveBeenCalled()
  })

  it('waits for the assignment acknowledgement before writing a draft or opening', async () => {
    const f = await fixture()
    const gate = deferred<boolean>()
    const started = deferred<void>()
    const mutate = f.organization.mutate
    f.organization.mutate = vi.fn(async (operation) => {
      started.resolve()
      await gate.promise
      return mutate(operation)
    })
    const work = f.start({ prompt: 'x' })
    await started.promise
    expect(f.workspace.openSession).not.toHaveBeenCalled()
    expect(f.input.requestDraftInitialization).not.toHaveBeenCalled()
    gate.resolve(true)
    expect(await work).toBe('applied')
  })

  it('fences an older automatic decision and does not reassign unrelated sessions', async () => {
    const f = await fixture('reused-blank')
    const fence = f.store.captureFence('ws', 'reused-blank')
    await f.start()
    expect(
      await f.store.assignAutomatic({
        workspaceId: 'ws',
        sessionId: 'reused-blank',
        taskSetId: null,
        reason: 'old model',
        inputSeq: 1,
        fence,
        isCurrent: () => true,
      }),
    ).toEqual({ status: 'skipped', reason: 'stale' })
    expect(f.store.assignment('ws', 'reused-blank')?.taskSetId).toBe(f.group.id)
    expect(f.store.assignment('ws', 'other-session')).toBeUndefined()
  })

  it.each(['false', 'unknown-ack', 'conflict', 'unavailable'])(
    'does not prepare, navigate or create a fallback after %s',
    async (failure) => {
      const f = await fixture()
      f.organization.mutate = vi.fn(async () => {
        if (failure === 'conflict' || failure === 'unavailable') throw new Error(failure)
        return failure === 'unknown-ack'
      })
      expect(await f.start({ prompt: 'x' })).toBe('category-failed')
      expect(f.workspace.openSession).not.toHaveBeenCalled()
      expect(f.input.requestDraftInitialization).not.toHaveBeenCalled()
      expect(f.workspace.connectWorkspace).toHaveBeenCalledTimes(1)
    },
  )

  it('does not create when the category was deleted or classification is disabled', async () => {
    for (const disabled of [false, true]) {
      const f = await fixture()
      if (disabled)
        await f.store.mutate({
          action: 'set-workspace-classification',
          requestId: 'off',
          workspaceId: 'ws',
          enabled: false,
          expectedRevision: f.store.snapshot('ws').revision,
        })
      else
        await f.store.mutate({
          action: 'delete',
          requestId: 'deleted',
          workspaceId: 'ws',
          taskSetId: f.group.id,
          expectedRosterRevision: f.store.snapshot('ws').rosterRevision,
        })
      expect(await f.start()).toBe('category-failed')
      expect(f.workspace.connectWorkspace).not.toHaveBeenCalled()
    }
  })

  it('does not fallback to an unfiled session after resolution fails', async () => {
    const f = await fixture()
    f.workspace.connectWorkspace.mockRejectedValueOnce(new Error('create refused'))
    expect(await f.start()).toBe('category-failed')
    expect(f.organization.mutate).not.toHaveBeenCalled()
    expect(f.workspace.openSession).not.toHaveBeenCalled()
  })

  it('ignores a late resolution after the originating view is cancelled', async () => {
    const f = await fixture()
    const gate = deferred<string>()
    f.workspace.connectWorkspace.mockImplementationOnce(() => gate.promise)
    const work = f.start({ prompt: 'x' })
    f.cancel()
    gate.resolve('late-blank')
    expect(await work).toBe('cancelled')
    expect(f.organization.mutate).not.toHaveBeenCalled()
    expect(f.workspace.openSession).not.toHaveBeenCalled()
  })

  it('keeps committed membership but ignores navigation after cancellation during the write', async () => {
    const f = await fixture()
    const mutate = f.organization.mutate
    f.organization.mutate = vi.fn(async (operation) => {
      await mutate(operation)
      f.cancel()
      return true
    })
    expect(await f.start({ prompt: 'x' })).toBe('cancelled')
    expect(f.store.assignment('ws', 'new-blank')?.taskSetId).toBe(f.group.id)
    expect(f.input.requestDraftInitialization).not.toHaveBeenCalled()
    expect(f.workspace.openSession).not.toHaveBeenCalled()
  })

  it.each(['preserved', 'blocked', 'throw'] as const)(
    'opens the filed session and reports %s draft separately',
    async (result) => {
      const f = await fixture()
      f.input.requestDraftInitialization.mockImplementationOnce(() => {
        if (result === 'throw') throw new Error('input gone')
        return result
      })
      expect(await f.start({ prompt: 'x' })).toBe(result === 'preserved' ? 'kept' : 'failed')
      expect(f.workspace.openSession).toHaveBeenCalledTimes(1)
    },
  )

  it.each(['move', 'delete', 'off', 'ready-reject'])(
    'rechecks membership after binding readiness: %s',
    async (change) => {
      const f = await fixture()
      const ready = deferred<never>()
      const acquired = deferred<void>()
      f.deps.sessions.using = async (_target, _options, use) => {
        acquired.resolve()
        return use({
          binding: {},
          ready:
            change === 'ready-reject'
              ? ready.promise.then(() => {
                  throw new Error('history failed')
                })
              : ready.promise,
        } as unknown as SessionReference)
      }
      const work = f.start({ prompt: 'x' })
      await acquired.promise
      if (change === 'move' || change === 'ready-reject')
        await f.store.mutate({
          action: 'move',
          requestId: 'other-move',
          workspaceId: 'ws',
          sessionId: 'new-blank',
          taskSetId: null,
          expectedAssignmentRevision: 1,
        })
      else if (change === 'delete')
        await f.store.mutate({
          action: 'delete',
          requestId: 'gone',
          workspaceId: 'ws',
          taskSetId: f.group.id,
          expectedRosterRevision: f.store.snapshot('ws').rosterRevision,
        })
      else
        await f.store.mutate({
          action: 'set-workspace-classification',
          requestId: 'off',
          workspaceId: 'ws',
          enabled: false,
          expectedRevision: f.store.snapshot('ws').revision,
        })
      ready.resolve(undefined as never)
      expect(await work).toBe('category-failed')
      expect(f.input.requestDraftInitialization).not.toHaveBeenCalled()
      expect(f.workspace.openSession).not.toHaveBeenCalled()
    },
  )

  it('passes acquisition cancellation to the retained readiness waiter', async () => {
    const f = await fixture()
    const abort = new AbortController()
    const acquired = deferred<void>()
    const released = vi.fn()
    const deps = { ...f.deps, signal: abort.signal, current: () => !abort.signal.aborted }
    deps.sessions.using = async (_target, options, use) => {
      expect(options.signal).toBe(abort.signal)
      const ready = new Promise<never>((_resolve, reject) =>
        options.signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }),
      )
      acquired.resolve()
      try {
        return await use({ binding: {}, ready } as unknown as SessionReference)
      } finally {
        released()
      }
    }
    const work = startCategorySession(deps, 'ws', f.group.id, { prompt: 'x' })
    await acquired.promise
    abort.abort()
    expect(await work).toBe('cancelled')
    expect(released).toHaveBeenCalledOnce()
    expect(f.workspace.openSession).not.toHaveBeenCalled()
  })

  it('opens the confirmed category even if input or session acquisition is unavailable', async () => {
    const f = await fixture()
    f.deps.sessions.using = async () => {
      throw new Error('acquisition failed')
    }
    expect(await f.start({ prompt: 'x' })).toBe('failed')
    expect(f.workspace.openSession).toHaveBeenCalledTimes(1)
    const g = await fixture()
    g.deps.input = undefined as never
    expect(await g.start({ prompt: 'x' })).toBe('failed')
    expect(g.workspace.openSession).toHaveBeenCalledTimes(1)
  })
})
