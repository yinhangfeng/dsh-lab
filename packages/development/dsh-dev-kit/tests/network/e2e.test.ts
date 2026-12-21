import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { RequestAdmission } from '../../src/admission.js'
import {
  networkDirectoryHandler,
  networkForkRoute,
  networkHealthHandler,
  networkRpcHandler,
  networkStateRoute,
} from '../../src/network/routes.js'
import { NetworkService, type WorkspaceRegistryEntry } from '../../src/network/service.js'
import type { WorkspaceShareProvider } from '../../src/network/workspace-shares.js'
import {
  NETWORK_DIRECTORY_ROUTE,
  NETWORK_FORK_ROUTE,
  NETWORK_HEALTH_ROUTE,
  NETWORK_RPC_ROUTE,
  NETWORK_STATE_ROUTE,
  type NetworkConfig,
} from '../../src/network/types.js'

/**
 * Two real NetworkService instances talking over real loopback HTTP: node A discovers
 * node B through /health, switches to it, forks a Session via the peer RPC route, and
 * a retried fork stays idempotent. This is the contract the unit tests mock away.
 */

const peerAdmission: RequestAdmission = {
  admit: () => ({ rejection: 401 }),
}

function memoryStore() {
  const sessions = new Map<string, { mode: 'auto' | 'fixed'; activeNode: string; updatedAt: number }>()
  const calls: Array<Record<string, unknown>> = []
  return {
    getSession: (sessionId: string) => sessions.get(sessionId),
    setSession: async (sessionId: string, state: { mode: 'auto' | 'fixed'; activeNode: string; updatedAt: number }) => {
      sessions.set(sessionId, state)
      return state
    },
    recordCall: async (entry: Record<string, unknown>) => {
      calls.push(entry)
      return entry
    },
    listCalls: (sessionId: string) => calls.filter((call) => call.sessionId === sessionId),
    getForkImport: () => undefined,
    recordForkImport: async (record: unknown) => record,
    removeForkImport: async () => {},
    listSourceForks: () => [],
    recordSourceFork: async (record: unknown) => record,
  }
}

function shareProvider(entries: Record<string, string>): WorkspaceShareProvider {
  const records = Object.entries(entries).map(([workspaceId, sharedId]) => ({ workspaceId, sharedId }))
  return {
    list: () => records,
    sharedIdFor: (workspaceId) => entries[workspaceId],
    hasSharedId: (sharedId, exceptWorkspaceId) =>
      records.some((record) => record.sharedId === sharedId && record.workspaceId !== exceptWorkspaceId),
    subscribe: () => () => {},
  }
}

function nodeContext(options: {
  workspaces: WorkspaceRegistryEntry[]
  cwd: string
  agents?: unknown
  sessionQuery?: unknown
}) {
  const registry = { list: () => options.workspaces }
  return {
    get: (name: string) => (name === 'workspaceRegistry' ? registry : undefined),
    workspaceRegistry: registry,
    sessions: { get: () => ({ header: { cwd: options.cwd } }) },
    sessionQuery: options.sessionQuery,
    agents: options.agents,
    tools: { getAll: () => [{ name: 'bash', description: 'shell', parameters: { type: 'object' } }] },
  } as unknown as Context
}

