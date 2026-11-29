import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ClientTerminals, TerminalView } from '@deepseek-ai/dsh-api-terminal-controller/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { ISidebarRight } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {
  TerminalCreateRequest,
  TerminalShell,
  WebTerminalId,
  WebTerminalInfo,
} from '@deepseek-ai/dsh-api-terminal-controller/types'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'

// The sidebar-terminal Client entry omits its face augmentation from the published index.
// Mirror that public parameter contract locally (rc.5 face.d.ts), without importing its renderer.
declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    terminal: { terminalId: WebTerminalId } | { shellPath: string }
  }
}
import type {} from '@deepseek-ai/dsh-api-terminal-controller/remote'

const DEADLINE = 15_000,
  MAX_OBSERVATION = 65_536,
  MAX_PENDING = 8
export function pathValid(path: unknown): path is string {
  return typeof path === 'string' && path.startsWith('/') && path.length <= 32768 && !/[\0\r\n]/.test(path)
}
export function quote(path: string): string {
  if (!pathValid(path)) throw new Error('invalid')
  return "'" + path.replaceAll("'", "'\\''") + "'"
}
export function supported(shell: TerminalShell | undefined): shell is TerminalShell {
  return (
    !!shell &&
    typeof shell.path === 'string' &&
    /\/(?:bash|zsh)$/.test(shell.path) &&
    Array.isArray(shell.args) &&
    shell.args.length === 1 &&
    shell.args[0] === '-i'
  )
}
export function command(path: string, nonce: string): string {
  if (!/^[a-f0-9]{32}$/.test(nonce)) throw new Error('invalid')
  return `if builtin cd -- ${quote(path)}; then builtin printf '\\033]777;dev-kit;%s;%s\\007' '${nonce}' ok; else builtin printf '\\033]777;dev-kit;%s;%s\\007' '${nonce}' error; fi\r`
}

export interface ObservedTerminalView {
  id: TerminalView['id']
  state: Pick<TerminalView['state'], 'getSnapshot' | 'subscribe'>
  write: TerminalView['write']
}

/** Passive observation only: never mount, consume, acknowledge or replay native frames. */
export function observe(
  view: ObservedTerminalView,
  expectedId: WebTerminalId,
  path: string,
  nonce: string,
  signal?: AbortSignal,
  timeoutMs = DEADLINE,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let revision = -1,
      tail = '',
      written = false,
      finished = false
    let unsubscribe = (): void => {}
    const ok = `\x1b]777;dev-kit;${nonce};ok\x07`,
      failure = `\x1b]777;dev-kit;${nonce};error\x07`
    const finish = (error?: string): void => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      unsubscribe()
      signal?.removeEventListener('abort', abort)
      if (error) reject(new Error(error))
      else resolve()
    }
    const abort = (): void => finish('cancelled'),
      timer = setTimeout(() => finish('timeout'), timeoutMs)
    const check = (): void => {
      if (finished) return
      if (signal?.aborted) {
        finish('cancelled')
        return
      }
      const state = view.state.getSnapshot()
      if (view.id !== expectedId || (state.info && state.info.id !== expectedId)) {
        finish('invalid')
        return
      }
      if (state.info && !supported(state.info.shell)) {
        finish('unsupported')
        return
      }
      if (
        ['failed', 'closed', 'closing', 'disconnected'].includes(state.phase) ||
        (state.info && state.info.state !== 'running')
      ) {
        finish('input')
        return
      }
      const render = state.render
      if (render && render.revision !== revision) {
        revision = render.revision
        const data = render.frame.type === 'snapshot' ? render.frame.screen : render.frame.data
        if (typeof data !== 'string' || data.length > MAX_OBSERVATION * 4) {
          finish('input')
          return
        }
        tail = (tail + data).slice(-MAX_OBSERVATION)
      }
      if (written) {
        if (tail.includes(failure)) finish('directory')
        else if (tail.includes(ok)) finish()
        return
      }
      if (state.phase !== 'connected' || !state.writable || !state.info || !supported(state.info.shell)) return
      // Narrow fresh-shell evidence only; startup files may emit or spoof this protocol.
      // eslint-disable-next-line no-control-regex -- OSC is a control-sequence protocol.
      const prompt = /\x1b\]133;B(?:;[^\x07\x1b]*)?(?:\x07|\x1b\\)/.test(tail)
      const enabled = tail.lastIndexOf('\x1b[?2004h') > tail.lastIndexOf('\x1b[?2004l')
      if (!prompt && !enabled) return
      written = true
      tail = ''
      try {
        view.write(command(path, nonce))
      } catch {
        finish('input')
      }
    }
    unsubscribe = view.state.subscribe(check)
    signal?.addEventListener('abort', abort, { once: true })
    check()
    if (finished) unsubscribe()
  })
}

