import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { integrateNetwork, NODE_TOOLS_TOOL } from '../../src/network/index.js'
import {
  NETWORK_DIAGNOSTICS_ROUTE,
  NETWORK_GATEWAY_MEMBERS_ROUTE,
  NETWORK_STATE_ROUTE,
  NETWORK_WORKSPACES_ROUTE,
  type NetworkConfig,
} from '../../src/network/types.js'

/**
 * In-process integration flow, not the browser E2E suite: two `integrateNetwork` mounts
 * with their own host contexts, one embedded gateway and one member, driven only through
 * the owner HTTP routes and agent tools the plugin actually registers. The real page
 * flow lives in scripts/e2e-preview.mjs.
 */

type Route = { handler: (request: unknown, response: unknown) => Promise<void> }

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close(() => reject(new Error('no port')))
        return
      }
      const port = address.port
      server.close(() => resolve(port))
    })
  })
}

function hostNode(options: { cwd: string; workspaceIds: string[] }) {
  const records = new Map<string, unknown>()
  const routes = new Map<string, Route>()
  const tools = new Map<string, unknown>()
  const warnings: string[] = []
  let closes = 0
  const registry = {
    list: () => options.workspaceIds.map((id) => ({ id, path: options.cwd, title: 'dsh-lab' })),
  }
  const ctx = {
    on: () => () => {},
    effect: (create: () => () => void) => create(),
    webServer: {
      register: (definition: { path: string; handler: Route['handler'] }) => {
        routes.set(definition.path, definition)
        return () => {
          routes.delete(definition.path)
        }
      },
    },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    logger: { warn: (message: string) => warnings.push(message) },
    get: (name: string) => (name === 'workspaceRegistry' ? registry : undefined),
    workspaceRegistry: registry,
    sessions: { get: () => ({ header: { cwd: options.cwd } }) },
    tools: {
      register: (definition: { name: string }) => {
        tools.set(definition.name, definition)
        return () => {
          tools.delete(definition.name)
        }
      },
      getAll: () => [],
    },
    storage: {
      backend: {
        get: () => ({
          kv: {
            open: async (descriptor: { tables: string[] }) => {
              const tables: Record<string, Record<string, unknown>> = {}
              for (const table of descriptor.tables) {
                const rows: Record<string, unknown> = {}
                for (const [compound, value] of records) {
                  const [name, key] = compound.split('\u0000') as [string, string]
                  if (name === table) rows[key!] = value
                }
                if (Object.keys(rows).length > 0) tables[table] = rows
              }
              return {
                loadAll: async () => ({ tables }),
                putRecord: async (table: string, key: string, value: unknown) => {
                  records.set(`${table}\u0000${key}`, structuredClone(value))
                },
                close: async () => {
                  closes += 1
                },
              }
            },
          },
        }),
      },
    },
  } as unknown as Context
  return { ctx, routes, tools, warnings, closes: () => closes }
}

function call(
  route: Route,
  options: { method?: string; url?: string; body?: unknown } = {},
): Promise<{ status: number; body: Record<string, unknown> | undefined }> {
  const payload = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body))
  const request = {
    method: options.method ?? 'GET',
    url: options.url ?? '',
    headers:
      payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(payload.length) },
    ...(payload === undefined
      ? {}
      : {
          async *[Symbol.asyncIterator]() {
            yield payload
          },
        }),
    destroy() {},
  }
  return new Promise((resolve) => {
    const response = {
      status: 0,
      setHeader() {},
      writeHead(status: number) {
        this.status = status
        return this
      },
      end(body?: string | Buffer) {
        resolve({ status: this.status, body: body ? JSON.parse(String(body)) : undefined })
      },
    }
    void route.handler(request, response)
  })
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
})

