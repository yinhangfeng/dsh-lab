// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BatchPanel, organizationBatchMessage } from '../../src/client/organization/BatchPanel.tsx'
import {
  createOrganizationBatchController,
  organizationBatchAttemptKey,
  type OrganizationBatchController,
  type OrganizationBatchClientState,
} from '../../src/client/organization/batch-controller.ts'
import { ORGANIZATION_BATCH_COPY, type OrganizationBatchTranslate } from '../../src/client/organization/batch-locale.ts'
import {
  DEFAULT_ORGANIZATION_BATCH_BUDGET,
  organizationBatchCounts,
  type OrganizationBatchItemDTO,
  type OrganizationBatchJobDTO,
} from '../../src/session-organization/batch-types.ts'

if (!('ResizeObserver' in globalThis))
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  })
if (!window.matchMedia)
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (media: string) => ({
      media,
      matches: false,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return false
      },
    }),
  })
const t: OrganizationBatchTranslate = (key, params) => {
  let text = ORGANIZATION_BATCH_COPY.en[key]
  for (const [name, value] of Object.entries(params ?? {})) text = text.replace(`{${name}}`, String(value))
  return text
}
const makeJob = (
  items: readonly OrganizationBatchItemDTO[] = [],
  state: OrganizationBatchJobDTO['state'] = 'completed',
  jobId = 'current',
): OrganizationBatchJobDTO => ({
  workspaceId: 'ws',
  jobId,
  revision: `rev-${jobId}`,
  state,
  startedAt: 1,
  updatedAt: 2,
  items,
  counts: organizationBatchCounts(items),
  allowCreate: true,
  budget: DEFAULT_ORGANIZATION_BATCH_BUDGET,
  preview: true,
  phase: 'preview',
  proposalCount: items.filter((item) => item.status === 'proposed').length,
})
const proposal = (sessionId = 'one', taskSetName = 'Category'): OrganizationBatchItemDTO => ({
  sessionId,
  status: 'proposed',
  taskSetId: 'category',
  taskSetName,
  retryable: false,
})
const list = (jobs: readonly OrganizationBatchJobDTO[] = [], available = true) =>
  new Response(JSON.stringify({ jobs, capabilities: { available, historicalReadFullLog: true } }))
