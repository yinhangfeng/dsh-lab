import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { timingSafeEqual } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { request as httpRequest, type ClientRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createRequire } from 'node:module'
import { join, resolve as resolvePath } from 'node:path'
import { PassThrough, type Duplex } from 'node:stream'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { ExecHostChannel, ExecHostInfo, ExecHostRegistry, ExecHostTransport } from '@deepseek-ai/dsh-exec-host'
import type { ToolDefinition, ToolRegistry, ToolExecutionInput, ToolHostTarget } from '@deepseek-ai/dsh-tools'
import { NETWORK_EXEC_ROUTE, type NetworkExecHostDiagnostics } from './types.js'
import type { NetworkService } from './service.js'
import { writeHttpError } from './ws.js'

const EXEC_UPGRADE = 'dev-kit-exec/1'
const EXEC_HANDSHAKE_TIMEOUT_MS = 10_000
const DEFAULT_MAX_EXEC_CONNECTIONS = 16
const EXEC_KILL_GRACE_MS = 5_000

/** Channel opened to a remote execution host; matches `@deepseek-ai/dsh-exec-host`. */
export type NativeExecChannel = ExecHostChannel
/** Transport registered with the Host's `execHosts` registry. */
export type NativeExecTransport = ExecHostTransport
export type NativeExecHostInfo = ExecHostInfo
/** Subset of the real `ExecHostRegistry` the bridge consumes. */
export type NativeExecHostRegistry = Pick<ExecHostRegistry, 'handle' | 'register' | 'list'>

export interface DaemonLaunch {
  readonly command: string
  readonly args: readonly string[]
  readonly env?: NodeJS.ProcessEnv
}

export const NATIVE_EXEC_RETRY_MS = 5_000

export interface NativeExecBridgeDeps {
  loadRegistry?: (ctx: Context) => Promise<NativeExecHostRegistry | undefined>
  resolveDaemon?: () => DaemonLaunch | undefined
  log?: (message: string) => void
  setHosts?: (registry: ToolRegistry) => () => void
  /** Delay before retrying a registry/daemon/registration failure that may resolve later. */
  retryMs?: number
  /** Maximum concurrent authenticated `/exec` upgrade connections. */
  maxExecConnections?: number
}

function logDefault(ctx: Context, message: string): void {
  const logger = (ctx as unknown as { logger?: { warn?: (...args: unknown[]) => void } }).logger
  if (typeof logger?.warn === 'function') logger.warn(message)
}

function tokenMatches(header: string | string[] | undefined, expected: string): boolean {
  if (expected === '') return false
  const value = Array.isArray(header) ? header[0] : header
  if (typeof value !== 'string' || !value.startsWith('Bearer ')) return false
  const a = Buffer.from(value.slice('Bearer '.length))
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

function headerString(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value.join(', ') : (value ?? '')
}

function describeSocketEnd(socket: Duplex): Promise<Error> {
  return new Promise((resolve) => {
    const done = (error?: Error): void => resolve(error ?? new Error('execution host connection closed'))
    socket.once('error', (error) => done(error instanceof Error ? error : new Error(String(error))))
    socket.once('close', () => done(new Error('execution host connection closed')))
  })
}

/**
 * Open an authenticated exec-host channel through any origin (direct peer or Hub relay loopback)
 * using an HTTP Upgrade on `/exec`. The first `head` bytes after 101 belong to the daemon's
 * output stream; request payload flows through `input` into the upgraded socket.
 */
export function openExecChannel(origin: string, token: string, signal: AbortSignal): Promise<NativeExecChannel> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
      return
    }
    let parsed: URL
    try {
      parsed = new URL(origin)
    } catch {
      reject(new Error('invalid execution host origin'))
      return
    }
    const secure = parsed.protocol === 'https:'
    let settled = false
    let request: ClientRequest | undefined
    let timer: NodeJS.Timeout | undefined
    let upgradedSocket: Duplex | undefined
    const cleanupHandshake = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      signal.removeEventListener('abort', onAbortHandshake)
    }
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanupHandshake()
      if (request !== undefined && !request.destroyed) request.destroy()
      if (upgradedSocket !== undefined && !upgradedSocket.destroyed) upgradedSocket.destroy()
      reject(error)
    }
    const onAbortHandshake = (): void => {
      fail(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    }
    signal.addEventListener('abort', onAbortHandshake, { once: true })
    timer = setTimeout(() => {
      fail(new Error('timed out opening execution host channel'))
    }, EXEC_HANDSHAKE_TIMEOUT_MS)
    timer.unref?.()
    const req = (secure ? httpsRequest : httpRequest)({
      hostname: parsed.hostname,
      port: parsed.port !== '' ? Number(parsed.port) : secure ? 443 : 80,
      path: NETWORK_EXEC_ROUTE,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: EXEC_UPGRADE,
        Authorization: `Bearer ${token}`,
      },
    })
    request = req
    req.once('upgrade', (response, socket, head) => {
      upgradedSocket = socket
      const upgrade = headerString(response.headers.upgrade).trim().toLowerCase()
      if (settled) {
        socket.destroy()
        return
      }
      if (response.statusCode !== 101 || upgrade !== EXEC_UPGRADE) {
        socket.destroy()
        fail(new Error(`execution host upgrade rejected: HTTP ${response.statusCode ?? 0}`))
        return
      }
      settled = true
      cleanupHandshake()
      const input = new PassThrough()
      const output = new PassThrough()
      const ended = describeSocketEnd(socket)
      void ended.catch(() => undefined)
      socket.on('error', () => {
        // Consumers observe errors through `ended` and the protocol streams.
      })
      if (head.length > 0) output.write(head)
      socket.pipe(output)
      input.pipe(socket)
      let closed = false
      const close = (): void => {
        if (closed) return
        closed = true
        signal.removeEventListener('abort', onAbortAfterUpgrade)
        input.destroy()
        output.destroy()
        socket.destroy()
      }
      const onAbortAfterUpgrade = (): void => close()
      if (signal.aborted) {
        close()
        reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
        return
      }
      signal.addEventListener('abort', onAbortAfterUpgrade, { once: true })
      socket.once('close', () => {
        signal.removeEventListener('abort', onAbortAfterUpgrade)
      })
      resolve({
        input,
        output,
        security: { kind: 'authenticated-transport' },
        ended,
        close,
      })
    })
    req.once('response', (response) => {
      response.resume()
      fail(new Error(`execution host upgrade rejected: HTTP ${response.statusCode ?? 0}`))
    })
    req.once('error', (error) => fail(error instanceof Error ? error : new Error(String(error))))
    req.end()
  })
}

