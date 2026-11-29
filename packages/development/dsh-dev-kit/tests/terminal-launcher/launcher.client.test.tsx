// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TerminalViewState } from '@deepseek-ai/dsh-api-terminal-controller/client'
import type {
  TerminalCreateRequest,
  TerminalShell,
  WebTerminalInfo,
} from '@deepseek-ai/dsh-api-terminal-controller/types'
import {
  available,
  command,
  createLauncher,
  creationFailure,
  quote,
  supported,
} from '../../src/client/terminal-launcher.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close()
  vi.useRealTimers()
  vi.restoreAllMocks()
})
it('transfers accepted initialization away from the Modal signal and still completes the owned CD handshake', async () => {
  const f = fixture(),
    signal = new AbortController()
  const id = await f.launcher.open(seat, '/desired', vi.fn(), signal.signal)
  signal.abort()
  expect(f.launcher.record(id)?.finished).toBe(false)
  f.frame('\u001b[?2004h', 1)
  expect(f.write).toHaveBeenCalledWith(command('/desired', f.launcher.record(id)!.nonce))
  f.frame(`\u001b]777;dev-kit;${f.launcher.record(id)!.nonce};ok\u0007`, 2)
  await Promise.resolve()
  expect(f.launcher.record(id)?.error).toBeUndefined()
  expect(f.launcher.record(id)?.finished).toBe(true)
})
const seat = 'seat' as SessionId
const shell: TerminalShell = { path: '/bin/bash', args: ['-i'], name: 'bash' }
function fixture() {
  const ctx = new Context(),
    inventory: WebTerminalInfo[] = [],
    tabs: Array<{ id: string; kind: string; contentId: string }> = []
  let mounted: SessionId | undefined = seat,
    state: TerminalViewState = { phase: 'connecting', writable: false }
  const mounts = new Set<() => void>(),
    tabListeners = new Set<() => void>(),
    viewListeners = new Set<() => void>(),
    navigations = new Set<() => void>()
  const lifetime = new AbortController()
  let navigation: { address: string; revision: number; params: { terminalId: WebTerminalInfo['id'] } } | undefined
  const occurrence = {
    signal: lifetime.signal,
    navigation: {
      getSnapshot: () => navigation,
      subscribe: (fn: () => void) => {
        navigations.add(fn)
        return () => {
          navigations.delete(fn)
        }
      },
    },
  }
  const write = vi.fn(),
    nativeView = vi.fn(() => ({
      id: inventory[0]!.id,
      state: {
        getSnapshot: () => state,
        subscribe: (fn: () => void) => {
          viewListeners.add(fn)
          return () => {
            viewListeners.delete(fn)
          }
        },
      },
      write,
    }))
  const openTab = vi.fn((_kind: string, options: { params: { terminalId: WebTerminalInfo['id'] } }) => {
    navigation = { address: 'fresh-address', revision: 1, params: options.params }
    tabs.push({ id: 'fresh-tab', kind: 'terminal', contentId: navigation.address })
    for (const fn of tabListeners) fn()
  })
  const create = vi.fn(async (_sessionId: SessionId, request: TerminalCreateRequest) => {
    const info: WebTerminalInfo = {
      id: request.id,
      state: 'running',
      title: 'fresh',
      shell,
      cwd: '/w',
      cols: 80,
      rows: 24,
      exitCode: null,
      origin: 'user',
      control: 'user',
    }
    inventory.push(info)
    state = { phase: 'connected', writable: true, info }
    return { ok: true as const, value: info }
  })
  const recover = vi.fn(async () => inventory)
  const install = (name: string, value: unknown) => {
    ctx.provide(name)
    ctx.set(name, value)
  }
  install('sidebarRight', {
    tabsIn: () => tabs,
    tabDomain: { occurrence: () => occurrence },
    mounted: {
      getSnapshot: () => mounted,
      subscribe: (fn: () => void) => {
        mounts.add(fn)
        return () => {
          mounts.delete(fn)
        }
      },
    },
    openTabs: {
      subscribe: (fn: () => void) => {
        tabListeners.add(fn)
        return () => {
          tabListeners.delete(fn)
        }
      },
    },
    openTab,
    focusedTarget: () => ({ sessionId: seat, tabId: 'fresh-tab', occurrence }),
    isTargetCurrent: () => true,
  })
  install('webTerminals', {
    view: nativeView,
    recover,
    launchShells: async () => ({ shells: [shell], selectedShell: shell.path }),
  })
  install('remote', { terminal: { create } })
  const launcher = createLauncher(ctx)
  cleanups.push(async () => {
    launcher.dispose()
    await ctx.fiber.dispose()
  })
  return {
    launcher,
    ctx,
    create,
    openTab,
    write,
    recover,
    lifetime,
    navigations,
    mounts,
    tabListeners,
    viewListeners,
    frame(data: string, revision: number) {
      state = { ...state, render: { revision, frame: { type: 'output', sequence: revision, data } } }
      for (const fn of viewListeners) fn()
    },
    switchSeat() {
      mounted = 'other' as SessionId
      for (const fn of mounts) fn()
    },
    navigate() {
      if (navigation) navigation = { ...navigation, revision: 2 }
      for (const fn of navigations) fn()
    },
  }
}

