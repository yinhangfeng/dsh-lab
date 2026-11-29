// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TerminalViewState } from '@deepseek-ai/dsh-api-terminal-controller/client'
import { command, observe, freshIdentity, type ObservedTerminalView } from '../../src/client/terminal-launcher.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})
function fixture() {
  const { id } = freshIdentity()
  let value: TerminalViewState = {
    phase: 'connected',
    writable: true,
    info: {
      id,
      state: 'running',
      title: 'fresh',
      shell: { path: '/bin/bash', args: ['-i'], name: 'bash' },
      cwd: '/w',
      cols: 80,
      rows: 24,
      exitCode: null,
      origin: 'user',
      control: 'user',
    },
  }
  const listeners = new Set<() => void>()
  const view: ObservedTerminalView = {
    id,
    write: vi.fn(),
    state: {
      getSnapshot: () => value,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
  }
  return {
    view,
    listeners,
    frame(data: string, revision: number, patch: Partial<TerminalViewState> = {}) {
      value = { ...value, ...patch, render: { revision, frame: { type: 'output', sequence: revision, data } } }
      for (const listener of listeners) listener()
    },
  }
}
const nonce = '1'.repeat(32)

describe('typed native terminal observer with real DOM event cancellation', () => {
  it('waits for split editor readiness, writes once, and accepts only its exact completion nonce', async () => {
    const f = fixture(),
      lifetime = new AbortController()
    const result = observe(f.view, f.view.id, "/w/a'b", nonce, lifetime.signal)
    f.frame('Welcome $ ', 1)
    expect(f.view.write).not.toHaveBeenCalled()
    f.frame('\x1b[?200', 2)
    expect(f.view.write).not.toHaveBeenCalled()
    f.frame('4h', 3)
    expect(f.view.write).toHaveBeenCalledExactlyOnceWith(command("/w/a'b", nonce))
    let settled = false
    const done = result.then(() => {
      settled = true
    })
    f.frame(command("/w/a'b", nonce), 4)
    f.frame(`\x1b]777;dev-kit;${'2'.repeat(32)};ok\x07`, 5)
    await Promise.resolve()
    expect(settled).toBe(false)
    f.frame(`\x1b]777;dev-kit;${nonce};ok\x07`, 6)
    await done
    expect(f.listeners.size).toBe(0)
  })
  it('abort from a real focused DOM control stops unsent initialization without blocking input', async () => {
    const f = fixture(),
      lifetime = new AbortController()
    const result = observe(f.view, f.view.id, '/w', nonce, lifetime.signal)
    const input = render(
      <input aria-label="Native terminal keyboard" onKeyDown={() => lifetime.abort()} />,
    ).getByLabelText('Native terminal keyboard')
    input.focus()
    fireEvent.keyDown(input, { key: 'x' })
    await expect(result).rejects.toThrow('cancelled')
    f.frame('\x1b[?2004h', 1)
    expect(f.view.write).not.toHaveBeenCalled()
    expect(f.listeners.size).toBe(0)
  })
  it('timeout clears observer/timer and never retries cd', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const result = observe(f.view, f.view.id, '/w', nonce, new AbortController().signal, 100)
    const assertion = expect(result).rejects.toThrow('timeout')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(101)
    })
    await assertion
    expect(f.listeners.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(f.view.write).not.toHaveBeenCalled()
  })
  it('a directory error or disconnection is not success and input is never replayed', async () => {
    const f = fixture()
    const result = observe(f.view, f.view.id, '/gone', nonce)
    f.frame('\x1b[?2004h', 1)
    f.frame(`\x1b]777;dev-kit;${nonce};error\x07`, 2)
    await expect(result).rejects.toThrow('directory')
    expect(f.view.write).toHaveBeenCalledTimes(1)
    const next = fixture(),
      cancelled = observe(next.view, next.view.id, '/w', nonce)
    next.frame('\x1b[?2004h', 1)
    next.frame('', 2, { phase: 'disconnected' })
    await expect(cancelled).rejects.toThrow('input')
    next.frame('\x1b[?2004h', 3, { phase: 'connected' })
    expect(next.view.write).toHaveBeenCalledTimes(1)
  })
})