const roots: string[] = []
let server: Server | undefined

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  server = undefined
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('two-node network flow over real HTTP', () => {
  it('discovers, switches, forks, retries idempotently and releases the imported Session', async () => {
    const rootA = await mkdtemp(join(tmpdir(), 'dev-kit-net-a-'))
    const rootB = await mkdtemp(join(tmpdir(), 'dev-kit-net-b-'))
    roots.push(rootA, rootB)

    const events = [
      { seq: 0, type: 'turn/start', time: 1, data: {} },
      { seq: 1, type: 'turn/end', time: 2, data: {} },
    ] as never[]
    const created: Array<{ sessionId: string; meta: { cwd: string }; inheritedEventCount: number; seed: unknown[] }> =
      []
    const dispose = vi.fn(async () => {})
    const bCtx = nodeContext({
      workspaces: [{ id: 'ws-b', path: rootB, title: 'dsh-lab' }],
      cwd: rootB,
      agents: {
        create: vi.fn(async (options: (typeof created)[number]) => {
          created.push(options)
          return { agent: { session: { id: 'child-session' } }, dispose }
        }),
      },
    })
    const configB: NetworkConfig = {
      enabled: true,
      nodeId: 'mac',
      displayName: 'MacBook Pro',
      token: '0123456789abcdef0123456789abcdef',
      advertiseUrl: '',
      hubUrl: '',
      bindHost: '0.0.0.0',
      port: 39871,
      peers: [],
    }
    const serviceB = new NetworkService(bCtx, {
      readConfig: () => configB,
      store: memoryStore() as never,
      workspaceShares: shareProvider({ 'ws-b': 'dsh-lab' }),
    })

    server = createServer((request, response) => {
      const path = new URL(request.url ?? '/', 'http://node-b.invalid').pathname
      const handler =
        path === NETWORK_HEALTH_ROUTE
          ? networkHealthHandler(serviceB)
          : path === NETWORK_DIRECTORY_ROUTE
            ? networkDirectoryHandler(serviceB)
            : path === NETWORK_RPC_ROUTE
              ? networkRpcHandler(serviceB)
              : path === NETWORK_FORK_ROUTE
                ? networkForkRoute(peerAdmission, serviceB)
                : path === NETWORK_STATE_ROUTE
                  ? networkStateRoute(peerAdmission, serviceB)
                  : undefined
      if (!handler) {
        response.writeHead(404)
        response.end()
        return
      }
      void handler(request, response)
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('test server did not bind')
    const baseB = `http://127.0.0.1:${address.port}`

    // Unauthenticated peer calls are rejected by the real route.
    expect((await fetch(`${baseB}${NETWORK_HEALTH_ROUTE}`)).status).toBe(401)

    const configA: NetworkConfig = {
      enabled: true,
      nodeId: 'win11',
      displayName: 'Win11 WSL',
      token: '0123456789abcdef0123456789abcdef',
      advertiseUrl: '',
      hubUrl: baseB,
      bindHost: '0.0.0.0',
      port: 39872,
      peers: [{ url: baseB }],
    }
    const serviceA = new NetworkService(
      nodeContext({
        workspaces: [{ id: 'ws-a', path: rootA, title: 'dsh-lab', sessionIds: ['s1'] }],
        cwd: rootA,
        sessionQuery: { readSession: async () => ({ events, session: { agentPreset: 'coding' } }) },
      }),
      {
        readConfig: () => configA,
        store: memoryStore() as never,
        workspaceShares: shareProvider({ 'ws-a': 'dsh-lab' }),
      },
    )

    const nodes = await serviceA.refreshHealth()
    expect(nodes.map((node) => [node.id, node.status])).toEqual([
      ['win11', 'self'],
      ['mac', 'online'],
    ])

    await serviceA.setSelection('s1', { mode: 'auto' })
    const switched = await serviceA.switchByAgent('s1', 'mac')
    expect(switched).toMatchObject({ activeNode: 'mac', targetCwd: rootB, workspaceLinked: true })

    const forked = await serviceA.forkToNode('s1', 'mac')
    expect(forked).toEqual({
      targetNode: 'mac',
      targetSessionId: 'child-session',
      cwd: rootB,
      atSeq: 1,
    })
    expect(created).toHaveLength(1)
    expect(created[0]).toMatchObject({
      meta: { cwd: rootB, isSeeded: true, agentPreset: 'coding' },
      inheritedEventCount: 2,
    })
    expect(created[0]!.seed).toHaveLength(3)

    // Retrying the same fork over HTTP returns the same Session and does not create a duplicate.
    const retried = await serviceA.forkToNode('s1', 'mac')
    expect(retried).toEqual(forked)
    expect(created).toHaveLength(1)

    await serviceB.releaseForkSession('child-session')
    expect(dispose).toHaveBeenCalledOnce()
    await serviceA.dispose()
    await serviceB.dispose()
  })
})
