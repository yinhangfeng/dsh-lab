import { afterEach, describe, expect, it, vi } from 'vitest'
import { WriteCoalescer } from '../../src/directory-activity/write-coalescer.ts'
afterEach(() => vi.useRealTimers())
const turn = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

describe('bounded raw durability scheduling', () => {
  it('coalesces a thousand events into one write without endlessly resetting the window', async () => {
    vi.useFakeTimers()
    const write = vi.fn(async (_id: string) => {}),
      scheduler = new WriteCoalescer(write, 1000)
    for (let i = 0; i < 1000; i++) scheduler.mark('s')
    expect(write).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(write).toHaveBeenCalledExactlyOnceWith('s')
    expect(scheduler.pending).toBe(0)
    await scheduler.close()
  })
  it('keeps at most one write and one follow-up while a medium is slow', async () => {
    vi.useFakeTimers()
    let done!: () => void
    const write = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            done = resolve
          }),
      ),
      scheduler = new WriteCoalescer(write, 10)
    scheduler.mark('s')
    await vi.advanceTimersByTimeAsync(10)
    for (let i = 0; i < 100; i++) scheduler.mark('s')
    await vi.advanceTimersByTimeAsync(100)
    expect(write).toHaveBeenCalledTimes(1)
    done()
    await turn()
    await vi.advanceTimersByTimeAsync(10)
    expect(write).toHaveBeenCalledTimes(2)
    done()
    await turn()
    await scheduler.close()
  })
  it('flush saves the current cut immediately and does not wait for a future timer', async () => {
    vi.useFakeTimers()
    const write = vi.fn(async (_id: string) => {}),
      scheduler = new WriteCoalescer(write, 1000)
    scheduler.mark('s')
    await scheduler.flush('s')
    expect(write).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1000)
    expect(write).toHaveBeenCalledOnce()
    await scheduler.close()
  })
  it('failed writes remain dirty and a flush retries, without automatic failure spin', async () => {
    vi.useFakeTimers()
    const fail = vi.fn(),
      write = vi.fn(async (_id: string) => {}).mockRejectedValueOnce(new Error('private')),
      scheduler = new WriteCoalescer(write, 10, fail)
    scheduler.mark('s')
    await vi.advanceTimersByTimeAsync(10)
    expect(scheduler.pending).toBe(1)
    expect(fail).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1000)
    expect(write).toHaveBeenCalledOnce()
    await scheduler.flush('s')
    expect(write).toHaveBeenCalledTimes(2)
    expect(scheduler.pending).toBe(0)
    await scheduler.close()
  })
  it('close fences new marks and drains only already confirmed dirty records', async () => {
    vi.useFakeTimers()
    const write = vi.fn(async (_id: string) => {}),
      scheduler = new WriteCoalescer(write, 1000)
    scheduler.mark('a')
    scheduler.mark('b')
    await scheduler.close()
    scheduler.mark('late')
    expect(write.mock.calls.map((args) => args[0]).sort()).toEqual(['a', 'b'])
    await vi.advanceTimersByTimeAsync(1000)
    expect(write).toHaveBeenCalledTimes(2)
  })
})