const post = (job: OrganizationBatchJobDTO) => new Response(JSON.stringify({ job }))
const controllers: OrganizationBatchController[] = []
const flush = async () => {
  await act(async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve()
  })
}
function setup(
  fetcher: typeof fetch,
  extra: Partial<React.ComponentProps<typeof BatchPanel>> = {},
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
) {
  const c = createOrganizationBatchController({
    url: () => new URL('https://example.test/prefix/dev-kit/api/session-organization/batch'),
    fetch: fetcher,
    storage,
  })
  controllers.push(c)
  const props = { workspaceId: 'ws', controller: c, t, sessionIds: ['one'], ...extra }
  const view = render(<BatchPanel {...props} />)
  return { c, props, view }
}
async function open() {
  fireEvent.click(screen.getByRole('button', { name: t('open') }))
  await flush()
  return screen.getByRole('dialog', { name: t('title') })
}
async function start() {
  fireEvent.click(screen.getByRole('button', { name: t('start') }))
  await flush()
}
function close() {
  fireEvent.click(screen.getByRole('button', { name: t('close') }))
}
function payload(fetcher: ReturnType<typeof vi.fn<typeof fetch>>, index: number) {
  return JSON.parse(String(fetcher.mock.calls[index]![1]!.body))
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}
afterEach(() => {
  cleanup()
  for (const c of controllers.splice(0)) c.dispose()
  window.localStorage.removeItem(
    organizationBatchAttemptKey(new URL('https://example.test/prefix/dev-kit/api/session-organization/batch'), 'ws'),
  )
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function panelStorage() {
  const values = new Map<string, string>()
  return {
    values,
    key: organizationBatchAttemptKey(
      new URL('https://example.test/prefix/dev-kit/api/session-organization/batch'),
      'ws',
    ),
    storage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value)
      },
      removeItem: (key: string) => {
        values.delete(key)
      },
    },
  }
}
describe('browser-owned preview remounts', () => {
  it('resumes its own long-running preview after a page/controller replacement without another model request', async () => {
    const cache = panelStorage()
    const running = makeJob([{ sessionId: 'one', status: 'pending', retryable: false }], 'running')
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(list()).mockResolvedValueOnce(post(running))
    const old = setup(fetcher, {}, cache.storage)
    await open()
    await start()
    expect(screen.getByRole('progressbar')).toBeTruthy()
    old.c.dispose()
    old.view.unmount()
    const newFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ job: running, capabilities: { available: true, historicalReadFullLog: true } })),
      )
    setup(newFetch, {}, cache.storage)
    await open()
    expect(new URL(String(newFetch.mock.calls[0]![0])).searchParams.get('jobId')).toBe('current')
    expect(screen.getByRole('progressbar')).toBeTruthy()
    expect(screen.queryByRole('button', { name: t('start') })).toBeNull()
    expect(screen.getByRole('button', { name: t('cancel') })).toBeTruthy()
    expect(newFetch.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true)
  })
  it('preserves a readable long-run receipt on ordinary inactivity and resumes without cancellation or another start', async () => {
    const cache = panelStorage()
    const running = makeJob([{ sessionId: 'one', status: 'pending', retryable: false }], 'running')
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(post(running))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ job: running, capabilities: { available: true, historicalReadFullLog: true } })),
      )
    const { props, view } = setup(fetcher, {}, cache.storage)
    await open()
    await start()
    view.rerender(<BatchPanel {...props} active={false} />)
    await flush()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(cache.values.has(cache.key)).toBe(true)
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
    view.rerender(<BatchPanel {...props} active />)
    await open()
    expect(screen.getByRole('progressbar')).toBeTruthy()
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })
  it.each(
    ['start', 'retry'].flatMap((action) =>
      ['x', 'escape'].flatMap((dismissal) => ['ack', 'lookup'].map((response) => ({ action, dismissal, response }))),
    ),
  )(
    'preserves explicit $dismissal of persistent $action across inactivity until exact $response arrives',
    async ({ action, dismissal, response }) => {
      const cache = panelStorage()
      const storage = window.localStorage
      storage.removeItem(cache.key)
      const wait = deferred<Response>()
      const prior = makeJob(
        [proposal('one'), { sessionId: 'failed', status: 'failed', code: 'provider-failed', retryable: true }],
        'completed',
        'prior',
      )
      const next = makeJob(
        [
          ...(action === 'retry' ? [proposal('one')] : []),
          { sessionId: action === 'retry' ? 'failed' : 'one', status: 'pending', retryable: false },
        ],
        'running',
        `${action}-new`,
      )
      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(list())
      if (action === 'retry') fetcher.mockResolvedValueOnce(post(prior))
      if (response === 'lookup') fetcher.mockRejectedValueOnce(new Error('lost acknowledgement'))
      fetcher
        .mockReturnValueOnce(wait.promise)
        .mockResolvedValueOnce(post(makeJob([], 'cancelled', next.jobId)))
        .mockResolvedValue(list())
      const onApplied = vi.fn()
      const { c, props, view } = setup(
        fetcher,
        {
          sessionIds: action === 'retry' ? ['one', 'failed'] : ['one'],
          onApplied,
        },
        storage,
      )
      await open()
      if (action === 'retry') await start()
      fireEvent.click(screen.getByRole('button', { name: t(action === 'retry' ? 'retryFailed' : 'start') }))
      if (dismissal === 'x') close()
      else fireEvent.keyDown(document, { key: 'Escape' })
      await flush()
      const waitingSignal = fetcher.mock.calls.at(-1)![1]!.signal!
      expect(storage.getItem(cache.key)).not.toBeNull()
      view.rerender(<BatchPanel {...props} active={false} />)
      expect(screen.queryByRole('dialog')).toBeNull()
      // Persistence protects ordinary inactivity, not a dismissal already requested.
      // Keep the exact admission/lookup wait alive so that dismissal reaches its new ID.
      expect(waitingSignal.aborted).toBe(false)
      wait.resolve(
        response === 'lookup'
          ? new Response(JSON.stringify({ job: next, capabilities: { available: true, historicalReadFullLog: true } }))
          : post(next),
      )
      await flush()
      const mutations = fetcher.mock.calls
        .filter(([, init]) => init?.method === 'POST')
        .map(([, init]) => JSON.parse(String(init!.body)))
      expect(mutations.map((request) => request.action)).toEqual(
        action === 'retry' ? ['batch-start', 'batch-retry', 'batch-cancel'] : ['batch-start', 'batch-cancel'],
      )
      expect(mutations.at(-1)).toMatchObject({
        action: 'batch-cancel',
        jobId: next.jobId,
        expectedRevision: next.revision,
      })
      expect(c.getSnapshot('ws').jobs.find((job) => job.jobId === next.jobId)?.state).toBe('cancelled')
      expect(storage.getItem(cache.key)).toBeNull()
      expect(onApplied).not.toHaveBeenCalled()
      view.rerender(<BatchPanel {...props} active />)
      await open()
      expect(screen.queryByRole('progressbar')).toBeNull()
    },
  )
  it('preserves the original receipt while an admitted start wait is stopped by page inactivity', async () => {
    const cache = panelStorage()
    const wait = deferred<Response>()
    const running = makeJob([{ sessionId: 'one', status: 'pending', retryable: false }], 'running')
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockReturnValueOnce(wait.promise)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ job: running, capabilities: { available: true, historicalReadFullLog: true } })),
      )
    const { props, view } = setup(fetcher, {}, cache.storage)
    await open()
    fireEvent.click(screen.getByRole('button', { name: t('start') }))
    const requestId = JSON.parse(cache.values.get(cache.key)!).requestId
    const signal = fetcher.mock.calls[1]![1]!.signal!
    view.rerender(<BatchPanel {...props} active={false} />)
    expect(signal.aborted).toBe(true)
    view.rerender(<BatchPanel {...props} active />)
    await open()
    expect(new URL(String(fetcher.mock.calls[2]![0])).searchParams.get('requestId')).toBe(requestId)
    expect(screen.getByRole('progressbar')).toBeTruthy()
    wait.resolve(post(running))
    await flush()
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })
  it.each(['setItem', 'getItem'] as const)(
    'falls back to cancelling on inactivity when storage %s throws',
    async (failure) => {
      const cache = panelStorage()
      const storage = {
        ...cache.storage,
        [failure]: () => {
          throw new Error('blocked storage')
        },
      }
      const running = makeJob([{ sessionId: 'one', status: 'pending', retryable: false }], 'running')
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(list())
        .mockResolvedValueOnce(post(running))
        .mockResolvedValueOnce(post(makeJob([], 'cancelled')))
      const { c, props, view } = setup(fetcher, {}, storage)
      await open()
      await start()
      view.rerender(<BatchPanel {...props} active={false} />)
      await flush()
      expect(payload(fetcher, 2)).toMatchObject({ action: 'batch-cancel', jobId: 'current' })
      expect(c.getSnapshot('ws').jobs.find((job) => job.jobId === 'current')?.state).toBe('cancelled')
    },
  )
  it('X still explicitly discards a persistent preview and clears its breadcrumb', async () => {
    const cache = panelStorage()
    const ready = makeJob([proposal()])
    cache.values.set(cache.key, JSON.stringify({ requestId: 'owned-request', jobId: 'current' }))
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ job: ready, capabilities: { available: true, historicalReadFullLog: true } })),
      )
      .mockResolvedValueOnce(post({ ...ready, state: 'cancelled' }))
    setup(fetcher, {}, cache.storage)
    await open()
    close()
    await flush()
    expect(payload(fetcher, 1)).toMatchObject({ action: 'batch-cancel', jobId: 'current' })
    expect(cache.values.has(cache.key)).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('resumes a ready preview from its breadcrumb and applies it once before clearing cache', async () => {
    const cache = panelStorage()
    cache.values.set(cache.key, JSON.stringify({ requestId: 'owned-request', jobId: 'current' }))
    const ready = makeJob([proposal()])
    const item: OrganizationBatchItemDTO = { ...proposal(), status: 'applied' }
    const applied = {
      ...ready,
      phase: 'applied' as const,
      proposalCount: 0,
      items: [item],
      counts: organizationBatchCounts([item]),
    }
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ job: ready, capabilities: { available: false, historicalReadFullLog: true } })),
      )
      .mockResolvedValueOnce(post(applied))
    const onApplied = vi.fn()
    const old = setup(fetcher, { onApplied }, cache.storage)
    await open()
    expect(screen.getByText('Category: 1')).toBeTruthy()
    expect((screen.getByRole('button', { name: t('apply') }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: t('apply') }))
    await flush()
    expect(onApplied).toHaveBeenCalledTimes(1)
    expect(cache.values.has(cache.key)).toBe(false)
    old.c.dispose()
    old.view.unmount()
    setup(vi.fn<typeof fetch>().mockResolvedValueOnce(list([applied])), {}, cache.storage)
    await open()
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.queryByRole('button', { name: t('apply') })).toBeNull()
  })
  it('resolves a lost retry acknowledgement by the new request breadcrumb while preserving old suggestions', async () => {
    const cache = panelStorage()
    cache.values.set(
      cache.key,
      JSON.stringify({
        requestId: 'new-retry-request',
        jobId: 'old',
        previousJobId: 'old',
        previousRequestId: 'old-request',
      }),
    )
    const retry = makeJob([proposal('one'), proposal('failed')], 'completed', 'new-retry')
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ job: retry, capabilities: { available: true, historicalReadFullLog: true } })),
      )
    setup(fetcher, { sessionIds: ['one', 'failed'] }, cache.storage)
    await open()
    expect(new URL(String(fetcher.mock.calls[0]![0])).searchParams.get('requestId')).toBe('new-retry-request')
    expect(screen.getByText('Category: 2')).toBeTruthy()
    expect(screen.getByRole('button', { name: t('apply') })).toBeTruthy()
    expect(JSON.parse(cache.values.get(cache.key)!)).toEqual({ requestId: 'new-retry-request', jobId: 'new-retry' })
    expect(fetcher.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true)
  })
  it.each(['cancelled', 'applied'] as const)('does not replay a cached %s result on opening', async (terminal) => {
    const cache = panelStorage()
    cache.values.set(cache.key, JSON.stringify({ requestId: 'old-request', jobId: 'current' }))
    const item: OrganizationBatchItemDTO = { ...proposal(), status: 'applied' }
    const job =
      terminal === 'cancelled'
        ? makeJob([], 'cancelled')
        : { ...makeJob([item]), phase: 'applied' as const, proposalCount: 0 }
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ job, capabilities: { available: true, historicalReadFullLog: true } })),
      )
    setup(fetcher, {}, cache.storage)
    await open()
    expect(cache.values.has(cache.key)).toBe(false)
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.getByRole('button', { name: t('start') })).toBeTruthy()
    expect(fetcher.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true)
  })
  it("leaves another browser's running job unclaimed when this browser has no breadcrumb", async () => {
    const cache = panelStorage()
    const foreign = makeJob([{ sessionId: 'one', status: 'pending', retryable: false }], 'running', 'foreign')
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(list([foreign]))
    setup(fetcher, {}, cache.storage)
    await open()
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.queryByRole('button', { name: t('cancel') })).toBeNull()
    expect((screen.getByRole('button', { name: t('start') }) as HTMLButtonElement).disabled).toBe(true)
    expect(cache.values.size).toBe(0)
    expect(fetcher.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true)
  })
  it('offers a concise lookup retry for a temporarily unavailable persisted request', async () => {
    const cache = panelStorage()
    cache.values.set(cache.key, JSON.stringify({ requestId: 'owned-request' }))
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            job: makeJob([proposal()]),
            capabilities: { available: true, historicalReadFullLog: true },
          }),
        ),
      )
    setup(fetcher, {}, cache.storage)
    await open()
    expect(screen.getByText(t('unavailable'))).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: t('retryRequest') }))
    await flush()
    expect(new URL(String(fetcher.mock.calls[1]![0])).searchParams.get('requestId')).toBe('owned-request')
    expect(screen.getByText('Category: 1')).toBeTruthy()
    expect(fetcher.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true)
  })
  it('retains an unavailable owned request and retries only its exact lookup', async () => {
    const cache = panelStorage()
    cache.values.set(cache.key, JSON.stringify({ requestId: 'owned-request' }))
    const ready = makeJob([proposal()])
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ job: ready, capabilities: { available: true, historicalReadFullLog: true } })),
      )
    setup(fetcher, {}, cache.storage)
    await open()
    expect(screen.getByText(t('failed'))).toBeTruthy()
    expect(cache.values.has(cache.key)).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: t('retryRequest') }))
    await flush()
    expect(new URL(String(fetcher.mock.calls[1]![0])).searchParams.get('requestId')).toBe('owned-request')
    expect(screen.getByText('Category: 1')).toBeTruthy()
    expect(fetcher.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true)
  })
})