export function creationFailure(error: unknown): string {
  const allowed = new Set([
    'gateway/arguments-invalid',
    'gateway/input-invalid',
    'gateway/signature-invalid',
    'gateway/binding-invalid',
    'gateway/context-failed',
    'gateway/context-not-found',
    'gateway/context-unavailable',
    'gateway/definition-unavailable',
    'gateway/interactions-forbidden',
    'gateway/invocation-unavailable',
    'gateway/lookup-failed',
    'gateway/lookup-not-found',
    'gateway/lookup-unavailable',
    'gateway/method-unavailable',
    'gateway/peer-disposed',
    'gateway/protocol',
    'gateway/provider-mismatch',
    'gateway/result-invalid',
    'gateway/service-unavailable',
    'gateway/internal',
    'gateway/cancelled',
    'terminal/limit-reached',
    'terminal/unavailable',
    'session/not-found',
  ])
  const value = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
  const code = typeof value === 'string' && allowed.has(value) ? value : 'unclassified'
  window.console?.warn('Dev Kit native terminal creation rejected', code)
  if (code === 'terminal/limit-reached') return 'limit'
  if (
    [
      'gateway/arguments-invalid',
      'gateway/input-invalid',
      'gateway/signature-invalid',
      'gateway/binding-invalid',
    ].includes(code)
  )
    return 'arguments'
  if (
    [
      'gateway/service-unavailable',
      'gateway/definition-unavailable',
      'gateway/method-unavailable',
      'gateway/invocation-unavailable',
    ].includes(code)
  )
    return 'service'
  return 'creation'
}
export function freshIdentity(): { id: WebTerminalId; nonce: string } {
  if (!window.crypto?.getRandomValues) throw new Error('invalid')
  const hex = (bytes: Uint8Array): string => Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
  let id: string
  if (window.crypto.randomUUID) id = window.crypto.randomUUID()
  else {
    const uuid = new Uint8Array(16)
    window.crypto.getRandomValues(uuid)
    uuid[6] = (uuid[6]! & 15) | 64
    uuid[8] = (uuid[8]! & 63) | 128
    const value = hex(uuid)
    id = `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`
  }
  const bytes = new Uint8Array(16)
  window.crypto.getRandomValues(bytes)
  // UUID minted locally at the public terminal-creation boundary, not a recovered arbitrary ID.
  return { id: id as WebTerminalId, nonce: hex(bytes) }
}

type SidebarFace = Context['sidebarRight'] & ISidebarRight
export interface LauncherContext {
  sidebarRight: Pick<
    SidebarFace,
    'tabsIn' | 'tabDomain' | 'openTabs' | 'mounted' | 'openTab' | 'focusedTarget' | 'isTargetCurrent'
  >
  webTerminals: Pick<ClientTerminals, 'view' | 'recover' | 'launchShells'>
  remote: {
    terminal: {
      create(
        sessionId: SessionId,
        request: TerminalCreateRequest,
        signal?: AbortSignal,
      ): Promise<RemoteResult<WebTerminalInfo>>
    }
  }
}
type Sidebar = LauncherContext['sidebarRight']
type Tab = ReturnType<Sidebar['tabsIn']>[number]
type Occurrence = ReturnType<Sidebar['tabDomain']['occurrence']>
type Navigation = ReturnType<Occurrence['navigation']['getSnapshot']>
interface Bound {
  tab: Tab
  occurrence: Occurrence
  navigation: Navigation
}
export interface LaunchRecord {
  id: WebTerminalId
  nonce: string
  root: string
  sessionId: SessionId
  abort: AbortController
  opened: boolean
  finished: boolean
  report: (error: string) => void
  cleanups: Array<() => void>
  previousTabs: Set<string>
  previousAddresses: Set<string>
  timer?: ReturnType<typeof setTimeout>
  bound?: Bound
  error?: string | undefined
}
export function available(ctx: Partial<LauncherContext>): ctx is LauncherContext {
  const sidebar = ctx.sidebarRight,
    native = ctx.webTerminals
  return [
    sidebar?.tabsIn,
    sidebar?.tabDomain?.occurrence,
    sidebar?.openTabs?.subscribe,
    sidebar?.mounted?.subscribe,
    sidebar?.openTab,
    sidebar?.focusedTarget,
    sidebar?.isTargetCurrent,
    native?.view,
    native?.recover,
    native?.launchShells,
    ctx.remote?.terminal?.create,
  ].every((value) => typeof value === 'function')
}

