import { describe, expect, it, vi } from 'vitest'
import type {
  SessionBinding,
  SessionReference,
  ISessions,
  SessionSnapshot,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  DraftAttachmentId,
  InputState,
  SessionInput,
  SessionInputResolver,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {
  OrganizationClientState,
  OrganizationMutation,
  OrganizationSnapshot,
  TaskSet,
} from '../../src/session-organization/types.ts'
import type { OrganizationPresetsState } from '../../src/client/organization/presets-controller.ts'
import type { BlankCategorySelection } from '../../src/client/organization/BlankCategoryDialog.tsx'
import {
  createBlankCategoryApply,
  type BlankCategoryApplyDependencies,
  type BlankCategoryPresetRemote,
} from '../../src/client/organization/blank-category-apply.ts'

const choice: BlankCategorySelection = { taskSetId: 'category', mode: 'template', replaceDraft: false }
const categoryOnly: BlankCategorySelection = { ...choice, mode: 'category' }
const replace: BlankCategorySelection = { ...choice, replaceDraft: true }
/** Fixture-only nominal identity; not a production validator or attachment allocator. */
const attachmentId = (value: string): DraftAttachmentId => value as DraftAttachmentId
function withoutEntry(group: TaskSet, key: 'prompt' | 'agentPreset'): TaskSet {
  const next = { ...group }
  delete next[key]
  return next
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
function fixture() {
  const calls: string[] = []
  let current = true
  let snapshot: OrganizationSnapshot = {
    schemaVersion: 1,
    workspaceId: 'workspace',
    revision: 'record-1',
    rosterRevision: 1,
    taskSets: [
      {
        id: 'category',
        name: 'Category',
        description: 'Work',
        createdAt: 1,
        updatedAt: 1,
        prompt: 'category prompt',
        agentPreset: 'dev',
      },
      { id: 'other', name: 'Other', description: '', createdAt: 1, updatedAt: 1 },
    ],
    assignments: [
      {
        workspaceId: 'workspace',
        sessionId: 'blank',
        taskSetId: 'other',
        source: 'manual',
        locked: false,
        reason: '',
        revision: 4,
        updatedAt: 1,
      },
    ],
    sessionOrder: [],
    defaults: { prompt: 'workspace prompt', agentPreset: 'standard' },
  }
  let organizationState: OrganizationClientState = { status: 'ready', pending: false, snapshot }
  let roster: OrganizationPresetsState = {
    status: 'ready',
    available: true,
    presets: [
      { id: 'standard', isDefault: true },
      { id: 'dev', name: 'Development', isDefault: false },
    ],
  }
  let input: InputState = { draft: '', draftRev: 0, attachmentIds: [], phase: 'plain', occurrences: [], queue: [] }
  const session = {
    sessionId: 'blank',
    openState: 'open',
    blank: true,
    removed: false,
    subagent: null,
    running: false,
    promptAttempted: false,
    awaitingFirstTurn: false,
    pendingSubmissions: [],
  } as unknown as SessionSnapshot
  const sessionFace = { getSnapshot: () => session }
  let binding = { sessionId: 'blank', ctx: {}, session: sessionFace } as unknown as SessionBinding
  let ready: Promise<SessionBinding> | undefined
  const released = vi.fn(() => calls.push('release'))
  const using = vi.fn(async (_id: unknown, _options: unknown, operation: (reference: SessionReference) => unknown) => {
    calls.push('using')
    try {
      return await operation({
        binding,
        ready: ready ?? Promise.resolve(binding),
        release: released,
      } as unknown as SessionReference)
    } finally {
      released()
    }
  })
  const facade = { state: { getSnapshot: () => input }, setDraft: vi.fn() } as unknown as SessionInput
  const forInput = vi.fn(() => facade)
  let initializeOutcome: 'applied' | 'preserved' | 'blocked' = 'applied'
  const initialize = vi.fn((_binding: SessionBinding, options: { prompt?: string; whenDraftExists?: string }) => {
    calls.push('draft')
    if (initializeOutcome === 'applied') input = { ...input, draft: options.prompt ?? '', draftRev: input.draftRev + 1 }
    return initializeOutcome
  })
  const resolver: SessionInputResolver = { for: forInput, requestDraftInitialization: initialize }
  let onMove: (() => Promise<void> | void) | undefined
  let onSelect: (() => Promise<void> | void) | undefined
  let accepted = true
  let ack: 'correct' | 'wrong-category' | 'wrong-source' | 'wrong-revision' | 'missing' = 'correct'
  const mutate = vi.fn(async (operation: OrganizationMutation) => {
    calls.push('move')
    if (operation.action !== 'move') throw new Error('unexpected operation')
    await onMove?.()
    if (accepted && ack !== 'missing') {
      const row = {
        workspaceId: operation.workspaceId,
        sessionId: operation.sessionId,
        taskSetId: ack === 'wrong-category' ? 'other' : operation.taskSetId,
        source: ack === 'wrong-source' ? ('automatic' as const) : ('manual' as const),
        locked: false,
        reason: '',
        revision: operation.expectedAssignmentRevision + (ack === 'wrong-revision' ? 2 : 1),
        updatedAt: 2,
      }
      snapshot = { ...snapshot, assignments: [row], revision: 'record-' + row.revision }
      organizationState = { ...organizationState, snapshot }
    }
    return accepted
  })
  let selectOutcome: 'correct' | 'wrong' | 'refused' = 'correct'
  const select = vi.fn(async (_id: unknown, preset: string) => {
    calls.push('preset')
    await onSelect?.()
    return selectOutcome === 'refused'
      ? { ok: false as const, error: { code: 'agent-preset/locked', message: 'locked', details: {} } }
      : { ok: true as const, value: selectOutcome === 'wrong' ? 'unexpected' : preset }
  })
  let remote: BlankCategoryPresetRemote | undefined = { select: select as BlankCategoryPresetRemote['select'] }
  const abort = new AbortController()
  const dependencies: BlankCategoryApplyDependencies = {
    organization: { getSnapshot: () => organizationState, mutate },
    sessions: { using: using as ISessions['using'], binding: () => binding },
    input: resolver,
    getPresets: () => roster,
    getPresetRemote: () => remote,
    current: () => current,
    signal: abort.signal,
  }
  const apply = createBlankCategoryApply(dependencies, 'workspace', 'blank')
  return {
    calls,
    dependencies,
    apply,
    mutate,
    select,
    initialize,
    forInput,
    facade,
    using,
    released,
    abort,
    session,
    get binding() {
      return binding
    },
    get input() {
      return input
    },
    get snapshot() {
      return snapshot
    },
    get roster() {
      return roster
    },
    setCurrent: (value: boolean) => {
      current = value
    },
    setInput: (patch: Partial<InputState>) => {
      input = { ...input, ...patch }
    },
    setSnapshot: (patch: Partial<OrganizationSnapshot>) => {
      snapshot = { ...snapshot, ...patch }
      organizationState = { ...organizationState, snapshot }
    },
    clearDefaults: () => {
      const next = { ...snapshot }
      delete next.defaults
      snapshot = next
      organizationState = { ...organizationState, snapshot }
    },
    setOrganizationState: (patch: Partial<OrganizationClientState>) => {
      organizationState = { ...organizationState, ...patch }
    },
    setRoster: (patch: Partial<OrganizationPresetsState>) => {
      roster = { ...roster, ...patch }
    },
    setRemote: (value: BlankCategoryPresetRemote | undefined) => {
      remote = value
    },
    setReady: (value: Promise<SessionBinding>) => {
      ready = value
    },
    replaceBinding: () => {
      binding = { ...binding, ctx: {} } as SessionBinding
    },
    onMove: (work: () => Promise<void> | void) => {
      onMove = work
    },
    onSelect: (work: () => Promise<void> | void) => {
      onSelect = work
    },
    setAccepted: (value: boolean) => {
      accepted = value
    },
    setAck: (value: typeof ack) => {
      ack = value
    },
    setSelectOutcome: (value: typeof selectOutcome) => {
      selectOutcome = value
    },
    setInitializeOutcome: (value: typeof initializeOutcome) => {
      initializeOutcome = value
    },
  }
}

describe('applying a category to the exact current blank', () => {
  it('category-only works without input or registry and never prepares a draft or preset', async () => {
    const f = fixture()
    f.setRemote(undefined)
    f.setRoster({ status: 'unavailable', available: false, presets: [] })
    const apply = createBlankCategoryApply({ ...f.dependencies, input: undefined }, 'workspace', 'blank')
    expect(await apply(categoryOnly)).toEqual({ status: 'applied', categoryApplied: true })
    expect(f.mutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        action: 'move',
        workspaceId: 'workspace',
        sessionId: 'blank',
        taskSetId: 'category',
        expectedAssignmentRevision: 4,
      }),
    )
    expect(f.forInput).not.toHaveBeenCalled()
    expect(f.select).not.toHaveBeenCalled()
    expect(f.initialize).not.toHaveBeenCalled()
    expect(f.calls).toEqual(['using', 'move', 'release'])
  })

  it('files an explicit Unspecified choice through the existing move path', async () => {
    const f = fixture()
    expect(await f.apply({ ...categoryOnly, taskSetId: null })).toEqual({ status: 'applied', categoryApplied: true })
    expect(f.mutate.mock.calls[0]![0]).toMatchObject({ action: 'move', taskSetId: null })
  })

  it('confirms the assignment before selecting the in-place preset and initializing the same binding', async () => {
    const f = fixture()
    expect(await f.apply(choice)).toEqual({ status: 'applied', categoryApplied: true })
    expect(f.calls).toEqual(['using', 'move', 'preset', 'draft', 'release'])
    expect(f.select).toHaveBeenCalledExactlyOnceWith('blank', 'dev')
    expect(f.initialize).toHaveBeenCalledExactlyOnceWith(f.binding, {
      prompt: 'category prompt',
      whenDraftExists: 'replace',
    })
    expect(f.forInput).toHaveBeenCalledWith(f.binding.ctx)
    expect(f.facade.setDraft).not.toHaveBeenCalled()
    expect(f.using.mock.calls[0]![1]).toEqual({ source: 'workspaceOperation', signal: f.abort.signal })
  })

  it('resolves category and workspace fields independently', async () => {
    const f = fixture()
    f.setSnapshot({ taskSets: [withoutEntry(f.snapshot.taskSets[0]!, 'agentPreset')] })
    expect(await f.apply(choice)).toMatchObject({ status: 'applied' })
    expect(f.select).toHaveBeenCalledWith('blank', 'standard')
    expect(f.initialize.mock.calls[0]![1].prompt).toBe('category prompt')
    const other = fixture()
    other.setSnapshot({ taskSets: [withoutEntry(other.snapshot.taskSets[0]!, 'prompt')] })
    expect(await other.apply(choice)).toMatchObject({ status: 'applied' })
    expect(other.select).toHaveBeenCalledWith('blank', 'dev')
    expect(other.initialize.mock.calls[0]![1].prompt).toBe('workspace prompt')
  })

  it('uses only the unique public roster default when no preset is configured', async () => {
    const f = fixture()
    f.clearDefaults()
    f.setSnapshot({ taskSets: [withoutEntry(f.snapshot.taskSets[0]!, 'agentPreset')] })
    expect(await f.apply(choice)).toMatchObject({ status: 'applied' })
    expect(f.select).toHaveBeenCalledWith('blank', 'standard')
  })

  it('does not clear an existing draft when no prompt is configured, even without an input resolver', async () => {
    const f = fixture()
    f.setInput({ draft: 'keep this', draftRev: 7 })
    f.clearDefaults()
    f.setSnapshot({ taskSets: [withoutEntry(f.snapshot.taskSets[0]!, 'prompt')] })
    const apply = createBlankCategoryApply({ ...f.dependencies, input: undefined }, 'workspace', 'blank')
    expect(await apply(choice)).toMatchObject({ status: 'applied' })
    expect(f.input.draft).toBe('keep this')
    expect(f.initialize).not.toHaveBeenCalled()
    expect(f.select).toHaveBeenCalledWith('blank', 'dev')
  })

  it.each(['missing', 'broken', 'loading', 'unavailable', 'ambiguous-default'] as const)(
    'refuses %s template presets before any write but still allows category-only',
    async (kind) => {
      const f = fixture()
      if (kind === 'missing') f.setRoster({ presets: [] })
      if (kind === 'broken') f.setRoster({ presets: [{ id: 'dev', isDefault: false, broken: 'cannot compose' }] })
      if (kind === 'loading') f.setRoster({ status: 'loading' })
      if (kind === 'unavailable') f.setRoster({ available: false })
      if (kind === 'ambiguous-default') {
        f.clearDefaults()
        f.setSnapshot({ taskSets: [withoutEntry(f.snapshot.taskSets[0]!, 'agentPreset')] })
        f.setRoster({ presets: f.roster.presets.map((row) => ({ ...row, isDefault: true })) })
      }
      expect(await f.apply(choice)).toEqual({ status: 'failed', reason: 'presetUnavailable' })
      expect(f.mutate).not.toHaveBeenCalled()
      expect(await f.apply(categoryOnly)).toMatchObject({ status: 'applied' })
    },
  )

  it('refuses unavailable public Remote or input capabilities without private fallbacks', async () => {
    const f = fixture()
    f.setRemote(undefined)
    expect(await f.apply(choice)).toEqual({ status: 'failed', reason: 'presetUnavailable' })
    const other = fixture()
    const apply = createBlankCategoryApply({ ...other.dependencies, input: undefined }, 'workspace', 'blank')
    expect(await apply(choice)).toEqual({ status: 'failed', reason: 'promptFailed' })
    other.forInput.mockImplementationOnce(() => {
      throw new Error('foreign scope')
    })
    expect(await other.apply(choice)).toEqual({ status: 'failed', reason: 'promptFailed' })
    expect(f.mutate).not.toHaveBeenCalled()
    expect(other.mutate).not.toHaveBeenCalled()
  })

  it.each(['', ' ', 'draft'])("requires fresh confirmation for nonempty draft '%s' or attachments", async (text) => {
    const f = fixture()
    f.setInput({ draft: text, attachmentIds: text === '' ? [attachmentId('file-1')] : [] })
    expect(await f.apply(replace)).toEqual({ status: 'confirm-replace' })
    expect(f.mutate).not.toHaveBeenCalled()
    expect(f.select).not.toHaveBeenCalled()
    expect(f.initialize).not.toHaveBeenCalled()
    expect(await f.apply(replace)).toMatchObject({ status: 'applied' })
    expect(f.input.attachmentIds).toEqual(text === '' ? ['file-1'] : [])
  })

  it.each(['text', 'revision', 'attachments'] as const)(
    'one confirmation never authorizes later %s changes',
    async (kind) => {
      const f = fixture()
      f.setInput({ draft: 'old', draftRev: 4, attachmentIds: [attachmentId('a'), attachmentId('b')] })
      expect(await f.apply(choice)).toEqual({ status: 'confirm-replace' })
      if (kind === 'text') f.setInput({ draft: 'new', draftRev: 5 })
      if (kind === 'revision') f.setInput({ draftRev: 5 })
      if (kind === 'attachments') f.setInput({ attachmentIds: [attachmentId('b'), attachmentId('a')] })
      expect(await f.apply(replace)).toEqual({ status: 'confirm-replace', reason: 'draftChanged' })
      expect(f.mutate).not.toHaveBeenCalled()
      expect(await f.apply(replace)).toMatchObject({ status: 'applied' })
    },
  )

  it.each(['template', 'preset', 'category', 'binding'] as const)(
    'invalidates confirmation when %s changes',
    async (kind) => {
      const f = fixture()
      f.setInput({ draft: 'old' })
      expect(await f.apply(choice)).toEqual({ status: 'confirm-replace' })
      if (kind === 'template') f.setSnapshot({ taskSets: [{ ...f.snapshot.taskSets[0]!, prompt: 'changed' }] })
      if (kind === 'preset') f.setRoster({ presets: f.roster.presets.map((row) => ({ ...row, name: 'changed' })) })
      if (kind === 'category') f.setSnapshot({ assignments: [{ ...f.snapshot.assignments[0]!, revision: 5 }] })
      if (kind === 'binding') f.replaceBinding()
      expect(await f.apply(replace)).toEqual({ status: 'failed', reason: 'configChanged' })
      expect(f.mutate).not.toHaveBeenCalled()
    },
  )

  it.each([
    { blank: false },
    { openState: 'loading' },
    { removed: true },
    { subagent: { address: {} } },
    { running: true },
    { promptAttempted: true },
    { awaitingFirstTurn: true },
    { pendingSubmissions: [{}] },
  ])('rejects a Session that is not a ready ordinary blank: %j', async (patch) => {
    const f = fixture()
    Object.assign(f.session, patch)
    expect(await f.apply(categoryOnly)).toEqual({ status: 'failed', reason: 'sessionUnavailable' })
    expect(f.mutate).not.toHaveBeenCalled()
  })

  it.each(['adjudicating', 'submitting', 'sending'] as const)(
    'never applies a template in %s input phase',
    async (phase) => {
      const f = fixture()
      f.setInput({ phase })
      expect(await f.apply(choice)).toEqual({ status: 'failed', reason: 'sessionUnavailable' })
      expect(f.mutate).not.toHaveBeenCalled()
    },
  )

  it('cancels only its retained readiness waiter and never writes a late result', async () => {
    const f = fixture()
    const ready = deferred<SessionBinding>()
    f.setReady(ready.promise)
    const pending = f.apply(choice)
    f.abort.abort()
    ready.resolve(f.binding)
    expect(await pending).toEqual({ status: 'cancelled' })
    expect(f.mutate).not.toHaveBeenCalled()
    expect(f.released).toHaveBeenCalledTimes(1)
  })

  it('rechecks the preview after readiness and catches acquisition failures', async () => {
    const f = fixture()
    const ready = deferred<SessionBinding>()
    f.setReady(ready.promise)
    const pending = f.apply(choice)
    f.setSnapshot({ defaults: { prompt: 'new default', agentPreset: 'standard' } })
    ready.resolve(f.binding)
    expect(await pending).toEqual({ status: 'failed', reason: 'configChanged' })
    expect(f.mutate).not.toHaveBeenCalled()
    const other = fixture()
    other.setReady(Promise.reject(new Error('history failed')))
    expect(await other.apply(choice)).toEqual({ status: 'failed', reason: 'sessionUnavailable' })
  })

  it.each(['wrong-category', 'wrong-source', 'wrong-revision', 'missing'] as const)(
    'does not apply entry settings after an unconfirmed %s assignment',
    async (ack) => {
      const f = fixture()
      f.setAck(ack)
      expect(await f.apply(choice)).toEqual({ status: 'failed', reason: 'assignmentFailed' })
      expect(f.select).not.toHaveBeenCalled()
      expect(f.initialize).not.toHaveBeenCalled()
    },
  )

  it('reports rejected or thrown category writes without changing the preset or draft', async () => {
    const f = fixture()
    f.setAccepted(false)
    expect(await f.apply(choice)).toEqual({ status: 'failed', reason: 'assignmentFailed' })
    f.mutate.mockRejectedValueOnce(new Error('network'))
    expect(await f.apply(choice)).toEqual({ status: 'failed', reason: 'assignmentFailed' })
    expect(f.select).not.toHaveBeenCalled()
    expect(f.initialize).not.toHaveBeenCalled()
  })

  it('does not undo a committed category after closure or reset during its write', async () => {
    const f = fixture()
    f.onMove(() => {
      f.setCurrent(false)
    })
    expect(await f.apply(choice)).toEqual({ status: 'cancelled', categoryApplied: true })
    expect(f.snapshot.assignments[0]!.taskSetId).toBe('category')
    expect(f.mutate).toHaveBeenCalledTimes(1)
    expect(f.select).not.toHaveBeenCalled()
  })

  it('reports an acknowledged category honestly when classification turns off during a category-only write', async () => {
    const f = fixture()
    f.onMove(() => {
      f.setSnapshot({ classificationEnabled: false })
    })
    expect(await f.apply(categoryOnly)).toEqual({
      status: 'failed',
      reason: 'categoryUnavailable',
      categoryApplied: true,
    })
    expect(f.snapshot.assignments[0]!.taskSetId).toBe('category')
    expect(f.select).not.toHaveBeenCalled()
    expect(f.initialize).not.toHaveBeenCalled()
  })

  it('asks again when the draft changes during category acknowledgement, before applying a preset', async () => {
    const f = fixture()
    f.onMove(() => {
      f.setInput({ draft: 'typed during assignment', draftRev: 1 })
    })
    expect(await f.apply(choice)).toEqual({ status: 'confirm-replace', reason: 'draftChanged', categoryApplied: true })
    expect(f.select).not.toHaveBeenCalled()
    expect(f.initialize).not.toHaveBeenCalled()
    f.onMove(() => {})
    expect(await f.apply(replace)).toMatchObject({ status: 'applied' })
  })

  it('refuses changed configuration or lost categories after assignment without rolling it back', async () => {
    const f = fixture()
    f.onMove(() => {
      f.setSnapshot({ taskSets: [{ ...f.snapshot.taskSets[0]!, updatedAt: 2 }] })
    })
    expect(await f.apply(choice)).toEqual({ status: 'failed', reason: 'configChanged', categoryApplied: true })
    expect(f.select).not.toHaveBeenCalled()
    const other = fixture()
    other.onMove(() => {
      other.setSnapshot({ classificationEnabled: false })
    })
    expect(await other.apply(choice)).toEqual({
      status: 'failed',
      reason: 'categoryUnavailable',
      categoryApplied: true,
    })
  })

  it.each(['refused', 'wrong', 'throw'] as const)(
    'reports a %s preset without claiming the draft was applied',
    async (outcome) => {
      const f = fixture()
      if (outcome === 'throw') f.select.mockRejectedValueOnce(new Error('transport'))
      else f.setSelectOutcome(outcome)
      expect(await f.apply(choice)).toEqual({ status: 'failed', reason: 'presetFailed', categoryApplied: true })
      expect(f.initialize).not.toHaveBeenCalled()
      expect(f.mutate).toHaveBeenCalledTimes(1)
    },
  )

  it('retains newer drafts after a successful in-place preset and requires another confirmation', async () => {
    const f = fixture()
    f.onSelect(() => {
      f.setInput({ draft: 'new draft', draftRev: 1 })
    })
    expect(await f.apply(choice)).toEqual({ status: 'confirm-replace', reason: 'draftChanged', categoryApplied: true })
    expect(f.input.draft).toBe('new draft')
    expect(f.initialize).not.toHaveBeenCalled()
    f.onSelect(() => {})
    expect(await f.apply(replace)).toMatchObject({ status: 'applied' })
  })

  it.each(['closed', 'sending', 'started', 'assignment', 'configuration'] as const)(
    'fences %s changes while preset selection is pending',
    async (kind) => {
      const f = fixture()
      f.onSelect(() => {
        if (kind === 'closed') f.setCurrent(false)
        if (kind === 'sending') f.setInput({ phase: 'sending' })
        if (kind === 'started') Object.assign(f.session, { blank: false })
        if (kind === 'assignment') f.setSnapshot({ assignments: [{ ...f.snapshot.assignments[0]!, revision: 9 }] })
        if (kind === 'configuration')
          f.setSnapshot({ taskSets: [{ ...f.snapshot.taskSets[0]!, prompt: 'new prompt' }] })
      })
      const result = await f.apply(choice)
      expect(result).toMatchObject({ status: kind === 'closed' ? 'cancelled' : 'failed', categoryApplied: true })
      expect(f.initialize).not.toHaveBeenCalled()
      expect(f.select).toHaveBeenCalledTimes(1)
      expect(f.mutate).toHaveBeenCalledTimes(1)
    },
  )

  it.each(['blocked', 'preserved', 'throw'] as const)('reports a %s draft initialization honestly', async (outcome) => {
    const f = fixture()
    if (outcome === 'throw')
      f.initialize.mockImplementationOnce(() => {
        throw new Error('disposed')
      })
    else f.setInitializeOutcome(outcome)
    expect(await f.apply(choice)).toEqual({ status: 'failed', reason: 'promptFailed', categoryApplied: true })
    expect(f.input.draft).toBe('')
    expect(f.select).toHaveBeenCalledTimes(1)
  })

  it('serializes dialog attempts and releases its busy guard after completion', async () => {
    const f = fixture()
    const entered = deferred<void>(),
      finish = deferred<void>()
    f.onMove(async () => {
      entered.resolve()
      await finish.promise
    })
    const pending = f.apply(categoryOnly)
    await entered.promise
    expect(await f.apply(categoryOnly)).toEqual({ status: 'failed', reason: 'applyFailed' })
    expect(f.mutate).toHaveBeenCalledTimes(1)
    finish.resolve()
    expect(await pending).toMatchObject({ status: 'applied' })
    f.onMove(() => {})
    expect(await f.apply(categoryOnly)).toMatchObject({ status: 'applied' })
    expect(f.mutate).toHaveBeenCalledTimes(2)
  })

  it('does not retain a cancelled dialog or accept missing/deleted categories', async () => {
    const f = fixture()
    f.setCurrent(false)
    expect(await f.apply(choice)).toEqual({ status: 'cancelled' })
    expect(f.using).not.toHaveBeenCalled()
    f.setCurrent(true)
    expect(await f.apply({ ...choice, taskSetId: 'deleted' })).toEqual({
      status: 'failed',
      reason: 'categoryUnavailable',
    })
    f.setOrganizationState({ pending: true })
    expect(await f.apply(categoryOnly)).toEqual({ status: 'failed', reason: 'categoryUnavailable' })
  })
})
