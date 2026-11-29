import { afterEach, describe, expect, it, vi } from 'vitest'
import { nativeModule, view, frame, controller, shell } from './harness.js'

const nonce = '1'.repeat(32),
  marker = `\x1b]777;dev-kit;${nonce};ok\x07`
afterEach(() => vi.useRealTimers())
describe('native fresh-terminal initializer', () => {
  it('mints independent cryptographic UUID v4 and nonce on HTTP origins without randomUUID', async () => {
    const { module, window } = await nativeModule()
    let request = 0
    Object.assign(window, {
      crypto: {
        getRandomValues(bytes: Uint8Array) {
          bytes.fill(++request)
          return bytes
        },
      },
    })
    const first = module.__pure.freshIdentity(),
      second = module.__pure.freshIdentity()
    expect(first.id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
    expect(first.id).not.toBe(second.id)
    expect(first.nonce).toBe('02'.repeat(16))
    expect(second.nonce).toBe('04'.repeat(16))
    expect(request).toBe(4)
    Object.assign(window, { crypto: {} })
    expect(() => module.__pure.freshIdentity()).toThrow('invalid')
  })
  it('quotes POSIX paths without evaluating shell metacharacters and refuses NUL/CR/LF', async () => {
    const { module } = await nativeModule(),
      { quote, command } = module.__pure
    expect(quote("/w/a'b $(touch /tmp/no) `cmd`; end")).toBe("'/w/a'\\''b $(touch /tmp/no) `cmd`; end'")
    expect(command('/w/-leading', nonce)).toContain("builtin cd -- '/w/-leading'")
    for (const path of ['/a\0b', '/a\nb', '/a\rb', '-relative', undefined]) expect(() => quote(path)).toThrow('invalid')
    expect(command('/w', nonce)).not.toContain(marker)
  })
  it('waits for connected running writable plus fresh interactive-editor marker, never treats running alone as ready', async () => {
    const { module } = await nativeModule(),
      target = view(),
      abort = new AbortController()
    const result = module.__pure.observe(target, target.id, '/w/a', nonce, abort.signal)
    expect(target.write).not.toHaveBeenCalled()
    frame(target, 'Welcome\r\n$ ', 1)
    expect(target.write).not.toHaveBeenCalled()
    frame(target, '\x1b[?200', 2)
    expect(target.write).not.toHaveBeenCalled()
    frame(target, '4h', 3)
    expect(target.write).toHaveBeenCalledTimes(1)
    expect(target.write).toHaveBeenCalledWith(module.__pure.command('/w/a', nonce))
    frame(target, '\x1b]777;dev-kit;' + nonce + ';', 4)
    frame(target, 'ok\x07', 5)
    await result
    expect(target.acknowledge).not.toHaveBeenCalled()
    expect(target.mount).not.toHaveBeenCalled()
    expect(target.close).not.toHaveBeenCalled()
    expect(target.state.listeners.size).toBe(0)
  })
  it('accepts OSC133 prompt end while rejecting stale disabled editor state and never relies on silence', async () => {
    const { module } = await nativeModule(),
      target = view(),
      abort = new AbortController()
    const result = module.__pure.observe(target, target.id, '/w', nonce, abort.signal)
    frame(target, '\x1b[?2004h\x1b[?2004l', 1)
    expect(target.write).not.toHaveBeenCalled()
    frame(target, '\x1b]133;B\x1b\\', 2)
    expect(target.write).toHaveBeenCalledTimes(1)
    frame(target, marker, 3)
    await result
  })
  it.each(['/bin/fish', '/bin/python', '/usr/bin/sh'])(
    'rejects unsupported %s even when it emits the marker',
    async (path) => {
      const { module } = await nativeModule(),
        target = view('new-1', { info: { id: 'new-1', state: 'running', shell: { ...shell, path } } })
      const result = module.__pure.observe(target, target.id, '/w', nonce, new AbortController().signal)
      await expect(result).rejects.toThrow('unsupported')
      expect(target.write).not.toHaveBeenCalled()
      expect(target.close).not.toHaveBeenCalled()
    },
  )
  it('rejects custom non-interactive shell args and mismatched old identity before any write', async () => {
    const { module } = await nativeModule(),
      old = view('old-pty'),
      args = view('new', { info: { id: 'new', state: 'running', shell: { ...shell, args: ['-l'] } } })
    await expect(module.__pure.observe(old, 'new-pty', '/w', nonce, new AbortController().signal)).rejects.toThrow(
      'invalid',
    )
    await expect(module.__pure.observe(args, args.id, '/w', nonce, new AbortController().signal)).rejects.toThrow(
      'unsupported',
    )
    expect(old.write).not.toHaveBeenCalled()
    expect(args.write).not.toHaveBeenCalled()
  })
  it('echo cannot confirm command success; exact unique OSC output marker can, with no frame acknowledgements', async () => {
    const { module } = await nativeModule(),
      target = view(),
      abort = new AbortController()
    let resolved = false
    const result = module.__pure.observe(target, target.id, '/w', nonce, abort.signal).then(() => {
      resolved = true
    })
    frame(target, '\x1b[?2004h', 1)
    frame(target, module.__pure.command('/w', nonce), 2)
    await Promise.resolve()
    expect(resolved).toBe(false)
    frame(target, `\x1b]777;dev-kit;${'2'.repeat(32)};ok\x07`, 3)
    await Promise.resolve()
    expect(resolved).toBe(false)
    frame(target, marker, 4)
    await result
    expect(target.acknowledge).not.toHaveBeenCalled()
    expect(target.write).toHaveBeenCalledTimes(1)
  })
  it('directory failure and timeout never retry input or close any terminal', async () => {
    vi.useFakeTimers()
    const { module } = await nativeModule(),
      target = view()
    const result = module.__pure.observe(target, target.id, '/gone', nonce, new AbortController().signal)
    frame(target, '\x1b[?2004h', 1)
    frame(target, `\x1b]777;dev-kit;${nonce};error\x07`, 2)
    await expect(result).rejects.toThrow('directory')
    expect(target.write).toHaveBeenCalledTimes(1)
    const next = view(),
      timed = module.__pure.observe(next, next.id, '/w', nonce, new AbortController().signal, 100)
    const assertion = expect(timed).rejects.toThrow('timeout')
    await vi.advanceTimersByTimeAsync(101)
    await assertion
    expect(next.write).not.toHaveBeenCalled()
    expect(target.close).not.toHaveBeenCalled()
    expect(next.close).not.toHaveBeenCalled()
  })
  it('cancel before readiness or disconnect after send clears subscriptions and never replays', async () => {
    const { module } = await nativeModule(),
      target = view(),
      abort = new AbortController()
    const result = module.__pure.observe(target, target.id, '/w', nonce, abort.signal)
    abort.abort()
    await expect(result).rejects.toThrow('cancelled')
    frame(target, '\x1b[?2004h', 1)
    expect(target.write).not.toHaveBeenCalled()
    const next = view(),
      pending = module.__pure.observe(next, next.id, '/w', nonce, new AbortController().signal)
    frame(next, '\x1b[?2004h', 1)
    frame(next, '', 2, { phase: 'disconnected', writable: false })
    await expect(pending).rejects.toThrow('input')
    frame(next, '\x1b[?2004h', 3, { phase: 'connected', writable: true })
    expect(next.write).toHaveBeenCalledTimes(1)
    expect(next.close).not.toHaveBeenCalled()
  })
  it('each same-path selection explicitly creates and opens a different native id without touching old views', async () => {
    const { module } = await nativeModule(),
      f = controller(),
      report = vi.fn(),
      initializer = module.createLauncher(f.ctx)
    const a = await initializer.open('seat', '/w/a', report),
      b = await initializer.open('seat', '/w/a', report)
    expect(a).not.toBe(b)
    expect(f.ctx.remote.terminal.create).toHaveBeenCalledTimes(2)
    expect(f.ctx.sidebarRight.openTab.mock.calls.map((call) => call[0])).toEqual(['terminal', 'terminal'])
    expect(f.ctx.sidebarRight.openTab.mock.calls.map((call) => call[1])).toEqual([
      { params: { terminalId: a } },
      { params: { terminalId: b } },
    ])
    expect(f.ctx.remote.terminal.create.mock.calls.map((call) => call[1].id)).toEqual([a, b])
    initializer.dispose()
    expect(report).not.toHaveBeenCalled()
  })
  it('forces public shared inventory recovery after creation and before opening the recovery-only native view', async () => {
    const { module } = await nativeModule(),
      f = controller(),
      initializer = module.createLauncher(f.ctx)
    await initializer.open('seat', '/w', vi.fn())
    expect(f.ctx.webTerminals.recover).toHaveBeenCalledWith('seat', true)
    expect(f.ctx.remote.terminal.create.mock.invocationCallOrder[0]).toBeLessThan(
      f.ctx.webTerminals.recover.mock.invocationCallOrder[0]!,
    )
    expect(f.ctx.webTerminals.recover.mock.invocationCallOrder[0]).toBeLessThan(
      f.ctx.sidebarRight.openTab.mock.invocationCallOrder[0]!,
    )
    initializer.dispose()
  })
  it('does not open or send when forced inventory recovery still omits the new identity', async () => {
    const { module } = await nativeModule(),
      f = controller(),
      initializer = module.createLauncher(f.ctx)
    f.ctx.webTerminals.recover.mockResolvedValueOnce([])
    await expect(initializer.open('seat', '/w', vi.fn())).rejects.toThrow('creation')
    expect(f.ctx.remote.terminal.create).toHaveBeenCalledTimes(1)
    expect(f.ctx.sidebarRight.openTab).not.toHaveBeenCalled()
    initializer.dispose()
  })
  it('binds only the exact newly opened native occurrence and observes its original view once', async () => {
    const { module } = await nativeModule(),
      f = controller(),
      initializer = module.createLauncher(f.ctx),
      id = await initializer.open('seat', '/w', vi.fn())
    const target = f.views.get(id)!
    f.membership.set([...f.membership.getSnapshot()])
    f.membership.set([...f.membership.getSnapshot()])
    expect(f.ctx.webTerminals.view).toHaveBeenCalledTimes(1)
    expect(f.ctx.webTerminals.view).toHaveBeenCalledWith('seat', `tab-${id}`, `sidebar://terminal/content-${id}`, id)
    frame(target, '\x1b[?2004h', 1)
    expect(target.write).toHaveBeenCalledTimes(1)
    const record = initializer.record(id)
    frame(target, `\x1b]777;dev-kit;${record.nonce};ok\x07`, 2)
    await Promise.resolve()
    expect(record.finished).toBe(true)
    initializer.dispose()
    expect(target.close).not.toHaveBeenCalled()
    expect(target.mount).not.toHaveBeenCalled()
    expect(target.acknowledge).not.toHaveBeenCalled()
  })
  it('switching Session or native occurrence closure cancels unsent initialization without closing processes', async () => {
    const { module } = await nativeModule(),
      f = controller(),
      initializer = module.createLauncher(f.ctx),
      report = vi.fn()
    const id = await initializer.open('seat', '/w', report),
      target = f.views.get(id)!
    f.aborts.get(`tab-${id}`)!.abort()
    frame(target, '\x1b[?2004h', 1)
    expect(target.write).not.toHaveBeenCalled()
    expect(target.close).not.toHaveBeenCalled()
    await initializer.open('seat', '/w', report)
    f.mounted.set('other')
    expect(report).not.toHaveBeenCalled()
    initializer.dispose()
  })
  it('cancels an asynchronous allocation when its source tab closes and ignores a late create response', async () => {
    const { module } = await nativeModule(),
      f = controller(),
      initializer = module.createLauncher(f.ctx),
      report = vi.fn(),
      source = new AbortController()
    let release!: (value: any) => void
    f.ctx.remote.terminal.create.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          release = resolve
        }),
    )
    const pending = initializer.open('seat', '/w', report, source.signal)
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    source.abort()
    release({ ok: true, value: { id: 'new-1', state: 'running', shell } })
    await expect(pending).rejects.toThrow('cancelled')
    expect(f.ctx.sidebarRight.openTab).not.toHaveBeenCalled()
    initializer.dispose()
  })
  it('focused new-tab input cancels cd without blocking the event; old-pane/header input does not cancel', async () => {
    const { module, window } = await nativeModule(),
      f = controller(),
      initializer = module.createLauncher(f.ctx),
      id = await initializer.open('seat', '/w', vi.fn())
    const target = f.views.get(id)!,
      record = initializer.record(id),
      event = {
        target: {
          capturedTarget: { sessionId: 'seat', tabId: `tab-${id}`, occurrence: f.occurrences.get(`tab-${id}`) },
        },
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      }
    window.document.dispatch('keydown', {
      target: { capturedTarget: { sessionId: 'seat', tabId: 'old-tab', occurrence: {} } },
    })
    expect(record.finished).toBe(false)
    window.document.dispatch('keydown', { target: {} })
    expect(record.finished).toBe(false)
    window.document.dispatch('paste', event)
    frame(target, '\u001b[?2004h', 1)
    expect(target.write).not.toHaveBeenCalled()
    expect(target.close).not.toHaveBeenCalled()
    expect(target.state.listeners.size).toBe(0)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(event.stopPropagation).not.toHaveBeenCalled()
    initializer.dispose()
  })
  it('bounded pending quota rejects rather than closing running tasks', async () => {
    const { module } = await nativeModule(),
      f = controller(),
      initializer = module.createLauncher(f.ctx)
    for (let index = 0; index < 8; index++) await initializer.open('seat', '/w', vi.fn())
    await expect(initializer.open('seat', '/w', vi.fn())).rejects.toThrow('capacity')
    expect(f.ctx.remote.terminal.create).toHaveBeenCalledTimes(8)
    initializer.dispose()
  })
  it('reports only an allowlisted public creation error code, never raw messages or arbitrary code strings', async () => {
    const { module, window } = await nativeModule(),
      f = controller(),
      initializer = module.createLauncher(f.ctx),
      warn = vi.fn()
    Object.assign(window, { console: { warn } })
    f.ctx.remote.terminal.create.mockResolvedValueOnce({
      ok: false,
      error: { code: 'gateway/result-invalid', message: 'SECRET', details: { token: 'SECRET' } },
    } as never)
    await expect(initializer.open('seat', '/w', vi.fn())).rejects.toThrow('creation')
    expect(warn).toHaveBeenCalledWith('Dev Kit native terminal creation rejected', 'gateway/result-invalid')
    f.ctx.remote.terminal.create.mockResolvedValueOnce({ ok: false, error: { code: 'SECRET' } } as never)
    await expect(initializer.open('seat', '/w', vi.fn())).rejects.toThrow('creation')
    expect(warn).toHaveBeenLastCalledWith('Dev Kit native terminal creation rejected', 'unclassified')
    initializer.dispose()
  })
  it('create rejection, unsupported launch and invalid paths fail without opening or sending', async () => {
    const { module } = await nativeModule(),
      f = controller(),
      initializer = module.createLauncher(f.ctx)
    f.ctx.remote.terminal.create.mockResolvedValueOnce({ ok: false } as never)
    await expect(initializer.open('seat', '/w', vi.fn())).rejects.toThrow('creation')
    expect(f.ctx.sidebarRight.openTab).not.toHaveBeenCalled()
    f.ctx.webTerminals.launchShells.mockResolvedValueOnce({
      shells: [{ ...shell, path: '/bin/fish' }],
      selectedShell: '/bin/fish',
    })
    await expect(initializer.open('seat', '/w', vi.fn())).rejects.toThrow('unsupported')
    expect(f.ctx.remote.terminal.create).toHaveBeenCalledTimes(1)
    await expect(initializer.open('seat', '/bad\nroot', vi.fn())).rejects.toThrow('invalid')
    initializer.dispose()
  })
})