describe('typed native terminal launch source ownership', () => {
  it('allocates native identity, recovers exact inventory and binds only the fresh occurrence before one cd', async () => {
    const f = fixture(),
      report = vi.fn(),
      id = await f.launcher.open(seat, "/w/a'b", report)
    expect(f.create).toHaveBeenCalledWith(
      seat,
      { id, shellPath: '/bin/bash', cols: 80, rows: 24 },
      expect.any(AbortSignal),
    )
    expect(f.recover).toHaveBeenCalledWith(seat, true)
    expect(f.openTab).toHaveBeenCalledWith('terminal', { params: { terminalId: id } })
    expect(f.write).not.toHaveBeenCalled()
    f.frame('\x1b[?2004h', 1)
    const record = f.launcher.record(id)!
    expect(f.write).toHaveBeenCalledExactlyOnceWith(command("/w/a'b", record.nonce))
    f.frame(`\x1b]777;dev-kit;${record.nonce};ok\x07`, 2)
    await vi.waitFor(() => expect(record.finished).toBe(true))
    expect(report).not.toHaveBeenCalled()
    expect(f.viewListeners.size).toBe(0)
    f.launcher.dispose()
    f.launcher.dispose()
    expect(f.mounts.size).toBe(0)
  })
  it('cancels pending initialization on real DOM input without closing or replaying native state', async () => {
    const f = fixture(),
      id = await f.launcher.open(seat, '/w'),
      input = document.createElement('input')
    document.body.append(input)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true }))
    input.remove()
    expect(f.launcher.record(id)?.error).toBe('cancelled')
    f.frame('\x1b[?2004h', 1)
    expect(f.write).not.toHaveBeenCalled()
    expect(f.viewListeners.size).toBe(0)
  })
  it('cancels on changed navigation and source Session ownership', async () => {
    const first = fixture(),
      id = await first.launcher.open(seat, '/w')
    first.navigate()
    expect(first.launcher.record(id)?.error).toBe('cancelled')
    const second = fixture(),
      other = await second.launcher.open(seat, '/w')
    second.switchSeat()
    expect(second.launcher.record(other)?.error).toBe('cancelled')
    expect(second.write).not.toHaveBeenCalled()
  })
  it('rejects invalid roots, wrong source Sessions, disposed launchers and quota failures', async () => {
    const f = fixture()
    await expect(f.launcher.open(seat, 'relative')).rejects.toThrow('invalid')
    await expect(f.launcher.open('other' as SessionId, '/w')).rejects.toThrow('cancelled')
    f.create.mockImplementationOnce(async () => {
      throw { code: 'terminal/limit-reached', message: 'private' }
    })
    const warn = vi.spyOn(window.console, 'warn').mockImplementation(() => {})
    await expect(f.launcher.open(seat, '/w')).rejects.toThrow('limit')
    expect(warn).toHaveBeenCalledWith('Dev Kit native terminal creation rejected', 'terminal/limit-reached')
    f.launcher.dispose()
    await expect(f.launcher.open(seat, '/w')).rejects.toThrow('capacity')
  })
  it('times out bounded pending work without any terminal close authority', async () => {
    vi.useFakeTimers()
    const f = fixture(),
      report = vi.fn(),
      id = await f.launcher.open(seat, '/w', report)
    await vi.advanceTimersByTimeAsync(15001)
    expect(f.launcher.record(id)?.error).toBe('timeout')
    expect(report).toHaveBeenCalledExactlyOnceWith('timeout')
    expect(f.viewListeners.size).toBe(0)
    f.launcher.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })
  it('checks exact supported shell/quoting and exposes only safe creation failure categories', () => {
    expect(supported(shell)).toBe(true)
    expect(supported({ ...shell, args: ['-c'] })).toBe(false)
    expect(quote("/w/a'b")).toBe("'/w/a'\\''b'")
    expect(() => quote('relative')).toThrow('invalid')
    expect(() => command('/w', 'short')).toThrow('invalid')
    expect(available({})).toBe(false)
    vi.spyOn(window.console, 'warn').mockImplementation(() => {})
    expect(creationFailure({ code: 'gateway/arguments-invalid' })).toBe('arguments')
    expect(creationFailure({ code: 'gateway/service-unavailable' })).toBe('service')
    expect(creationFailure({ code: 'secret', message: 'private' })).toBe('creation')
  })
})
