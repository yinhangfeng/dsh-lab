import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createTaskStateController,
  type TaskStateController,
} from '../../src/client/organization/task-state-controller.ts'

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
function setup(fetcher: typeof fetch) {
  const controller = createTaskStateController({
    url: () => 'https://example.test/dev-kit/api/session-organization/states',
    fetch: fetcher,
    document: { visibilityState: 'visible' },
  })
  controllers.push(controller)
  return controller
}
async function flush() {
  for (let i = 0; i < 30; i++) await Promise.resolve()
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
