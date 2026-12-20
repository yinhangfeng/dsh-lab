import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-storage'
import { admissionFor } from '../admission.js'
import { NetworkService } from './service.js'
import { NetworkStore } from './store.js'
import { NetworkExecBridge, type NativeExecBridgeDeps } from './native-exec.js'
import {
  networkDirectoryRoute,
  networkForkRoute,
  networkHealthRoute,
  networkRpcRoute,
  networkStateRoute,
} from './routes.js'
import {
  NETWORK_DIRECTORY_ROUTE,
  NETWORK_FORK_ROUTE,
  NETWORK_HEALTH_ROUTE,
  NETWORK_RPC_ROUTE,
  NETWORK_STATE_ROUTE,
  type NetworkConfig,
} from './types.js'

export const SWITCH_MACHINE_TOOL = 'switch_machine'
export const FORK_SESSION_TOOL = 'fork_session'
export const NETWORK_PROBE_INTERVAL_MS = 5_000

export interface NetworkIntegrationOptions {
  readConfig: () => NetworkConfig | undefined
  storageBackend: string
  probeIntervalMs?: number
  nativeExec?: NativeExecBridgeDeps
}

/**
 * Mount the LAN node network: Session node selection, attribution and peer probes.
 * Disabled configuration touches neither storage nor routes. Enabling opens the owned
 * KV, mounts routes/tool/timer, and disabling drains all of them before closing it.
 * Tool-call execution proxy and cross-node fork build on this layer.
 */
export async function integrateNetwork(ctx: Context, options: NetworkIntegrationOptions): Promise<() => Promise<void>> {
  const connection = admissionFor(ctx)
  let store: NetworkStore | undefined
  let service: NetworkService | undefined
  let execBridge: NetworkExecBridge | undefined
  let release: (() => Promise<void>) | undefined
  let starting: Promise<void> | undefined
  let disposed = false
  let generation = 0

  const enabled = (): boolean => options.readConfig()?.enabled === true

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
      releases.push(
        ctx.webServer.register({
          kind: 'exact',
          path: NETWORK_STATE_ROUTE,
          auth: 'anonymous',
          handler: networkStateRoute(connection, active),
        }),
        ctx.webServer.register({
          kind: 'exact',
          path: NETWORK_HEALTH_ROUTE,
          auth: 'anonymous',
          handler: networkHealthRoute(connection, active),
        }),
        ctx.webServer.register({
          kind: 'exact',
          path: NETWORK_DIRECTORY_ROUTE,
          auth: 'anonymous',
          handler: networkDirectoryRoute(connection, active),
        }),
        ctx.webServer.register({
          kind: 'exact',
          path: NETWORK_RPC_ROUTE,
          auth: 'anonymous',
          handler: networkRpcRoute(connection, active),
        }),
        ctx.webServer.register({
          kind: 'exact',
          path: NETWORK_FORK_ROUTE,
          auth: 'anonymous',
          handler: networkForkRoute(connection, active),
        }),
        ctx.tools.register(
          defineTool({
            name: SWITCH_MACHINE_TOOL,
            description:
              'Switch this Session to another associated DSH node. Only available while the user has selected automatic node mode; fixed mode rejects the call. Subsequent steps then use the target node, while earlier steps and history stay on their original nodes.',
            parameters: {
              node: { type: 'string', required: true, description: 'Configured node id to switch to.' },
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
              return { summary: JSON.stringify(view, null, 2) }
            },
          }),
        ),
        ctx.tools.register(
          defineTool({
            name: FORK_SESSION_TOOL,
            description:
              'Fork this Session to an associated DSH node at the latest completed turn (or an explicit event boundary). Requires an explicit workspace mapping to the target node and creates a new Session on that node using DSH native seeded-fork semantics.',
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
      const bridge = new NetworkExecBridge(ctx, active, options.nativeExec)
      execBridge = bridge
      releases.push(async () => {
        if (execBridge === bridge) execBridge = undefined
        await bridge.close()
      })
      void bridge.sync()
      const stopAttribution = ctx.on('tools/pre-execute', (exec, next) => {
        // Record attribution before dispatch without delaying the tool pipeline.
        void active.attribute(exec).catch(() => undefined)
        return next()
      })
      releases.push(() => {
        stopAttribution()
      })
      const interval = options.probeIntervalMs ?? NETWORK_PROBE_INTERVAL_MS
      if (interval > 0) {
        const timer = setInterval(() => {
          void active.refreshHealth().catch(() => undefined)
        }, interval)
        timer.unref?.()
        releases.push(() => clearInterval(timer))
        void active.refreshHealth().catch(() => undefined)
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
      const backend = ctx.storage.backend.get(options.storageBackend)
      if (!backend.kv) return
      const unit = await backend.kv.open({
        name: 'dev_kit_network',
        version: 1,
        tables: ['sessions', 'calls'],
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
      if (disposed || generation !== expected || !enabled()) {
        await nextStore.close()
        return
      }
      store = nextStore
      service = new NetworkService(ctx, { readConfig: options.readConfig, store: nextStore })
      mount()
    })().finally(() => {
      starting = undefined
    })
    return starting
  }

  const stop = async (): Promise<void> => {
    generation += 1
    await starting?.catch(() => undefined)
    await unmount()
    await closeStore()
  }

  const reconcile = async (): Promise<void> => {
    if (enabled()) {
      await startAndMount()
      await execBridge?.sync()
    } else await stop()
  }

  await reconcile()
  const stopVolatile = ctx.on('loader/volatile-update', (paths) => {
    if (!paths.some((path) => path[0] === 'network')) return
    void reconcile().catch(() => undefined)
  })
  return async () => {
    disposed = true
    stopVolatile()
    await stop()
  }
}