describe('current-run preview panel with real primitives and fake HTTP', () => {
  it('opens idle despite saved results and starts the exact 350 candidates with inherited settings', async () => {
    const sessionIds = Array.from({ length: 350 }, (_, i) => `session-${i}`)
    const current = makeJob(sessionIds.map((sessionId) => proposal(sessionId)))
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list([makeJob([proposal('old')], 'completed', 'old')]))
      .mockResolvedValueOnce(post(current))
    setup(fetcher, { sessionIds, unclassified: 350 })
    expect(fetcher).not.toHaveBeenCalled()
    const dialog = await open()
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.queryByRole('button', { name: t('apply') })).toBeNull()
    await start()
    expect(payload(fetcher, 1)).toEqual({
      action: 'batch-start',
      workspaceId: 'ws',
      requestId: expect.any(String),
      preview: true,
      sessionIds,
    })
    expect(
      within(dialog)
        .getByRole('progressbar', { name: t('progress') })
        .getAttribute('max'),
    ).toBe('350')
    expect(screen.getByText(t('proposed'))).toBeTruthy()
    expect(screen.getByText('Category: 350')).toBeTruthy()
    expect(screen.queryByText(t('scope'))).toBeNull()
    expect(screen.queryByText(t('previewBudget'))).toBeNull()
  })
  it('ignores unrelated later history and counts only actual nonnull category writes after application', async () => {
    const current = makeJob([proposal()])
    const actual: OrganizationBatchItemDTO[] = [
      { ...proposal(), status: 'applied' },
      { sessionId: 'null', status: 'applied', taskSetId: null, retryable: false },
      { sessionId: 'keep', status: 'unchanged', code: 'keep', retryable: false },
    ]
    const applied = {
      ...current,
      phase: 'applied' as const,
      proposalCount: 0,
      items: actual,
      counts: organizationBatchCounts(actual),
    }
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(post(current))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            job: makeJob([proposal('old', 'Unrelated category')], 'completed', 'old'),
            capabilities: { available: true, historicalReadFullLog: true },
          }),
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ job: applied, capabilities: { available: true, historicalReadFullLog: true } })),
      )
    const { c } = setup(fetcher)
    await open()
    await start()
    c.refresh('ws', 'old')
    await flush()
    expect(screen.queryByText('Unrelated category: 1')).toBeNull()
    expect(screen.getByText('Category: 1')).toBeTruthy()
    c.refresh('ws', 'current')
    await flush()
    expect(screen.getByText(t('applied')).textContent).toContain('1')
    expect(screen.getByText(t('notNeeded')).textContent).toContain('1')
    fireEvent.click(screen.getByRole('button', { name: t('cancel') }))
    await flush()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })
  it('applies through the Host and refreshes the owner only after acknowledged writes', async () => {
    const wait = deferred<Response>()
    const applied = { ...makeJob([{ ...proposal(), status: 'applied' }]), phase: 'applied' as const, proposalCount: 0 }
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(post(makeJob([proposal()])))
      .mockReturnValueOnce(wait.promise)
    const onApplied = vi.fn()
    setup(fetcher, { onApplied })
    await open()
    await start()
    fireEvent.click(screen.getByRole('button', { name: t('apply') }))
    expect(onApplied).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect((screen.getByRole('button', { name: t('applying') }) as HTMLButtonElement).disabled).toBe(true)
    expect(payload(fetcher, 2)).toEqual({
      action: 'batch-apply',
      workspaceId: 'ws',
      jobId: 'current',
      expectedRevision: 'rev-current',
      requestId: expect.any(String),
    })
    wait.resolve(post(applied))
    await flush()
    expect(onApplied).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    fetcher.mockResolvedValue(list([applied]))
    await open()
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.getByRole('button', { name: t('start') })).toBeTruthy()
  })
  it('keeps an application conflict open and refreshes deliberately without replaying writes', async () => {
    const current = makeJob([proposal()])
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(post(current))
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            job: { ...current, revision: 'new-revision' },
            capabilities: { available: true, historicalReadFullLog: true },
          }),
        ),
      )
    const onApplied = vi.fn()
    setup(fetcher, { onApplied })
    await open()
    await start()
    fireEvent.click(screen.getByRole('button', { name: t('apply') }))
    await flush()
    expect(screen.getByText(t('conflict'))).toBeTruthy()
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(onApplied).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: t('retryRequest') }))
    await flush()
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2)
    expect((screen.getByRole('button', { name: t('apply') }) as HTMLButtonElement).disabled).toBe(false)
  })
  it.each([
    { items: [] },
    { items: [{ sessionId: 'one', status: 'unchanged', code: 'keep', retryable: false }] },
    { items: [{ sessionId: 'one', status: 'failed', code: 'provider-failed', retryable: true }] },
  ] satisfies { items: OrganizationBatchItemDTO[] }[])(
    'always offers cancel/apply for finished preview %j and cancel never refreshes assignments',
    async ({ items }) => {
      const current = makeJob(items)
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(list())
        .mockResolvedValueOnce(post(current))
        .mockResolvedValueOnce(post({ ...current, state: 'cancelled' }))
      const onApplied = vi.fn()
      setup(fetcher, { onApplied })
      await open()
      await start()
      expect(screen.getByRole('button', { name: t('apply') })).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: t('cancel') }))
      await flush()
      expect(payload(fetcher, 2).action).toBe('batch-cancel')
      expect(onApplied).not.toHaveBeenCalled()
      expect(screen.queryByRole('dialog')).toBeNull()
    },
  )
  it('retries only safe failed items and follows the returned ID while retaining earlier proposals', async () => {
    const items: OrganizationBatchItemDTO[] = [
      proposal(),
      { sessionId: 'failed', status: 'failed', code: 'provider-failed', retryable: true },
      { sessionId: 'unknown', status: 'interrupted', code: 'unknown-dispatch', retryable: false },
    ]
    const retried = makeJob([proposal(), proposal('failed')], 'completed', 'retry')
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(post(makeJob(items)))
      .mockResolvedValueOnce(post(retried))
    setup(fetcher, { sessionIds: ['one', 'failed', 'unknown'] })
    await open()
    await start()
    fireEvent.click(screen.getByRole('button', { name: t('retryFailed') }))
    await flush()
    expect(payload(fetcher, 2)).toMatchObject({ action: 'batch-retry', jobId: 'current', sessionIds: ['failed'] })
    expect(screen.getByText('Category: 2')).toBeTruthy()
  })
  it('counts only keep/unchanged as not needed, not stale skips', async () => {
    const items: OrganizationBatchItemDTO[] = [
      proposal(),
      { sessionId: 'keep', status: 'skipped', code: 'keep', retryable: false },
      { sessionId: 'stale', status: 'skipped', code: 'stale', retryable: false },
      { sessionId: 'unchanged', status: 'unchanged', retryable: false },
    ]
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(post(makeJob(items)))
    setup(fetcher, { sessionIds: items.map((item) => item.sessionId) })
    await open()
    await start()
    expect(screen.getByText(t('notNeeded')).textContent).toContain('2')
  })
  it('does not depend on model availability to apply or cancel a completed preview', async () => {
    const current = makeJob([proposal()])
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(post(current))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ job: current, capabilities: { available: false, historicalReadFullLog: true } })),
      )
      .mockResolvedValueOnce(
        post({
          ...current,
          items: [{ ...proposal(), status: 'applied' }],
          counts: organizationBatchCounts([{ ...proposal(), status: 'applied' }]),
          phase: 'applied',
          proposalCount: 0,
        }),
      )
    const { c } = setup(fetcher)
    await open()
    await start()
    c.refresh('ws', 'current')
    await flush()
    expect((screen.getByRole('button', { name: t('apply') }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: t('cancel') }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: t('apply') }))
    await flush()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('X cancels this running preview and stops polling; reopening stays idle', async () => {
    vi.useFakeTimers()
    const current = makeJob([{ sessionId: 'one', status: 'pending', retryable: false }], 'running')
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(post(current))
      .mockResolvedValueOnce(post(makeJob([], 'cancelled')))
      .mockResolvedValue(list([makeJob([proposal()])]))
    const { c } = setup(fetcher)
    const entry = screen.getByRole('button', { name: t('open') })
    entry.focus()
    await open()
    await start()
    close()
    await flush()
    expect(document.activeElement).toBe(entry)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000)
    })
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(c.getSnapshot('ws').jobs[0]?.state).toBe('cancelled')
    expect(payload(fetcher, 2).action).toBe('batch-cancel')
    await open()
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2)
  })
  it.each(['start', 'apply', 'cancel'] as const)(
    'fences late %s on deactivate, drains its acknowledgement and discards only its own preview',
    async (action) => {
      const wait = deferred<Response>()
      const current = makeJob([proposal()])
      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(list())
      if (action !== 'start') fetcher.mockResolvedValueOnce(post(current))
      fetcher.mockReturnValueOnce(wait.promise)
      if (action === 'start') fetcher.mockResolvedValueOnce(post({ ...current, state: 'cancelled' }))
      fetcher.mockResolvedValue(list())
      const onApplied = vi.fn()
      const { props, view } = setup(fetcher, { onApplied })
      await open()
      if (action !== 'start') await start()
      fireEvent.click(screen.getByRole('button', { name: t(action) }))
      const signal = fetcher.mock.calls.at(-1)![1]!.signal!
      view.rerender(<BatchPanel {...props} active={false} />)
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(signal.aborted).toBe(false)
      const appliedItem: OrganizationBatchItemDTO = { ...proposal(), status: 'applied' }
      wait.resolve(
        post(
          action === 'apply'
            ? {
                ...current,
                phase: 'applied',
                proposalCount: 0,
                items: [appliedItem],
                counts: organizationBatchCounts([appliedItem]),
              }
            : action === 'cancel'
              ? { ...current, state: 'cancelled' }
              : current,
        ),
      )
      await flush()
      expect(onApplied).not.toHaveBeenCalled()
      expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2)
      view.rerender(<BatchPanel {...props} active />)
      await open()
      expect(screen.queryByRole('progressbar')).toBeNull()
    },
  )
  it('X during start waits for the returned job identity and discards it rather than orphaning running work', async () => {
    const wait = deferred<Response>()
    const current = makeJob([{ sessionId: 'one', status: 'pending', retryable: false }], 'running')
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockReturnValueOnce(wait.promise)
      .mockResolvedValueOnce(post(makeJob([], 'cancelled')))
    setup(fetcher)
    await open()
    fireEvent.click(screen.getByRole('button', { name: t('start') }))
    close()
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(fetcher.mock.calls[1]![1]!.signal!.aborted).toBe(false)
    wait.resolve(post(current))
    await flush()
    expect(payload(fetcher, 2)).toMatchObject({ action: 'batch-cancel', jobId: 'current' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('X and inactivity during lost-ACK recovery cancel the exact recovered job without starting again', async () => {
    const lookup = deferred<Response>()
    const current = makeJob([{ sessionId: 'one', status: 'pending', retryable: false }], 'running')
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockRejectedValueOnce(new Error('lost ack'))
      .mockReturnValueOnce(lookup.promise)
      .mockResolvedValueOnce(post(makeJob([], 'cancelled')))
      .mockResolvedValue(list())
    const { props, view } = setup(fetcher)
    await open()
    fireEvent.click(screen.getByRole('button', { name: t('start') }))
    close()
    await flush()
    expect(new URL(String(fetcher.mock.calls[2]![0])).searchParams.has('requestId')).toBe(true)
    view.rerender(<BatchPanel {...props} active={false} />)
    expect(fetcher.mock.calls[2]![1]!.signal!.aborted).toBe(false)
    lookup.resolve(
      new Response(JSON.stringify({ job: current, capabilities: { available: true, historicalReadFullLog: true } })),
    )
    await flush()
    expect(payload(fetcher, 3)).toMatchObject({ action: 'batch-cancel', jobId: 'current' })
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2)
    view.rerender(<BatchPanel {...props} active />)
    await open()
    expect(screen.queryByRole('progressbar')).toBeNull()
  })
  it('does not close or claim cancellation when both acknowledgement and exact recovery are unavailable', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('still offline'))
    setup(fetcher)
    await open()
    await start()
    expect(screen.getByText(t('failed'))).toBeTruthy()
    close()
    await flush()
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })
  it('a failed X cancellation leaves the preview open and never claims discard', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(post(makeJob([proposal()])))
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
    setup(fetcher)
    await open()
    await start()
    close()
    await flush()
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByText(t('conflict'))).toBeTruthy()
  })
  it('uses controlled ownership and dismisses on deactivation without automatically reopening', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(list())
    const onOpenChange = vi.fn()
    const { props, view } = setup(fetcher, { open: true, onOpenChange })
    await flush()
    expect(screen.queryByRole('button', { name: t('open') })).toBeNull()
    view.rerender(<BatchPanel {...props} active={false} />)
    expect(onOpenChange).toHaveBeenCalledWith(false)
    view.rerender(<BatchPanel {...props} open={false} active />)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it.each([{ active: false }, { wide: false }, { workspaceId: '' }])(
    'has zero HTTP while inactive/narrow/missing workspace: %j',
    async (extra) => {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(list())
      setup(fetcher, extra)
      fireEvent.click(screen.getByRole('button', { name: t('open') }))
      await flush()
      expect(fetcher).not.toHaveBeenCalled()
    },
  )
  it('workspace switch fences late reads and closes the old panel', async () => {
    const wait = deferred<Response>()
    const fetcher = vi.fn<typeof fetch>().mockReturnValueOnce(wait.promise).mockResolvedValueOnce(list())
    const { c, props, view } = setup(fetcher)
    fireEvent.click(screen.getByRole('button', { name: t('open') }))
    view.rerender(<BatchPanel {...props} workspaceId="other" />)
    expect(fetcher.mock.calls[0]![1]!.signal!.aborted).toBe(true)
    wait.resolve(list([makeJob([proposal()])]))
    await flush()
    expect(c.getSnapshot('ws').jobs).toEqual([])
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('keeps bilingual keys aligned and maps only safe controller states', () => {
    expect(Object.keys(ORGANIZATION_BATCH_COPY.en).sort()).toEqual(Object.keys(ORGANIZATION_BATCH_COPY.zh).sort())
    const state: OrganizationBatchClientState = { jobs: [], pending: false, status: 'ready' }
    expect(organizationBatchMessage(state)).toBeUndefined()
    expect(organizationBatchMessage({ ...state, error: 'conflict' })).toBe('conflict')
    expect(organizationBatchMessage({ ...state, error: 'cancelled' })).toBe('dropped')
    expect(organizationBatchMessage({ ...state, status: 'failed' })).toBe('failed')
    expect(organizationBatchMessage({ ...state, status: 'invalid' })).toBe('invalid')
  })
})
