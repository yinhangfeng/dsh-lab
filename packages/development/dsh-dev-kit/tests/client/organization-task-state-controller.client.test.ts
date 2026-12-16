import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createTaskStateController,
  ENGAGEMENT_IDLE_MS,
  type TaskStateController,
} from '../../src/client/organization/task-state-controller.ts'
import { ENGAGED_HEADER } from '../../src/session-organization/task-state-types.ts'

const controllers: TaskStateController[] = []
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose()
  vi.useRealTimers()
})
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const response = (state = 'unacknowledged') => new Response(JSON.stringify({ states: [{ sessionId: 'a', state }] }))
class VisibilityDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = 'visible'
  setVisibility(state: DocumentVisibilityState) {
    this.visibilityState = state
    this.dispatchEvent(new Event('visibilitychange'))
  }
}
function setup(fetcher: typeof fetch, document = new VisibilityDocument()) {
  const controller = createTaskStateController({
    url: () => 'https://example.test/dev-kit/api/session-organization/states',
    fetch: fetcher,
    document,
  })
  controllers.push(controller)
  return controller
}
async function flush() {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}
function headersOf(fetcher: ReturnType<typeof vi.fn<typeof fetch>>, call: number): Record<string, string> {
  const init = fetcher.mock.calls[call]?.[1] as RequestInit | undefined
  return (init?.headers ?? {}) as Record<string, string>
}

