import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-storage'
import { admissionFor } from '../admission.js'
import { PeerEngine } from './engine.js'
import { GatewayServer } from './gateway.js'
import { NetworkError, NetworkService, type ForkOrganizationBridge } from './service.js'
import { NETWORK_STORE_SCHEMA_VERSION, NetworkStore } from './store.js'
import { NetworkExecBridge, type NativeExecBridgeDeps } from './native-exec.js'
import { WorkspaceShareStore } from './workspace-shares.js'
import {
  networkDiagnosticsRoute,
  networkEventsRoute,
  networkForkPullRoute,
  networkForkRoute,
  networkGatewayMembersRoute,
  networkRemoteNodeRoute,
  networkRemoteScopeRoute,
  networkRemoteSessionsRoute,
  networkStateRoute,
  networkTrustRoute,
  networkWorkspacesRoute,
} from './routes.js'
import {
  NETWORK_DIAGNOSTICS_ROUTE,
  NETWORK_EVENTS_ROUTE,
  NETWORK_FORK_PULL_ROUTE,
  NETWORK_FORK_ROUTE,
  NETWORK_GATEWAY_MEMBERS_ROUTE,
  NETWORK_REMOTE_NODE_ROUTE,
  NETWORK_REMOTE_SCOPE_ROUTE,
  NETWORK_REMOTE_SESSIONS_ROUTE,
  NETWORK_STATE_ROUTE,
  NETWORK_TRUST_ROUTE,
  NETWORK_WORKSPACES_ROUTE,
  NODE_TOOL_AVAILABILITIES,
  NODE_TOOL_EXECUTIONS,
  type NetworkConfig,
  type NetworkNote,
  type NodeToolAvailability,
  type NodeToolExecution,
} from './types.js'
import { NETWORK_PLUGIN_VERSION } from './version.js'
import { NODE_CALL_TOOL_NAME, NODE_GATEWAY_TOOL_NAME } from './tool-catalog.js'
import { DEVKIT_CUA_PROVIDER, VirtualCuaRouteAdapter } from './virtual-cua-route.js'

export const SWITCH_MACHINE_TOOL = 'switch_machine'
export const FORK_SESSION_TOOL = 'fork_session'
export const NETWORK_STATE_TOOL = 'dev_kit_network_state'
export const NODE_TOOLS_TOOL = 'dev_kit_node_tools'
export const NODE_CALL_TOOL = NODE_CALL_TOOL_NAME
export const NODE_GATEWAY_TOOL = NODE_GATEWAY_TOOL_NAME
export const NETWORK_PROBE_INTERVAL_MS = 5_000

/** Render a resolved remote tool result as its metadata summary followed by ordered content blocks. */
function remoteToolOutputBlocks(summary: string, content: unknown): ContentBlock[] {
  const blocks: ContentBlock[] = [{ type: 'text', text: summary }]
  if (!Array.isArray(content)) return blocks
  for (const part of content) {
    if (typeof part !== 'object' || part === null || Array.isArray(part)) continue
    const candidate = part as { type?: unknown; text?: unknown; attachment?: unknown }
    if (candidate.type === 'text' && typeof candidate.text === 'string') {
      blocks.push({ type: 'text', text: candidate.text })
    } else if ((candidate.type === 'image' || candidate.type === 'file') && candidate.attachment !== undefined) {
      blocks.push({ type: candidate.type, attachment: candidate.attachment } as ContentBlock)
    }
  }
  return blocks
}

type ToolOutputJson = null | boolean | number | string | ToolOutputJson[] | { [key: string]: ToolOutputJson }