/** Register each reachable peer as a native DSH execution host over direct or relayed `/exec`. */
export class NetworkExecBridge {
  private daemon: DaemonLaunch | undefined
  private registry: NativeExecHostRegistry | undefined
  private readonly registrations = new Map<string, { displayName: string; origin: string; dispose: () => void }>()
  private hostRegistryDispose: (() => void) | undefined
  private chain: Promise<void> = Promise.resolve()
  private disposed = false
  private warnedUnavailable = false
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private lastError: string | null = null
  private readonly offPeersChanged: (() => void) | undefined
  private readonly retryMs: number
  private readonly sockets = new Set<Duplex>()
  private readonly children = new Set<ChildProcessWithoutNullStreams>()
  private readonly killTimers = new Map<ChildProcessWithoutNullStreams, NodeJS.Timeout>()
  private readonly maxExecConnections: number

  constructor(
    private readonly ctx: Context,
    private readonly service: NetworkService,
    private readonly deps: NativeExecBridgeDeps = {},
  ) {
    this.retryMs = deps.retryMs ?? NATIVE_EXEC_RETRY_MS
    this.maxExecConnections = deps.maxExecConnections ?? DEFAULT_MAX_EXEC_CONNECTIONS
    const observable = service as unknown as { onPeersChanged?: (listener: () => void) => () => void }
    this.offPeersChanged = observable.onPeersChanged?.(() => {
      void this.sync()
    })
  }

  private log(message: string): void {
    if (this.deps.log) this.deps.log(message)
    else logDefault(this.ctx, message)
  }