describe('shared Session completion state controller', () => {
  it('shares one polling lease across sidebar and composer and stops after the final release', async () => {
    vi.useFakeTimers()
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response())
    const controller = setup(fetcher)
    const sidebar = controller.retain(),
      composer = controller.retain()
    await flush()
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().states.get('a')).toBe('unacknowledged')
    sidebar.dispose()
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetcher).toHaveBeenCalledTimes(2)
    composer.dispose()
    await vi.advanceTimersByTimeAsync(15000)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('retires a hung request and retries instead of stopping the five-second poll forever', async () => {
    vi.useFakeTimers()
    const hung = deferred<Response>()
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response('idle'))
      .mockImplementationOnce(() => hung.promise)
      .mockResolvedValueOnce(response('unviewed'))
    const controller = setup(fetcher)
    controller.retain()
    await flush()
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetcher).toHaveBeenCalledTimes(2)
    const signal = fetcher.mock.calls[1]![1]!.signal!
    await vi.advanceTimersByTimeAsync(10000)
    expect(signal.aborted).toBe(true)
    expect(controller.getSnapshot().status).toBe('failed')
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(controller.getSnapshot().states.get('a')).toBe('unviewed')
    hung.resolve(response('idle'))
    await flush()
    expect(controller.getSnapshot().states.get('a')).toBe('unviewed')
    expect(vi.getTimerCount()).toBe(1)
  })

  it('aborts a suspended response body on hide and refreshes immediately on return to the foreground', async () => {
    vi.useFakeTimers()
    const document = new VisibilityDocument()
    const body = deferred<unknown>()
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response('idle'))
      .mockResolvedValueOnce({ ok: true, json: () => body.promise } as unknown as Response)
      .mockResolvedValueOnce(response('unviewed'))
    const controller = setup(fetcher, document)
    controller.retain()
    await flush()
    await vi.advanceTimersByTimeAsync(5000)
    document.setVisibility('hidden')
    expect(fetcher.mock.calls[1]![1]!.signal!.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(20000)
    expect(fetcher).toHaveBeenCalledTimes(2)
    document.setVisibility('visible')
    await flush()
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(controller.getSnapshot().states.get('a')).toBe('unviewed')
    // A retired body's finally must not postpone the current polling deadline.
    await vi.advanceTimersByTimeAsync(4000)
    body.resolve({ states: [{ sessionId: 'a', state: 'idle' }] })
    await flush()
    expect(controller.getSnapshot().states.get('a')).toBe('unviewed')
    fetcher.mockResolvedValueOnce(response('unviewed'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetcher).toHaveBeenCalledTimes(4)
  })

  it('bounds response-body parsing as well as the initial fetch', async () => {
    vi.useFakeTimers()
    const body = deferred<unknown>()
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce({ ok: true, json: () => body.promise } as unknown as Response)
      .mockResolvedValueOnce(response('unviewed'))
    const controller = setup(fetcher)
    controller.retain()
    await flush()
    await vi.advanceTimersByTimeAsync(15000)
    expect(fetcher.mock.calls[0]![1]!.signal!.aborted).toBe(true)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(controller.getSnapshot().states.get('a')).toBe('unviewed')
    body.resolve({ states: [{ sessionId: 'a', state: 'idle' }] })
    await flush()
    expect(controller.getSnapshot().states.get('a')).toBe('unviewed')
  })

  it('keeps hidden leases dormant and removes its listener after the last idempotent release', async () => {
    vi.useFakeTimers()
    const document = new VisibilityDocument()
    document.setVisibility('hidden')
    const add = vi.spyOn(document, 'addEventListener')
    const remove = vi.spyOn(document, 'removeEventListener')
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => response())
    const controller = setup(fetcher, document)
    const sidebar = controller.retain(),
      composer = controller.retain()
    controller.refresh()
    await flush()
    expect(fetcher).not.toHaveBeenCalled()
    expect(add).toHaveBeenCalledTimes(1)
    document.setVisibility('visible')
    await flush()
    expect(fetcher).toHaveBeenCalledTimes(1)
    sidebar.dispose()
    sidebar.dispose()
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetcher).toHaveBeenCalledTimes(2)
    composer.dispose()
    expect(remove).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    document.setVisibility('hidden')
    document.setVisibility('visible')
    await vi.advanceTimersByTimeAsync(15000)
    expect(fetcher).toHaveBeenCalledTimes(2)
    controller.dispose()
    controller.retain().dispose()
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('does not resurrect the finished state from a GET still parsing after accepted acknowledgement', async () => {
    const body = deferred<unknown>()
    const parse = vi.fn(() => body.promise)
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce({ ok: true, json: parse } as unknown as Response)
      .mockResolvedValueOnce(new Response('{}'))
    const controller = setup(fetcher)
    controller.retain()
    await flush()
    controller.refresh()
    await flush()
    expect(parse).toHaveBeenCalledTimes(1)
    expect(await controller.acknowledge('a')).toBe(true)
    expect(controller.getSnapshot()).toMatchObject({ status: 'ready' })
    expect(controller.getSnapshot().states.get('a')).toBe('idle')
    expect(fetcher.mock.calls[1]![1]!.signal!.aborted).toBe(true)
    expect(JSON.parse(String(fetcher.mock.calls[2]![1]!.body))).toEqual({ action: 'ack', sessionId: 'a' })
    body.resolve({ states: [{ sessionId: 'a', state: 'unviewed' }] })
    await flush()
    expect(controller.getSnapshot()).toMatchObject({ status: 'ready' })
    expect(controller.getSnapshot().states.get('a')).toBe('idle')
  })

  it('keeps the reminder when acknowledgement fails', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
    const controller = setup(fetcher)
    controller.retain()
    await flush()
    expect(await controller.acknowledge('a')).toBe(false)
    expect(controller.getSnapshot().states.get('a')).toBe('unacknowledged')
  })

  it('renews the engagement claim on every poll and drops it when told to', async () => {
    vi.useFakeTimers()
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response())
    const controller = setup(fetcher)
    controller.retain()
    await flush()
    // Nothing is claimed until the reader acts, and an idle tab never sends an empty
    // claim that would cancel another tab's.
    expect(headersOf(fetcher, 0)).not.toHaveProperty(ENGAGED_HEADER)
    expect(await controller.engage('a')).toBe(true)
    await vi.advanceTimersByTimeAsync(5000)
    // The claim rides on the ordinary poll, so a browser that stops polling also stops
    // renewing it instead of leaving a stale "someone is reading" behind.
    expect(headersOf(fetcher, fetcher.mock.calls.length - 1)[ENGAGED_HEADER]).toBe('a')
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toEqual({ action: 'engage', sessionId: 'a' })
    expect(await controller.engage(null)).toBe(true)
    await vi.advanceTimersByTimeAsync(5000)
    expect(headersOf(fetcher, fetcher.mock.calls.length - 1)).not.toHaveProperty(ENGAGED_HEADER)
  })

  it('stops renewing a claim nobody has acted on for a long time', async () => {
    vi.useFakeTimers()
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response())
    const controller = setup(fetcher)
    controller.retain()
    await flush()
    expect(await controller.engage('a')).toBe(true)
    await vi.advanceTimersByTimeAsync(5000)
    expect(headersOf(fetcher, fetcher.mock.calls.length - 1)[ENGAGED_HEADER]).toBe('a')
    // A page left in front of an empty chair keeps polling but is no longer evidence of a
    // reader, so the claim ages out instead of renewing forever.
    vi.setSystemTime(Date.now() + ENGAGEMENT_IDLE_MS + 1)
    await vi.advanceTimersByTimeAsync(5000)
    expect(headersOf(fetcher, fetcher.mock.calls.length - 1)).not.toHaveProperty(ENGAGED_HEADER)
    // Acting again renews it, and that is a change the Host needs to hear only once.
    expect(await controller.engage('a')).toBe(true)
    await vi.advanceTimersByTimeAsync(5000)
    expect(headersOf(fetcher, fetcher.mock.calls.length - 1)[ENGAGED_HEADER]).toBe('a')
  })

  it('does not restart a read when a view POST settles after the last lease was released', async () => {
    vi.useFakeTimers()
    const post = deferred<Response>()
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response('unviewed'))
      .mockImplementationOnce(() => post.promise)
    const controller = setup(fetcher)
    const lease = controller.retain()
    await flush()
    const viewing = controller.view('a')
    lease.dispose()
    post.resolve(new Response('{}'))
    expect(await viewing).toBe(true)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(15000)
    expect(fetcher).toHaveBeenCalledTimes(2)
    // A later owner still refreshes from Host instead of trusting the old snapshot.
    fetcher.mockResolvedValueOnce(response('unacknowledged'))
    controller.retain()
    await flush()
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(controller.getSnapshot().states.get('a')).toBe('unacknowledged')
  })

  it('does not publish a late acknowledgement after module disposal', async () => {
    const post = deferred<Response>()
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response())
      .mockImplementationOnce(() => post.promise)
    const controller = setup(fetcher)
    controller.retain()
    await flush()
    const listener = vi.fn()
    controller.subscribe(listener)
    const acknowledging = controller.acknowledge('a')
    controller.dispose()
    post.resolve(new Response('{}'))
    expect(await acknowledging).toBe(false)
    expect(listener).not.toHaveBeenCalled()
    expect(controller.getSnapshot().states.size).toBe(0)
  })
})