/** Keep the control tool summary free of duplicated attachment content blocks. */
function remoteToolOutput(result: { isError?: unknown; text?: unknown; content?: unknown }): {
  summary: string
  content?: ToolOutputJson
} {
  if (result.content === undefined) return { summary: JSON.stringify(result, null, 2) }
  const { content, ...summary } = result
  const renderedText =
    Array.isArray(content) &&
    content.some(
      (part) =>
        typeof part === 'object' &&
        part !== null &&
        !Array.isArray(part) &&
        (part as { type?: unknown }).type === 'text',
    )
  // Ordered text blocks are rendered from `content`; keep the flattened copy out of the summary.
  if (renderedText) delete summary.text
  return { summary: JSON.stringify(summary, null, 2), content: content as ToolOutputJson }
}

export interface NetworkIntegrationOptions {
  readConfig: () => NetworkConfig | undefined
  storageBackend: string
  probeIntervalMs?: number
  nativeExec?: NativeExecBridgeDeps
  organization?: (() => ForkOrganizationBridge | undefined) | undefined
}

function configReady(config: NetworkConfig, notes: readonly NetworkNote[]): boolean {
  if (!config.enabled) return false
  if (
    notes.some(
      (note) =>
        note === 'network-id-invalid' ||
        note === 'join-key-invalid' ||
        note === 'gateway-invalid' ||
        note === 'bind-host-invalid' ||
        note === 'port-invalid' ||
        note === 'network-incomplete',
    )
  ) {
    return false
  }
  if (config.networkId === '' || config.joinKey === '') return false
  if (config.role === 'gateway') return true
  return config.gatewayUrl !== ''
}

/**
 * Mount the encrypted Dev Kit node network: node identity, embedded gateway, UDP direct paths
 * and multiplexed peer sessions. Owner routes/tools open only while enabled; the workspace
 * sharing settings route is always available.
 */