/** Own only pending initialization; existing PTYs/renderers and their close policy remain Host-owned. */
export function createLauncher(ctx: LauncherContext) {
  if (!available(ctx)) throw new Error('service')
  const pending = new Map<WebTerminalId, LaunchRecord>(),
    records = new Map<WebTerminalId, LaunchRecord>()
  let disposed = false
  function finish(record: LaunchRecord, error?: string): void {
    if (record.finished) return
    record.finished = true
    record.error = error
    clearTimeout(record.timer)
    for (const cleanup of record.cleanups.splice(0)) cleanup()
    pending.delete(record.id)
    record.abort.abort()
    if (error && error !== 'cancelled') record.report(error)
  }
  function current(record: LaunchRecord): boolean {
    return !disposed && !record.abort.signal.aborted && ctx.sidebarRight.mounted.getSnapshot() === record.sessionId
  }
  function bind(record: LaunchRecord): void {
    try {
      bindOccurrence(record)
    } catch {
      finish(record, 'service')
    }
  }
  function bindOccurrence(record: LaunchRecord): void {
    if (!record.opened || record.finished) return
    if (!current(record)) {
      finish(record, 'cancelled')
      return
    }
    const matches: Bound[] = []
    for (const tab of ctx.sidebarRight.tabsIn(record.sessionId)) {
      if (tab.kind !== 'terminal') continue
      let occurrence: Occurrence
      try {
        occurrence = ctx.sidebarRight.tabDomain.occurrence(record.sessionId, tab)
      } catch {
        continue
      }
      const navigation = occurrence.navigation.getSnapshot()
      if (
        navigation.params !== undefined &&
        'terminalId' in navigation.params &&
        navigation.params.terminalId === record.id
      )
        matches.push({ tab, occurrence, navigation })
    }
    const bound = matches[0]
    if (record.bound) {
      if (
        matches.length !== 1 ||
        bound?.occurrence !== record.bound.occurrence ||
        bound.navigation.address !== record.bound.navigation.address ||
        bound.navigation.revision !== record.bound.navigation.revision
      )
        finish(record, 'cancelled')
      return
    }
    if (!bound) return
    if (
      matches.length !== 1 ||
      record.previousTabs.has(bound.tab.id) ||
      record.previousAddresses.has(bound.navigation.address)
    ) {
      finish(record, 'invalid')
      return
    }
    if (bound.occurrence.signal.aborted || bound.tab.contentId !== bound.navigation.address) {
      finish(record, 'invalid')
      return
    }
    record.bound = bound
    const cancel = (): void => finish(record, 'cancelled')
    bound.occurrence.signal.addEventListener('abort', cancel, { once: true })
    record.cleanups.push(
      () => bound.occurrence.signal.removeEventListener('abort', cancel),
      bound.occurrence.navigation.subscribe(() => bind(record)),
    )
    const view = ctx.webTerminals.view(record.sessionId, bound.tab.id, bound.navigation.address, record.id)
    if (view.id !== record.id) {
      finish(record, 'invalid')
      return
    }
    void observe(view, record.id, record.root, record.nonce, record.abort.signal).then(
      () => finish(record),
      (error) => finish(record, error instanceof Error ? error.message : 'input'),
    )
  }
  async function open(
    sessionId: SessionId,
    root: string,
    report: (error: string) => void = () => {},
    signal?: AbortSignal,
  ): Promise<WebTerminalId> {
    if (!pathValid(root)) throw new Error('invalid')
    if (disposed || pending.size >= MAX_PENDING) throw new Error('capacity')
    if (ctx.sidebarRight.mounted.getSnapshot() !== sessionId || signal?.aborted) throw new Error('cancelled')
    const { id, nonce } = freshIdentity(),
      tabs = ctx.sidebarRight.tabsIn(sessionId)
    const record: LaunchRecord = {
      id,
      nonce,
      root,
      sessionId,
      abort: new AbortController(),
      opened: false,
      finished: false,
      report,
      cleanups: [],
      previousTabs: new Set(tabs.map((tab) => tab.id)),
      previousAddresses: new Set(tabs.map((tab) => tab.contentId)),
    }
    pending.set(id, record)
    records.set(id, record)
    if (records.size > 64)
      for (const [key, value] of records)
        if (value.finished) {
          records.delete(key)
          break
        }
    const cancel = (): void => finish(record, 'cancelled')
    signal?.addEventListener('abort', cancel, { once: true })
    record.cleanups.push(() => signal?.removeEventListener('abort', cancel))
    record.timer = setTimeout(() => finish(record, 'timeout'), DEADLINE)
    try {
      const choices = await ctx.webTerminals.launchShells(sessionId, record.abort.signal)
      if (!current(record)) throw new Error('cancelled')
      const shell = choices.shells.find((value) => value.path === choices.selectedShell) ?? choices.shells[0]
      if (!supported(shell)) throw new Error('unsupported')
      const result = await ctx.remote.terminal.create(
        sessionId,
        { id, shellPath: shell.path, cols: 80, rows: 24 },
        record.abort.signal,
      )
      if (!current(record)) throw new Error('cancelled')
      if (!result.ok) throw new Error(creationFailure(result.error))
      if (
        result.value.id !== id ||
        result.value.state !== 'running' ||
        !supported(result.value.shell) ||
        result.value.shell.path !== shell.path
      )
        throw new Error('invalid')
      const inventory = await ctx.webTerminals.recover(sessionId, true)
      if (!current(record)) throw new Error('cancelled')
      const created = inventory.find((value) => value.id === id)
      if (!created || created.state !== 'running' || !supported(created.shell) || created.shell.path !== shell.path)
        throw new Error('creation')
      record.cleanups.push(ctx.sidebarRight.openTabs.subscribe(() => bind(record)))
      record.opened = true
      ctx.sidebarRight.openTab('terminal', { params: { terminalId: id } })
      // Acceptance transfers initialization to the launcher record. Closing the
      // originating Modal must not cancel the owned bind/CD work below.
      signal?.removeEventListener('abort', cancel)
      bind(record)
      if (record.error && record.error !== 'cancelled') throw new Error(record.error)
      return id
    } catch (error) {
      const safe =
        typeof error === 'object' && error !== null && 'code' in error
          ? new Error(creationFailure(error))
          : error instanceof Error
            ? error
            : new Error('creation')
      finish(record, safe.message)
      throw safe
    }
  }
  const mounted = ctx.sidebarRight.mounted.subscribe(() => {
    for (const record of pending.values()) if (!current(record)) finish(record, 'cancelled')
  })
  const document = window.document
  const input = (event: Event): void => {
    if (!pending.size) return
    let target: ReturnType<Sidebar['focusedTarget']>
    if (!(event.target instanceof Element)) return
    try {
      target = ctx.sidebarRight.focusedTarget(event.target)
    } catch {
      return
    }
    if (!target || !ctx.sidebarRight.isTargetCurrent(target)) return
    for (const record of pending.values()) {
      if (
        record.bound &&
        target.sessionId === record.sessionId &&
        target.tabId === record.bound.tab.id &&
        target.occurrence === record.bound.occurrence
      )
        finish(record, 'cancelled')
    }
  }
  for (const event of ['keydown', 'paste', 'beforeinput']) document.addEventListener(event, input, true)
  return {
    open,
    dispose(): void {
      if (disposed) return
      disposed = true
      mounted()
      for (const event of ['keydown', 'paste', 'beforeinput']) document.removeEventListener(event, input, true)
      for (const record of pending.values()) finish(record, 'cancelled')
      records.clear()
    },
    record: (id: WebTerminalId) => records.get(id),
  }
}
export const requiredServices = ['sidebarRight', 'webTerminals', 'remote.terminal']
export const __pure = { pathValid, quote, supported, command, observe, freshIdentity, creationFailure }