describe('plugin-mounted two-node network (in-process integration)', () => {
  it('mounts both plugins and serves state, diagnostics and remote tool catalogs over the real gateway', async () => {
    const rootA = await mkdtemp(join(tmpdir(), 'dev-kit-plugin-a-'))
    const rootB = await mkdtemp(join(tmpdir(), 'dev-kit-plugin-b-'))
    cleanups.push(() => rm(rootA, { recursive: true, force: true }))
    cleanups.push(() => rm(rootB, { recursive: true, force: true }))
    const port = await freePort()

    const configA: NetworkConfig = {
      enabled: true,
      displayName: 'Workstation WSL',
      description: '',
      role: 'gateway',
      gatewayUrl: '',
      networkId: 'c'.repeat(32),
      joinKey: 'C'.repeat(43),
      gatewayBindHost: '127.0.0.1',
      gatewayPort: port,
      pendingApproval: false,
    }
    const configB: NetworkConfig = {
      ...configA,
      displayName: 'MacBook Pro',
      description: '',
      role: 'member',
      gatewayUrl: `http://127.0.0.1:${port}`,
    }

    const hostA = hostNode({ cwd: rootA, workspaceIds: ['ws-a'] })
    const hostB = hostNode({ cwd: rootB, workspaceIds: ['ws-b'] })
    const disposeA = await integrateNetwork(hostA.ctx, {
      readConfig: () => configA,
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    const disposeB = await integrateNetwork(hostB.ctx, {
      readConfig: () => configB,
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    cleanups.push(disposeB, disposeA)

    expect(hostA.routes.size).toBe(11)
    expect(hostB.routes.size).toBe(11)
    expect(hostA.tools.size).toBe(6)
    expect(hostB.tools.size).toBe(6)

    const stateA = hostA.routes.get(NETWORK_STATE_ROUTE)!
    const stateB = hostB.routes.get(NETWORK_STATE_ROUTE)!
    await vi.waitFor(
      async () => {
        const left = await call(stateA, { url: `${NETWORK_STATE_ROUTE}?sessionId=s1` })
        expect(left.status).toBe(200)
        const nodes = left.body?.nodes as Array<{ name: string; status: string; compatible: boolean }>
        expect(nodes.find((node) => node.name === 'MacBook Pro')).toMatchObject({
          status: 'online',
          compatible: true,
        })
        const right = await call(stateB, { url: `${NETWORK_STATE_ROUTE}?sessionId=s2` })
        expect(right.status).toBe(200)
        const peers = right.body?.nodes as Array<{ name: string; status: string }>
        expect(peers.find((node) => node.name === 'Workstation WSL')).toMatchObject({ status: 'online' })
      },
      { timeout: 25_000, interval: 100 },
    )

    expect((await call(stateA, { url: NETWORK_STATE_ROUTE })).status).toBe(400)
    const switched = await call(stateA, {
      method: 'POST',
      url: NETWORK_STATE_ROUTE,
      body: { sessionId: 's1', mode: 'auto' },
    })
    expect(switched.status).toBe(200)
    expect(switched.body).toMatchObject({ mode: 'auto' })

    const diagnostics = await call(hostA.routes.get(NETWORK_DIAGNOSTICS_ROUTE)!)
    expect(diagnostics.status).toBe(200)
    expect(diagnostics.body).toMatchObject({
      enabled: true,
      role: 'gateway',
      client: { state: 'authorized' },
      gateway: { running: true },
      transport: expect.any(Object),
      execHost: expect.any(Object),
    })
    expect((await call(hostA.routes.get(NETWORK_DIAGNOSTICS_ROUTE)!, { method: 'POST' })).status).toBe(405)

    const shares = await call(hostA.routes.get(NETWORK_WORKSPACES_ROUTE)!)
    expect(shares.status).toBe(200)
    expect(shares.body).toMatchObject({ networkEnabled: true })

    const nodeTools = hostA.tools.get(NODE_TOOLS_TOOL) as {
      execute: (args: unknown, exec: unknown) => Promise<{ summary: string }>
    }
    const peerId = (await call(stateA, { url: `${NETWORK_STATE_ROUTE}?sessionId=s1` })).body?.nodes
    const remote = (peerId as Array<{ id: string; name: string }>).find((node) => node.name === 'MacBook Pro')!
    const brief = JSON.parse(
      (
        await nodeTools.execute(
          { node: remote.id },
          { agent: { session: { id: 's1' } }, callId: 'c1', signal: new AbortController().signal },
        )
      ).summary,
    ) as { nodeId: string; preset: { status: string }; tools: unknown[] }
    expect(brief.nodeId).toBe(remote.id)
    expect(brief.preset.status).toBe('none')
    expect(brief.tools).toEqual([])

    await disposeB()
    await disposeA()
    expect(hostB.routes.size).toBe(0)
    expect(hostA.routes.size).toBe(0)
    expect(hostA.tools.size).toBe(0)
  })
  it('holds a joining member for owner approval through the members route', async () => {
    const rootA = await mkdtemp(join(tmpdir(), 'dev-kit-approve-a-'))
    const rootB = await mkdtemp(join(tmpdir(), 'dev-kit-approve-b-'))
    cleanups.push(() => rm(rootA, { recursive: true, force: true }))
    cleanups.push(() => rm(rootB, { recursive: true, force: true }))
    const port = await freePort()

    const configA: NetworkConfig = {
      enabled: true,
      displayName: 'Workstation WSL',
      description: '',
      role: 'gateway',
      gatewayUrl: '',
      networkId: 'd'.repeat(32),
      joinKey: 'D'.repeat(43),
      gatewayBindHost: '127.0.0.1',
      gatewayPort: port,
      pendingApproval: true,
    }
    const configB: NetworkConfig = {
      ...configA,
      displayName: 'MacBook Pro',
      description: '',
      role: 'member',
      gatewayUrl: `http://127.0.0.1:${port}`,
    }
    const hostA = hostNode({ cwd: rootA, workspaceIds: ['ws-a'] })
    const hostB = hostNode({ cwd: rootB, workspaceIds: ['ws-b'] })
    const disposeA = await integrateNetwork(hostA.ctx, {
      readConfig: () => configA,
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    const disposeB = await integrateNetwork(hostB.ctx, {
      readConfig: () => configB,
      storageBackend: 'json',
      probeIntervalMs: 0,
    })
    cleanups.push(disposeB, disposeA)

    const stateA = hostA.routes.get(NETWORK_STATE_ROUTE)!
    const membersRoute = hostA.routes.get(NETWORK_GATEWAY_MEMBERS_ROUTE)!
    const pending = await vi.waitFor(
      async () => {
        const diagnostics = await call(hostA.routes.get(NETWORK_DIAGNOSTICS_ROUTE)!)
        const gateway = diagnostics.body?.gateway as { members: Array<{ nodeId: string; state: string }> }
        const member = gateway.members.find((entry) => entry.state !== 'authorized')
        expect(member).toBeDefined()
        return member!
      },
      { timeout: 25_000, interval: 100 },
    )
    const before = await call(stateA, { url: `${NETWORK_STATE_ROUTE}?sessionId=s1` })
    expect(((before.body?.nodes ?? []) as Array<{ status: string }>).map((node) => node.status)).not.toContain('online')

    expect(
      (await call(membersRoute, { method: 'POST', body: { action: 'pause', nodeId: pending.nodeId } })).status,
    ).toBe(200)
    const approved = await call(membersRoute, {
      method: 'POST',
      body: { action: 'approve', nodeId: pending.nodeId },
    })
    expect(approved.status).toBe(200)
    expect(((approved.body?.members ?? []) as Array<{ state: string }>).map((member) => member.state)).toContain(
      'authorized',
    )

    await vi.waitFor(
      async () => {
        const state = await call(stateA, { url: `${NETWORK_STATE_ROUTE}?sessionId=s1` })
        const nodes = state.body?.nodes as Array<{ name: string; status: string }>
        expect(nodes.find((node) => node.name === 'MacBook Pro')).toMatchObject({ status: 'online' })
      },
      { timeout: 25_000, interval: 100 },
    )
  })
})