  sync(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    this.chain = this.chain
      .then(() => this.reconcile())
      .catch((error) => {
        this.log(`network native execution sync failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    return this.chain
  }

  private async registryOrLoad(): Promise<NativeExecHostRegistry | undefined> {
    if (this.registry) return this.registry
    const load =
      this.deps.loadRegistry ??
      (async (ctx: Context) => {
        const existing = (ctx as unknown as { get(name: string): unknown }).get('execHosts')
        if (existing) return existing as NativeExecHostRegistry
        const entry = resolveDshPackage('@deepseek-ai/dsh-exec-host')
        if (!entry) return undefined
        const module = (await import(pathToFileURL(entry).href)) as { default?: unknown }
        const plugin = module.default ?? module
        try {
          const register = ctx.plugin.bind(ctx) as unknown as (value: unknown, config?: unknown) => PromiseLike<unknown>
          await register(plugin, {})
        } catch (error) {
          this.log(
            `network could not mount @deepseek-ai/dsh-exec-host: ${error instanceof Error ? error.message : String(error)}`,
          )
          return undefined
        }
        return (ctx as unknown as { get(name: string): unknown }).get('execHosts') as NativeExecHostRegistry | undefined
      })
    this.registry = await load(this.ctx)
    return this.registry
  }

  private ensureHostRegistry(): boolean {
    if (this.hostRegistryDispose) return true
    const setHosts =
      this.deps.setHosts ??
      (this.ctx.tools as unknown as { setHosts?: (registry: ToolRegistry) => () => void }).setHosts?.bind(
        this.ctx.tools,
      )
    if (typeof setHosts !== 'function') {
      this.lastError = 'tool-registry-unavailable'
      return false
    }
    try {
      this.hostRegistryDispose = setHosts(createNetworkHostRegistry(this.service))
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.lastError = `tool-registry: ${message}`
      this.log(`network could not install the execution-host tool registry: ${message}`)
      return false
    }
  }

  private clearRetry(): void {
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer)
    this.retryTimer = undefined
  }

  /** Retry late-mounted host services (exec-host registry, tool.setHosts, daemon) with bounded backoff. */
  private scheduleRetry(): void {
    if (this.disposed || this.retryTimer !== undefined) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      void this.sync()
    }, this.retryMs)
    this.retryTimer.unref?.()
  }

  private async reconcile(): Promise<void> {
    if (this.disposed) return
    const config = this.service.config
    if (!config.enabled || config.token === '') {
      await this.tearDown()
      return
    }
    const registry = await this.registryOrLoad()
    if (!registry) {
      this.lastError = 'registry-unavailable'
      if (!this.warnedUnavailable) {
        this.warnedUnavailable = true
        this.log('network remote tool execution is unavailable: @deepseek-ai/dsh-exec-host is not installed')
      }
      // A composition may mount @deepseek-ai/dsh-exec-host after this plugin; re-check later.
      this.scheduleRetry()
      return
    }
    this.warnedUnavailable = false
    if (!this.ensureHostRegistry()) {
      this.scheduleRetry()
      return
    }
    const daemon = this.deps.resolveDaemon ? this.deps.resolveDaemon() : resolveNativeDaemon()
    this.daemon = daemon
    if (daemon === undefined) {
      this.lastError = 'daemon-unavailable'
      this.scheduleRetry()
    } else {
      this.lastError = null
    }
    const peerList = typeof this.service.execPeers === 'function' ? this.service.execPeers() : []
    const wanted = new Map(peerList.map((peer) => [peer.id, peer]))
    for (const [id, registration] of this.registrations) {
      if (!wanted.has(id)) {
        registration.dispose()
        this.registrations.delete(id)
      }
    }
    for (const peer of peerList) {
      const existing = this.registrations.get(peer.id)
      if (existing && existing.displayName === peer.name && existing.origin === peer.origin) continue
      existing?.dispose()
      this.registrations.delete(peer.id)
      const transport: NativeExecTransport = {
        open: (context: Parameters<ExecHostTransport['open']>[0]) =>
          openExecChannel(peer.origin, this.service.config.token, context.signal),
      }
      try {
        const dispose = registry.register({ handle: registry.handle(peer.id), displayName: peer.name }, transport)
        this.registrations.set(peer.id, { displayName: peer.name, origin: peer.origin, dispose })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.lastError = `register ${peer.id}: ${message}`
        this.log(`network could not register execution host "${peer.id}": ${message}`)
        this.scheduleRetry()
      }
    }
  }

  /**
   * Handle an authenticated `/exec` HTTP Upgrade on the single PeerListener port.
   * Spawns one exec-host daemon for the lifetime of the upgraded connection.
   */
  handleUpgrade(
    request: { headers: Record<string, string | string[] | undefined> },
    socket: Duplex,
    head: Buffer,
  ): void {
    if (this.disposed) {
      writeHttpError(socket, 503, 'exec-unavailable')
      return
    }
    const config = this.service.config
    if (!config.enabled || config.token === '') {
      writeHttpError(socket, 503, 'exec-unavailable')
      return
    }
    if (!tokenMatches(request.headers.authorization, config.token)) {
      writeHttpError(socket, 401, 'unauthorized')
      return
    }
    if (headerString(request.headers.upgrade).trim().toLowerCase() !== EXEC_UPGRADE) {
      writeHttpError(socket, 426, 'upgrade-required')
      return
    }
    const launch = this.daemon
    if (launch === undefined) {
      writeHttpError(socket, 503, 'exec-unavailable')
      return
    }
    if (this.sockets.size >= this.maxExecConnections) {
      writeHttpError(socket, 503, 'exec-limit-reached')
      return
    }
    const child = spawn(launch.command, [...launch.args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...launch.env },
    })
    this.children.add(child)
    this.sockets.add(socket)
    const cleanupSocket = (): void => {
      this.sockets.delete(socket)
      this.terminateChild(child)
    }
    const cleanupChild = (): void => {
      this.clearKillTimer(child)
      this.children.delete(child)
      if (!socket.destroyed) socket.destroy()
    }
    socket.once('close', cleanupSocket)
    socket.once('error', () => {
      // Upgraded sockets can error after either side disconnects; close cleanup handles both.
    })
    child.once('exit', cleanupChild)
    child.once('error', (error) => {
      this.log(`network exec host daemon failed: ${error.message}`)
      cleanupChild()
      socket.destroy()
    })
    child.stdin.on('error', () => {
      // The daemon may exit before a pending write; close handling reports it.
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (text: string) => {
      const message = text.trim()
      if (message !== '' && !/received SIGTERM/i.test(message)) {
        this.log(`network exec host daemon: ${message}`)
      }
    })
    try {
      socket.write(
        ['HTTP/1.1 101 Switching Protocols', `Upgrade: ${EXEC_UPGRADE}`, 'Connection: Upgrade', '', ''].join('\r\n'),
      )
      child.stdout.pipe(socket)
      if (head.length > 0) child.stdin.write(head)
      socket.pipe(child.stdin)
    } catch (error) {
      this.log(`network exec host bridge failed: ${error instanceof Error ? error.message : String(error)}`)
      socket.destroy()
      this.terminateChild(child)
    }
  }

  private terminateChild(child: ChildProcessWithoutNullStreams): void {
    if (child.exitCode !== null || child.signalCode !== null) return
    if (!child.killed) child.kill('SIGTERM')
    if (this.killTimers.has(child)) return
    const timer = setTimeout(() => {
      this.killTimers.delete(child)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }, EXEC_KILL_GRACE_MS)
    timer.unref?.()
    this.killTimers.set(child, timer)
  }

  private clearKillTimer(child: ChildProcessWithoutNullStreams): void {
    const timer = this.killTimers.get(child)
    if (timer !== undefined) clearTimeout(timer)
    this.killTimers.delete(child)
  }

  diagnostics(): NetworkExecHostDiagnostics {
    return {
      available:
        !this.disposed &&
        this.registry !== undefined &&
        this.hostRegistryDispose !== undefined &&
        this.daemon !== undefined &&
        this.lastError === null,
      registeredIds: [...this.registrations.keys()].sort(),
      lastError: this.lastError,
      retryScheduled: this.retryTimer !== undefined,
    }
  }

  private async tearDown(): Promise<void> {
    this.clearRetry()
    this.lastError = null
    this.daemon = undefined
    for (const registration of this.registrations.values()) registration.dispose()
    this.registrations.clear()
    for (const socket of [...this.sockets]) socket.destroy()
    this.sockets.clear()
    for (const child of [...this.children]) this.terminateChild(child)
    this.children.clear()
  }

  async close(): Promise<void> {
    this.disposed = true
    this.clearRetry()
    this.offPeersChanged?.()
    await this.chain.catch(() => undefined)
    await this.tearDown()
    this.hostRegistryDispose?.()
    this.hostRegistryDispose = undefined
  }
}

/**
 * Copy a host-bound tool definition and bind every host-capable call to the Session's
 * selected network node. This mirrors DSH's own switch style without recording host
 * changes in the session log, so existing worktree Sessions keep working. Tools that
 * are not declared `host: 'bound'` stay local: `explicit`, `independent` and
 * local-only control tools (such as `switch_machine`) must never be routed to a peer.
 */
export function createNetworkHostRegistry(
  service: Pick<NetworkService, 'sessionState' | 'localNodeId' | 'workspaceFor'>,
): ToolRegistry {
  const offered = new WeakMap<ToolDefinition, ToolDefinition>()
  const offer = (definition: ToolDefinition): ToolDefinition => {
    if (definition.host !== 'bound') return definition
    const cached = offered.get(definition)
    if (cached) return cached
    const resolveHost = (_args: unknown, exec: Readonly<ToolExecutionInput>): ToolHostTarget | undefined => {
      const sessionId = exec.agent?.session?.id
      if (sessionId === undefined) return undefined
      const id = String(sessionId)
      const state = service.sessionState(id)
      if (state.activeNode === service.localNodeId) return undefined
      const cwd = service.workspaceFor(id, state.activeNode)
      if (cwd === null) {
        const error = new Error(
          `No shared workspace matches the current Session on node "${state.activeNode}". Enable workspace sharing with the same shared id on both nodes before running workspace tools there.`,
        ) as Error & { code?: string }
        error.code = 'workspace-share-missing'
        throw error
      }
      return { id: state.activeNode as ToolHostTarget['id'], cwd }
    }
    const wrapped = Object.create(
      Object.getPrototypeOf(definition),
      Object.getOwnPropertyDescriptors(definition),
    ) as ToolDefinition
    Object.defineProperty(wrapped, 'resolveHost', {
      value: resolveHost,
      enumerable: true,
      configurable: true,
      writable: false,
    })
    Object.defineProperty(wrapped, 'origin', {
      value: definition,
      enumerable: true,
      configurable: true,
      writable: false,
    })
    offered.set(definition, wrapped)
    return wrapped
  }
  let view: Pick<ToolRegistry, 'get' | 'getAll'> | undefined
  return {
    register(): () => void {
      throw new Error('network execution-host registry has no tools of its own')
    },
    include(roots): () => void {
      if (view !== undefined) throw new Error('network execution-host registry includes one roots view')
      const current = {
        get: (name: string, scope?: Parameters<ToolRegistry['get']>[1]) => {
          const definition = roots.get(name, scope)
          return definition === undefined ? undefined : offer(definition)
        },
        getAll: (scope?: Parameters<ToolRegistry['getAll']>[0]) => roots.getAll(scope).map(offer),
      }
      view = current
      return () => {
        if (view === current) view = undefined
      }
    },
    get(name, scope) {
      return view?.get(name, scope)
    },
    getAll(scope) {
      return view?.getAll(scope) ?? []
    },
  }
}

function realPathOrSelf(value: string): string {
  try {
    return realpathSync.native(value)
  } catch {
    return value
  }
}

function packageAnchor(raw: string, allowDirectory: boolean): string | undefined {
  const resolved = realPathOrSelf(resolvePath(raw))
  if (!allowDirectory) return resolved
  try {
    if (statSync(resolved).isDirectory()) {
      const pkg = resolvePath(resolved, 'package.json')
      return statSync(pkg).isFile() ? realPathOrSelf(pkg) : undefined
    }
  } catch {
    // Fall back to treating the path as a package.json anchor.
  }
  return resolved
}

/** Resolve an export of the DSH installation that hosts this plugin; anchors are realpath-resolved. */
export function resolveDshPackage(specifier: string): string | undefined {
  const candidates: string[] = []
  const pushCandidate = (value: string | undefined): void => {
    if (value !== undefined && value !== '' && !candidates.includes(value)) candidates.push(value)
  }
  if (process.argv[1]) pushCandidate(packageAnchor(process.argv[1], false))
  if (process.env.DSH_INSTALL_PATH) {
    pushCandidate(packageAnchor(process.env.DSH_INSTALL_PATH, true))
    pushCandidate(packageAnchor(join(process.env.DSH_INSTALL_PATH, 'package.json'), false))
  }
  pushCandidate(packageAnchor(resolvePath(process.cwd(), 'package.json'), false))
  for (const candidate of candidates) {
    try {
      return createRequire(candidate).resolve(specifier)
    } catch {
      // Try the next anchor.
    }
  }
  return undefined
}

/** Locate the standalone daemon bundle and Node executable used on this node. */
export function resolveNativeDaemon(): DaemonLaunch | undefined {
  const configured = process.env.DEV_KIT_EXEC_DAEMON
  const daemonPath =
    configured && configured !== ''
      ? realPathOrSelf(configured)
      : resolveDshPackage('@deepseek-ai/dsh-exec-host/daemon.js')
  if (!daemonPath) return undefined
  const command = process.env.DEV_KIT_EXEC_NODE ?? process.execPath
  const args = [daemonPath, 'serve', '--stdio']
  let ripgrep = process.env.DEV_KIT_RIPGREP
  if (!ripgrep) {
    try {
      const anchor = resolveDshPackage('@deepseek-ai/dsh-exec-host/package.json')
      if (anchor) {
        const loaded = createRequire(anchor)('@vscode/ripgrep') as { rgPath?: unknown }
        if (typeof loaded.rgPath === 'string' && loaded.rgPath !== '') ripgrep = loaded.rgPath
      }
    } catch {
      // Ripgrep stays optional; bash and file tools still work without it.
    }
  }
  if (ripgrep) args.push('--ripgrep', ripgrep)
  const env: NodeJS.ProcessEnv = {}
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return { command, args, ...(Object.keys(env).length === 0 ? {} : { env }) }
}
