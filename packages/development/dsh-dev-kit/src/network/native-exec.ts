import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { timingSafeEqual } from 'node:crypto'
import { createServer, connect as netConnect, type Server, type Socket } from 'node:net'
import { createRequire } from 'node:module'
import { resolve as resolvePath } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PassThrough } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { ExecHostChannel, ExecHostInfo, ExecHostRegistry, ExecHostTransport } from '@deepseek-ai/dsh-exec-host'
import type { ToolDefinition, ToolRegistry, ToolExecutionInput, ToolHostTarget } from '@deepseek-ai/dsh-tools'
import { DEFAULT_EXEC_PORT, type NetworkExecHostDiagnostics } from './types.js'
import type { NetworkService } from './service.js'

const AUTH_MAGIC = 'dev-kit-exec-host/1'
const MAX_AUTH_LINE = 16 * 1024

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
  /** Delay before retrying a registry/listener/registration failure that may resolve later. */
  retryMs?: number
}

function logDefault(ctx: Context, message: string): void {
  const logger = (ctx as unknown as { logger?: { warn?: (...args: unknown[]) => void } }).logger
  if (typeof logger?.warn === 'function') logger.warn(message)
}

function tokenMatches(supplied: string, expected: string): boolean {
  if (expected === '') return false
  const a = Buffer.from(supplied)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

function readLine(socket: Socket): Promise<{ line: string; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    const cleanup = (): void => {
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('close', onClose)
    }
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk)
      total += chunk.length
      if (total > MAX_AUTH_LINE) {
        cleanup()
        socket.pause()
        reject(new Error('dev-kit exec auth line is too large'))
        return
      }
      const all = Buffer.concat(chunks)
      const newline = all.indexOf(0x0a)
      if (newline < 0) return
      cleanup()
      socket.pause()
      resolve({ line: all.subarray(0, newline).toString('utf8').replace(/\r$/, ''), rest: all.subarray(newline + 1) })
    }
    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }
    const onClose = (): void => {
      cleanup()
      reject(new Error('dev-kit exec connection closed during authentication'))
    }
    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)
    socket.resume()
  })
}

function describeSocketEnd(socket: Socket): Promise<Error> {
  return new Promise((resolve) => {
    const done = (error?: Error): void => resolve(error ?? new Error('execution host connection closed'))
    socket.once('error', (error) => done(error instanceof Error ? error : new Error(String(error))))
    socket.once('close', () => done(new Error('execution host connection closed')))
  })
}

function safeJson(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line)
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    // Invalid authentication payloads are rejected below.
  }
  return undefined
}

/** Authenticated TCP endpoint on a target node that bridges each connection to a fresh exec-host daemon. */
export class ExecBridgeServer {
  private server: Server | undefined
  private readonly sockets = new Set<Socket>()
  private readonly children = new Set<ChildProcessWithoutNullStreams>()
  private port = 0

  constructor(
    private readonly options: {
      host: string
      port: number
      getToken: () => string
      launch: DaemonLaunch
      log: (message: string) => void
    },
  ) {}

  get listeningPort(): number {
    return this.port
  }

  async listen(): Promise<number> {
    if (this.server) return this.port
    const server = createServer((socket) => this.accept(socket))
    this.server = server
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(this.options.port, this.options.host)
    })
    const address = server.address()
    this.port = typeof address === 'object' && address !== null ? address.port : this.options.port
    server.on('error', (error) => this.options.log(`network exec host server error: ${error.message}`))
    return this.port
  }

  private accept(socket: Socket): void {
    socket.setNoDelay(true)
    this.sockets.add(socket)
    const drop = (): void => {
      this.sockets.delete(socket)
    }
    socket.once('close', drop)
    void (async () => {
      try {
        const header = await readLine(socket)
        const parsed = safeJson(header.line)
        const token = typeof parsed?.token === 'string' ? parsed.token : ''
        if (parsed?.magic !== AUTH_MAGIC || !tokenMatches(token, this.options.getToken())) {
          socket.end(`${JSON.stringify({ ok: false, error: 'unauthorized' })}\n`)
          return
        }
        const child = spawn(this.options.launch.command, [...this.options.launch.args], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, ...this.options.launch.env },
        })
        this.children.add(child)
        child.once('exit', () => {
          this.children.delete(child)
          if (!socket.destroyed) socket.end()
        })
        child.once('error', (error) => {
          this.options.log(`network exec host daemon failed: ${error.message}`)
          if (!socket.destroyed) socket.destroy()
        })
        child.stdin.on('error', () => {
          // The daemon may exit before a pending write; close handling below reports it.
        })
        child.stderr.setEncoding('utf8')
        child.stderr.on('data', (text: string) => {
          const message = text.trim()
          if (message !== '' && !/received SIGTERM/i.test(message)) {
            this.options.log(`network exec host daemon: ${message}`)
          }
        })
        child.stdout.pipe(socket)
        socket.write(`${JSON.stringify({ ok: true })}\n`)
        if (header.rest.length > 0) child.stdin.write(header.rest)
        socket.pipe(child.stdin)
        socket.once('close', () => {
          if (!child.killed) child.kill('SIGTERM')
        })
      } catch (error) {
        if (!socket.destroyed) {
          this.options.log(`network exec host auth failed: ${error instanceof Error ? error.message : String(error)}`)
          socket.destroy()
        }
      }
    })()
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = undefined
    this.port = 0
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    for (const child of this.children) child.kill('SIGTERM')
    this.children.clear()
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