export async function integrateNetwork(ctx: Context, options: NetworkIntegrationOptions): Promise<() => Promise<void>> {
  const connection = admissionFor(ctx)
  let store: NetworkStore | undefined
  let service: NetworkService | undefined
  let workspaceShares: WorkspaceShareStore | undefined
  let openingShares: Promise<void> | undefined
  let releaseWorkspaceShares: (() => void) | undefined
  let release: (() => Promise<void>) | undefined
  let starting: Promise<void> | undefined
  let disposed = false
  let generation = 0
  let runtime: ActiveNetworkRuntime | undefined
  let lifecycle: Promise<void> = Promise.resolve()
  const runtimeRetryMs = 5_000

  interface ActiveNetworkRuntime {
    key: string
    engine: PeerEngine
    execBridge: NetworkExecBridge
    retryTimer: NodeJS.Timeout | undefined
    started: boolean
  }

  const enabled = (): boolean => options.readConfig()?.enabled === true
  const warn = (message: string): void => {
    try {
      ctx.logger?.warn?.(`dev-kit: ${message}`)
    } catch {
      // Logging must never break network lifecycle.
    }
  }

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    const next = lifecycle.then(task).catch((error) => {
      warn(`network lifecycle task failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    lifecycle = next
    return next
  }

  const workspaceExists = (workspaceId: string): boolean => {
    try {
      const holder = ctx as unknown as {
        get?: (name: string) => unknown
        workspaceRegistry?: unknown
      }
      const candidate =
        (typeof holder.get === 'function' ? holder.get('workspaceRegistry') : undefined) ?? holder.workspaceRegistry
      const registry = candidate as { list?: () => readonly { id: string }[] } | undefined
      return registry?.list?.().some((workspace) => workspace.id === workspaceId) === true
    } catch {
      return false
    }
  }

  // Workspace sharing is a workspace setting, independent from whether the node
  // network switch is currently enabled; persist it and serve its owner route always.
  const openWorkspaceShares = async (): Promise<void> => {
    if (workspaceShares !== undefined) return
    if (openingShares !== undefined) return openingShares
    const opening = (async (): Promise<void> => {
      let backend: ReturnType<typeof ctx.storage.backend.get> | undefined
      try {
        backend = ctx.storage?.backend?.get(options.storageBackend)
      } catch {
        return
      }
      if (!backend?.kv) return
      const unit = await backend.kv.open({
        name: 'dev_kit_network_workspaces',
        version: 1,
        tables: ['shares'],
        hasGlobal: false,
        layout: 'per-record',
      })
      const next = new WorkspaceShareStore(unit)
      try {
        await next.load()
      } catch (error) {
        await unit.close().catch(() => undefined)
        throw error
      }
      if (next.recovered) {
        warn(`workspace share store recovered from a corrupted record: ${next.recoveryReason ?? 'invalid record'}`)
      }
      if (disposed) {
        await next.close()
        return
      }
      workspaceShares = next
    })()
    openingShares = opening
    try {
      await opening
    } finally {
      if (openingShares === opening) openingShares = undefined
    }
  }

  if (ctx.webServer && typeof ctx.webServer.register === 'function') {
    releaseWorkspaceShares = ctx.webServer.register({
      kind: 'exact',
      path: NETWORK_WORKSPACES_ROUTE,
      auth: 'anonymous',
      handler: networkWorkspacesRoute(connection, {
        store: async () => {
          await openWorkspaceShares()
          if (workspaceShares === undefined) throw new NetworkError('unavailable')
          return workspaceShares
        },
        service: () => service,
        workspaceExists,
      }),
    })
  }

  const unmount = async (): Promise<void> => {
    const current = release
    release = undefined
    await current?.()
  }

  const closeStore = async (): Promise<void> => {
    const current = store
    const currentService = service
    store = undefined
    service = undefined
    await currentService?.dispose()
    await current?.close()
  }

  const mount = (): void => {
    if (release || service === undefined) return
    const active = service
    const releases: Array<() => void | Promise<void>> = []
    try {
      const holder = ctx as unknown as { get?: (name: string) => unknown; llm?: unknown }
      const llm = (typeof holder.get === 'function' ? holder.get('llm') : undefined) ?? holder.llm
      if (typeof (llm as { registerAdapter?: unknown } | undefined)?.registerAdapter === 'function') {
        try {
          const dispose = (
            llm as {
              registerAdapter: (providers: string[], adapter: unknown) => unknown
            }
          ).registerAdapter([DEVKIT_CUA_PROVIDER], new VirtualCuaRouteAdapter())
          if (typeof dispose === 'function') releases.push(dispose as () => void)
        } catch (error) {
          warn(
            `virtual CUA LLM route could not be registered: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      } else {
        warn('virtual CUA LLM route unavailable: llm service is not available')
      }
      releases.push(
        ctx.webServer.register({
          kind: 'exact',
          path: NETWORK_STATE_ROUTE,
          auth: 'anonymous',
          handler: networkStateRoute(connection, active),
        }),
        ctx.webServer.register({
          kind: 'exact',
          path: NETWORK_DIAGNOSTICS_ROUTE,
          auth: 'anonymous',
          handler: networkDiagnosticsRoute(connection, active),
        }),
        ctx.webServer.register({
          kind: 'exact',
          path: NETWORK_EVENTS_ROUTE,
          auth: 'anonymous',
          handler: networkEventsRoute(connection, active),
        }),
        ctx.webServer.register({
          kind: 'exact',
          path: NETWORK_FORK_ROUTE,
          auth: 'anonymous',
          handler: networkForkRoute(connection, active),
        }),
        ctx.webServer.register({
          kind: 'exact',
          path: NETWORK_REMOTE_SESSIONS_ROUTE,
          auth: 'anonymous',
          handler: networkRemoteSessionsRoute(connection, active),
        }),
        ctx.webServer.register({
          kind: 'exact',
          path: NETWORK_REMOTE_SCOPE_ROUTE,
          auth: 'anonymous',
          handler: networkRemoteScopeRoute(connection, active),
        }),
        ctx.webServer.register({
          kind: 'exact',
          path: NETWORK_REMOTE_NODE_ROUTE,
          auth: 'anonymous',
          handler: networkRemoteNodeRoute(connection, active),
        }),
        ctx.webServer.register({
          kind: 'exact',
          path: NETWORK_FORK_PULL_ROUTE,
          auth: 'anonymous',
          handler: networkForkPullRoute(connection, active),
        }),
        ctx.webServer.register({
          kind: 'exact',
          path: NETWORK_GATEWAY_MEMBERS_ROUTE,
          auth: 'anonymous',
          handler: networkGatewayMembersRoute(connection, active),
        }),
        ctx.webServer.register({
          kind: 'exact',
          path: NETWORK_TRUST_ROUTE,
          auth: 'anonymous',
          handler: networkTrustRoute(connection, active),
        }),
        ctx.tools.register(
          defineTool({
            name: NETWORK_STATE_TOOL,
            host: 'independent',
            description:
              'Read this Session node network state: current mode, active node, local node, shared workspace id, associated nodes with self-reported ids/names/descriptions/online status, whether each node takes part in automatic switching (autoSwitch), and their resolved workspace path when the same shared workspace id is present. In auto mode pick the node whose description fits the job; switch_machine refuses a node the owner excluded from auto switching (autoSwitch=false). Use this before switch_machine or fork_session to discover node ids and whether a shared workspace match exists.',
            parameters: {},
            output: {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  summary: { type: 'string', required: true, description: 'JSON network state snapshot.' },
                },
              },
              render: (_args, value) => [{ type: 'text', text: value.summary }],
            },
            execute: async (_args, exec) => {
              const sessionId = exec.agent?.session?.id
              if (sessionId === undefined) throw new Error('dev_kit_network_state requires an active Session')
              return { summary: JSON.stringify(active.view(String(sessionId)), null, 2) }
            },
          }),
        ),
        ctx.tools.register(
          defineTool({
            name: SWITCH_MACHINE_TOOL,
            host: 'independent',
            description:
              'Switch this Session to another associated DSH node. Only available while the user has selected automatic node mode; fixed mode rejects the call, and so does a target the owner excluded from automatic switching (autoSwitch=false, error node-excluded). Call dev_kit_network_state first to discover self-reported node ids, their descriptions, and whether the current workspace is shared with the target. Subsequent steps then use the target node, while earlier steps and history stay on their original nodes.',
            parameters: {
              node: { type: 'string', required: true, description: 'Self-reported target node id to switch to.' },
            },
            output: {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: { summary: { type: 'string', required: true, description: 'JSON result snapshot.' } },
              },
              render: (_args, value) => [{ type: 'text', text: value.summary }],
            },
            execute: async (args, exec) => {
              const sessionId = exec.agent?.session?.id
              if (sessionId === undefined) throw new Error('switch_machine requires an active Session')
              const view = await active.switchByAgent(String(sessionId), args.node)
              let nodeTools: Awaited<ReturnType<typeof active.nodeToolBrief>> | undefined
              let nodeToolsError: string | undefined
              if (view.activeNode !== view.localNode) {
                try {
                  nodeTools = await active.nodeToolBrief(String(sessionId), view.activeNode)
                } catch (error) {
                  nodeToolsError = error instanceof NetworkError ? error.code : 'unavailable'
                }
              }
              return {
                summary: JSON.stringify(
                  {
                    ...view,
                    ...(nodeTools === undefined ? {} : { nodeTools }),
                    ...(nodeToolsError === undefined ? {} : { nodeToolsError }),
                  },
                  null,
                  2,
                ),
              }
            },
          }),
        ),
        ctx.tools.register(
          defineTool({
            name: NODE_TOOLS_TOOL,
            host: 'independent',
            description:
              'Query the on-demand tool catalog for one associated node (default: this Session active node). The scope is chosen automatically: the Session preset is matched by identical preset id against the target node; if missing/broken only root tools are available. Results show each tool execution mode (bound / proxy / scoped-proxy / gateway / fork-required), availability, and preset match status (matched / drifted / missing / broken / none). Call proxy and scoped-proxy tools with dev_kit_node_call, gateway actions with dev_kit_node_gateway; fork-required tools depend on node-local context/permissions.',
            parameters: {
              node: { type: 'string', description: 'Optional associated node id; defaults to the active node.' },
              query: {
                type: 'string',
                description: 'Optional case-insensitive substring filter on tool name/description.',
              },
              execution: {
                type: 'string',
                enum: [...NODE_TOOL_EXECUTIONS],
                description: 'Optional filter by execution mode.',
              },
              availability: {
                type: 'string',
                enum: [...NODE_TOOL_AVAILABILITIES],
                description: 'Optional filter by availability status.',
              },
            },
            output: {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  summary: { type: 'string', required: true, description: 'JSON node tool catalog brief.' },
                },
              },
              render: (_args, value) => [{ type: 'text', text: value.summary }],
            },
            execute: async (args, exec) => {
              const sessionId = exec.agent?.session?.id
              if (sessionId === undefined) throw new Error('dev_kit_node_tools requires an active Session')
              const node = typeof args.node === 'string' && args.node !== '' ? args.node : undefined
              const query = typeof args.query === 'string' && args.query.trim() !== '' ? args.query : undefined
              const execution = args.execution
              if (execution !== undefined && !NODE_TOOL_EXECUTIONS.includes(execution as NodeToolExecution)) {
                throw new Error('dev_kit_node_tools received an invalid execution filter')
              }
              const availability = args.availability
              if (
                availability !== undefined &&
                !NODE_TOOL_AVAILABILITIES.includes(availability as NodeToolAvailability)
              ) {
                throw new Error('dev_kit_node_tools received an invalid availability filter')
              }
              const brief = await active.nodeToolBrief(String(sessionId), node, {
                ...(query === undefined ? {} : { query }),
                ...(execution === undefined ? {} : { execution: execution as NodeToolExecution }),
                ...(availability === undefined ? {} : { availability: availability as NodeToolAvailability }),
              })
              return { summary: JSON.stringify(brief, null, 2) }
            },
          }),
        ),
        ctx.tools.register(
          defineTool({
            name: NODE_CALL_TOOL,
            host: 'independent',
            description:
              'Execute one remote-callable tool on an associated node (default: this Session active node). Inspect dev_kit_node_tools first: only entries whose execution is "proxy" or "scoped-proxy" and remoteCallable is true may be called. Preset-scoped tools use the Session preset automatically matched (same preset id) on the target node; when the target preset is missing/broken only root proxy tools are available. Structured questions and approvals are forwarded to this Session UI. Gateway actions use dev_kit_node_gateway instead; fork-required tools depend on node-local context/permissions.',
            parameters: {
              toolName: { type: 'string', required: true, description: 'Target tool name from the node catalog.' },
              arguments: {
                type: 'object',
                additionalProperties: true,
                description: 'JSON arguments object matching the target tool parameter schema (default: {}).',
              },
              node: { type: 'string', description: 'Optional associated node id; defaults to the active node.' },
              timeoutMs: {
                type: 'number',
                description: 'Optional timeout in milliseconds (100-120000, default 30000).',
              },
            },
            output: {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  summary: { type: 'string', required: true, description: 'JSON proxy tool execution result.' },
                  content: {
                    type: 'json',
                    description: 'Ordered resolved text/image/file blocks returned by the remote tool.',
                  },
                },
              },
              render: (_args, value) => remoteToolOutputBlocks(value.summary, value.content),
            },
            execute: async (args, exec) => {
              const sessionId = exec.agent?.session?.id
              if (sessionId === undefined) throw new Error('dev_kit_node_call requires an active Session')
              const toolName = typeof args.toolName === 'string' ? args.toolName : ''
              if (toolName === '') throw new Error('dev_kit_node_call requires a target toolName')
              const node = typeof args.node === 'string' && args.node !== '' ? args.node : undefined
              const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined
              const result = await active.callNodeTool(String(sessionId), {
                toolName,
                arguments: args.arguments === undefined ? {} : args.arguments,
                ...(node === undefined ? {} : { nodeId: node }),
                ...(timeoutMs === undefined ? {} : { timeoutMs }),
                callId: String(exec.callId),
                signal: exec.signal,
                agent: exec.agent,
              })
              return remoteToolOutput(result)
            },
          }),
        ),
        ctx.tools.register(
          defineTool({
            name: NODE_GATEWAY_TOOL,
            host: 'independent',
            description:
              'Execute one action in a node gateway family on an associated node (default: this Session active node). Inspect dev_kit_node_tools first and pass the gateway family, action id, and action arguments of entries whose execution is "gateway" and remoteCallable is true. Gateway actions run on the target node through its registered gateway tool; unavailable, ambiguous, or non-remote-callable entries return stable errors without local fallback.',
            parameters: {
              gateway: { type: 'string', required: true, description: 'Gateway family id from the node catalog.' },
              action: { type: 'string', required: true, description: 'Action id within the gateway family.' },
              arguments: {
                type: 'object',
                additionalProperties: true,
                description: 'JSON arguments object matching the action parameter schema (default: {}).',
              },
              node: { type: 'string', description: 'Optional associated node id; defaults to the active node.' },
              timeoutMs: {
                type: 'number',
                description: 'Optional timeout in milliseconds (100-120000, default 30000).',
              },
            },
            output: {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  summary: { type: 'string', required: true, description: 'JSON gateway action execution result.' },
                  content: {
                    type: 'json',
                    description: 'Ordered resolved text/image/file blocks returned by the gateway action.',
                  },
                },
              },
              render: (_args, value) => remoteToolOutputBlocks(value.summary, value.content),
            },
            execute: async (args, exec) => {
              const sessionId = exec.agent?.session?.id
              if (sessionId === undefined) throw new Error('dev_kit_node_gateway requires an active Session')
              const gateway = typeof args.gateway === 'string' ? args.gateway : ''
              const action = typeof args.action === 'string' ? args.action : ''
              if (gateway === '' || action === '') {
                throw new Error('dev_kit_node_gateway requires gateway and action')
              }
              const node = typeof args.node === 'string' && args.node !== '' ? args.node : undefined
              const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined
              const result = await active.callNodeGateway(String(sessionId), {
                gateway,
                action,
                arguments: args.arguments === undefined ? {} : args.arguments,
                ...(node === undefined ? {} : { nodeId: node }),
                ...(timeoutMs === undefined ? {} : { timeoutMs }),
                callId: String(exec.callId),
                signal: exec.signal,
              })
              return remoteToolOutput(result)
            },
          }),
        ),
        ctx.tools.register(
          defineTool({
            name: FORK_SESSION_TOOL,
            host: 'independent',
            description:
              'Fork this Session to an associated DSH node at the latest completed turn (or an explicit event boundary). Requires the current workspace to be shared with the same shared id on the target node, and creates a new Session there using DSH native seeded-fork semantics.',
            parameters: {
              node: { type: 'string', required: true, description: 'Associated target node id.' },
              atSeq: { type: 'number', description: 'Optional inclusive source event seq.' },
            },
            output: {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: { summary: { type: 'string', required: true, description: 'JSON fork result.' } },
              },
              render: (_args, value) => [{ type: 'text', text: value.summary }],
            },
            execute: async (args, exec) => {
              const sessionId = exec.agent?.session?.id
              if (sessionId === undefined) throw new Error('fork_session requires an active Session')
              const node = typeof args.node === 'string' ? args.node : ''
              if (node === '') throw new Error('fork_session requires a target node')
              const atSeq = typeof args.atSeq === 'number' ? args.atSeq : undefined
              const result = await active.forkToNode(String(sessionId), node, atSeq)
              return { summary: JSON.stringify(result, null, 2) }
            },
          }),
        ),
      )
      const stopAttribution = ctx.on('tools/pre-execute', (exec, next) => {
        void active.attribute(exec).catch((error) => {
          warn(`tool attribution could not be recorded: ${error instanceof Error ? error.message : String(error)}`)
        })
        return next()
      })
      releases.push(() => {
        stopAttribution()
      })
      const interval = options.probeIntervalMs ?? NETWORK_PROBE_INTERVAL_MS
      if (interval > 0) {
        const refresh = (): void => {
          void active.refreshHealth().catch((error) => {
            warn(`peer health refresh failed: ${error instanceof Error ? error.message : String(error)}`)
          })
        }
        const timer = setInterval(refresh, interval)
        timer.unref?.()
        releases.push(() => clearInterval(timer))
        refresh()
      }
      release = async () => {
        for (let index = releases.length - 1; index >= 0; index -= 1) await releases[index]!()
      }
    } catch (error) {
      for (let index = releases.length - 1; index >= 0; index -= 1) void releases[index]!()
      throw error
    }
  }

  const startAndMount = async (): Promise<void> => {
    if (disposed || !enabled()) return
    if (service !== undefined) {
      mount()
      return
    }
    if (starting !== undefined) return starting
    const expected = generation
    starting = (async () => {
      await openWorkspaceShares().catch((error) => {
        ctx.logger?.warn?.(
          `dev-kit: workspace share store unavailable: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
      const backend = ctx.storage.backend.get(options.storageBackend)
      if (!backend.kv) return
      const unit = await backend.kv.open({
        name: 'dev_kit_network',
        version: NETWORK_STORE_SCHEMA_VERSION,
        tables: ['sessions', 'calls', 'forks', 'identity', 'gateway', 'trust'],
        hasGlobal: false,
        layout: 'per-record',
      })
      const nextStore = new NetworkStore(unit)
      try {
        await nextStore.load()
      } catch (error) {
        await unit.close().catch(() => undefined)
        throw error
      }
      if (nextStore.recovered) {
        warn(`network store recovered from a corrupted record: ${nextStore.recoveryReason ?? 'invalid record'}`)
      }
      if (disposed || generation !== expected || !enabled()) {
        await nextStore.close()
        return
      }
      let identity
      try {
        identity = await nextStore.ensureIdentity()
      } catch (error) {
        await nextStore.close()
        throw error
      }
      store = nextStore
      service = new NetworkService(ctx, {
        readConfig: options.readConfig,
        store: nextStore,
        identity,
        pluginVersion: NETWORK_PLUGIN_VERSION,
        workspaceShares,
        ...(options.organization === undefined ? {} : { organization: options.organization }),
        log: warn,
      })
      mount()
    })().finally(() => {
      starting = undefined
    })
    return starting
  }

  const clearRuntimeRetry = (active: ActiveNetworkRuntime): void => {
    if (active.retryTimer !== undefined) clearTimeout(active.retryTimer)
    active.retryTimer = undefined
  }

  const closeRuntime = async (): Promise<void> => {
    const current = runtime
    runtime = undefined
    if (current === undefined) return
    clearRuntimeRetry(current)
    const active = service
    active?.setExecDiagnosticsProvider(undefined)
    if (active !== undefined && active.currentEngine === current.engine) active.setEngine(undefined)
    await current.execBridge.close().catch(() => undefined)
    await current.engine.stop().catch(() => undefined)
  }

  const scheduleRuntimeRetry = (active: NetworkService, entry: ActiveNetworkRuntime): void => {
    if (entry.retryTimer !== undefined || runtime !== entry || disposed) return
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = undefined
      if (runtime !== entry || disposed) return
      void enqueue(async () => {
        if (runtime !== entry || disposed || service === undefined) return
        await startRuntime(service, entry)
      })
    }, runtimeRetryMs)
    entry.retryTimer.unref?.()
  }

  const startRuntime = async (active: NetworkService, entry: ActiveNetworkRuntime): Promise<void> => {
    if (entry.started) return
    if (disposed || runtime !== entry) return
    await active.refreshPresets(true).catch(() => undefined)
    try {
      await entry.engine.start()
    } catch (error) {
      warn(`network runtime could not start: ${error instanceof Error ? error.message : String(error)}`)
      scheduleRuntimeRetry(active, entry)
      return
    }
    if (runtime !== entry || disposed) {
      await entry.engine.stop().catch(() => undefined)
      return
    }
    clearRuntimeRetry(entry)
    entry.started = true
    await active.refreshAdvertise().catch(() => undefined)
    await entry.execBridge.sync().catch(() => undefined)
  }

  const ensureRuntime = async (active: NetworkService): Promise<void> => {
    const config = active.config
    const notes = active.configNotes
    if (disposed || !configReady(config, notes)) {
      await closeRuntime()
      await active.refreshHealth().catch(() => undefined)
      return
    }
    const key = JSON.stringify({
      nodeId: active.localNodeId,
      enabled: config.enabled,
      displayName: config.displayName,
      role: config.role,
      gatewayUrl: config.gatewayUrl,
      networkId: config.networkId,
      joinKey: config.joinKey,
      gatewayBindHost: config.gatewayBindHost,
      gatewayPort: config.gatewayPort,
      pendingApproval: config.pendingApproval,
    })
    if (runtime !== undefined && runtime.key !== key) await closeRuntime()
    if (runtime === undefined) {
      await active.refreshAdvertise().catch(() => undefined)
      const gateway =
        config.role === 'gateway'
          ? new GatewayServer({
              networkId: config.networkId,
              joinKey: config.joinKey,
              bindHost: config.gatewayBindHost,
              port: config.gatewayPort,
              pendingApproval: config.pendingApproval,
              identity: active.localIdentity,
              store: store!,
              log: (message) => warn(message),
              onMembersChanged: () => {
                active.notifyPeersChanged()
              },
            })
          : undefined
      let execBridge: NetworkExecBridge | undefined
      const engine = new PeerEngine({
        config,
        identity: active.localIdentity,
        store: store!,
        pluginVersion: NETWORK_PLUGIN_VERSION,
        ...(gateway === undefined ? {} : { gateway }),
        getWorkspaces: () => active.sharedWorkspaces(),
        getPresets: () => active.sharedPresetAds(),
        getToolCatalogSummary: () => active.cachedLocalCatalogSummary(),
        onRpcStream: (peerNodeId, stream) => active.handleRpcStream(peerNodeId, stream),
        onExecStream: (peerNodeId, stream) => execBridge?.handleExecStream(peerNodeId, stream) ?? false,
        onPeersChanged: () => {
          active.notifyPeersChanged()
        },
        log: (message) => warn(message),
      })
      active.setEngine(engine)
      execBridge = new NetworkExecBridge(ctx, active, options.nativeExec)
      active.setExecDiagnosticsProvider(() => execBridge.diagnostics())
      const entry: ActiveNetworkRuntime = {
        key,
        engine,
        execBridge,
        retryTimer: undefined,
        started: false,
      }
      runtime = entry
      await startRuntime(active, entry)
      return
    }
    await active.refreshAdvertise().catch(() => undefined)
    await runtime.execBridge.sync().catch(() => undefined)
    if (!runtime.started) await startRuntime(active, runtime)
  }

  const stop = async (): Promise<void> => {
    generation += 1
    await starting?.catch(() => undefined)
    await closeRuntime()
    await unmount()
    await closeStore()
  }

  const reconcile = (): Promise<void> =>
    enqueue(async () => {
      if (enabled()) {
        await startAndMount()
        if (service !== undefined) await ensureRuntime(service)
      } else await stop()
    })

  await reconcile()
  const stopVolatile = ctx.on('loader/volatile-update', (paths) => {
    if (!paths.some((path) => path[0] === 'network')) return
    void reconcile().catch(() => undefined)
  })
  return async () => {
    disposed = true
    stopVolatile()
    await enqueue(async () => {
      await stop()
    })
    releaseWorkspaceShares?.()
    releaseWorkspaceShares = undefined
    const shares = workspaceShares
    workspaceShares = undefined
    await shares?.close()
  }
}