async function connectChannel(
  host: string,
  port: number,
  token: string,
  signal: AbortSignal,
): Promise<NativeExecChannel> {
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('aborted')
  const socket = netConnect({ host, port })
  socket.setNoDelay(true)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      socket.destroy()
      reject(new Error(`timed out connecting to execution host ${host}:${port}`))
    }, 10_000)
    const onConnect = (): void => {
      cleanup()
      resolve()
    }
    const onError = (error: Error): void => {
      cleanup()
      socket.destroy()
      reject(error)
    }
    const onAbort = (): void => {
      cleanup()
      socket.destroy()
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    }
    const cleanup = (): void => {
      clearTimeout(timer)
      socket.off('connect', onConnect)
      socket.off('error', onError)
      signal.removeEventListener('abort', onAbort)
    }
    socket.once('connect', onConnect)
    socket.once('error', onError)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  socket.pause()
  const linePromise = readLine(socket)
  socket.write(`${JSON.stringify({ magic: AUTH_MAGIC, token })}\n`)
  let reply: { line: string; rest: Buffer }
  try {
    reply = await linePromise
  } catch (error) {
    socket.destroy()
    throw error
  }
  if (reply.rest.length > 0) socket.unshift(reply.rest)
  const parsed = safeJson(reply.line)
  if (parsed?.ok !== true) {
    socket.destroy()
    throw new Error('execution host rejected the shared network token')
  }
  const input = new PassThrough()
  const ended = describeSocketEnd(socket)
  socket.on('error', () => {
    // Consumers observe errors through `ended` and the protocol streams.
  })
  socket.pipe(input)
  return {
    input,
    output: socket,
    security: { kind: 'authenticated-transport' },
    ended,
    close: () => {
      input.destroy()
      socket.destroy()
    },
  }
}

function peerHost(peer: { url: string }): string {
  let host = new URL(peer.url).hostname
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  return host
}

/** Register each configured peer as a native DSH execution host over the authenticated LAN channel. */
export class NetworkExecBridge {
  private server: ExecBridgeServer | undefined
  private serverPort = 0
  private registry: NativeExecHostRegistry | undefined
  private readonly registrations = new Map<string, { displayName: string; url: string; dispose: () => void }>()
  private hostRegistryDispose: (() => void) | undefined
  private chain: Promise<void> = Promise.resolve()
  private disposed = false
  private warnedUnavailable = false
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private lastError: string | null = null
  private readonly offPeersChanged: (() => void) | undefined
  private readonly retryMs: number

  constructor(
    private readonly ctx: Context,
    private readonly service: NetworkService,
    private readonly deps: NativeExecBridgeDeps = {},
  ) {
    this.retryMs = deps.retryMs ?? NATIVE_EXEC_RETRY_MS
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

  /** Retry late-mounted host services (exec-host registry, tool.setHosts, exec port) with bounded backoff. */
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
    this.lastError = null
    const port = config.execPort ?? DEFAULT_EXEC_PORT
    const daemon = this.deps.resolveDaemon ? this.deps.resolveDaemon() : resolveNativeDaemon()
    if (daemon && this.server && this.serverPort !== port) {
      await this.server.close()
      this.server = undefined
    }
    if (daemon && !this.server) {
      const server = new ExecBridgeServer({
        host: '0.0.0.0',
        port,
        getToken: () => this.service.config.token,
        launch: daemon,
        log: (message) => this.log(message),
      })
      try {
        this.serverPort = await server.listen()
        this.server = server
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.lastError = `listen: ${message}`
        this.log(`network could not listen for execution hosts on port ${port}: ${message}`)
        this.scheduleRetry()
      }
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
      if (existing && existing.displayName === peer.name && existing.url === peer.url) continue
      existing?.dispose()
      this.registrations.delete(peer.id)
      const transport: NativeExecTransport = {
        open: (context) =>
          connectChannel(
            peerHost(peer),
            this.service.config.execPort ?? DEFAULT_EXEC_PORT,
            this.service.config.token,
            context.signal,
          ),
      }
      try {
        const dispose = registry.register({ handle: registry.handle(peer.id), displayName: peer.name }, transport)
        this.registrations.set(peer.id, { displayName: peer.name, url: peer.url, dispose })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.lastError = `register ${peer.id}: ${message}`
        this.log(`network could not register execution host "${peer.id}": ${message}`)
        this.scheduleRetry()
      }
    }
  }

  diagnostics(): NetworkExecHostDiagnostics {
    return {
      available:
        !this.disposed &&
        this.registry !== undefined &&
        this.hostRegistryDispose !== undefined &&
        this.lastError === null,
      registeredIds: [...this.registrations.keys()].sort(),
      lastError: this.lastError,
      retryScheduled: this.retryTimer !== undefined,
    }
  }

  private async tearDown(): Promise<void> {
    this.clearRetry()
    this.lastError = null
    for (const registration of this.registrations.values()) registration.dispose()
    this.registrations.clear()
    const server = this.server
    this.server = undefined
    this.serverPort = 0
    if (server) await server.close()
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

/** Resolve an export of the DSH installation that hosts this plugin. */
export function resolveDshPackage(specifier: string): string | undefined {
  const candidates: string[] = []
  if (process.argv[1]) candidates.push(resolvePath(process.argv[1]))
  if (process.env.DSH_INSTALL_PATH) candidates.push(resolvePath(process.env.DSH_INSTALL_PATH, 'package.json'))
  candidates.push(resolvePath(process.cwd(), 'package.json'))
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
  const daemonPath = process.env.DEV_KIT_EXEC_DAEMON ?? resolveDshPackage('@deepseek-ai/dsh-exec-host/daemon.js')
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
