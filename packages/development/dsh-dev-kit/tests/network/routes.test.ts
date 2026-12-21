import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { RequestAdmission } from '../../src/admission.js'
import {
  networkDirectoryRoute,
  networkForkRoute,
  networkHealthRoute,
  networkRpcRoute,
  networkStateRoute,
} from '../../src/network/routes.js'
import { NetworkError, NetworkService } from '../../src/network/service.js'
import {
  NETWORK_DIRECTORY_ROUTE,
  NETWORK_FORK_ROUTE,
  NETWORK_HEALTH_ROUTE,
  NETWORK_RPC_ROUTE,
  NETWORK_STATE_ROUTE,
  type NetworkConfig,
  type NetworkSessionState,
  type ToolAttribution,
} from '../../src/network/types.js'

const config: NetworkConfig = {
  enabled: true,
  nodeId: 'win11',
  displayName: 'Win11 WSL',
  token: 'secret',
  advertiseUrl: '',
  hubUrl: '',
  peers: [],
}

const admission: RequestAdmission = {
  admit(request) {
    return request.headers['x-owner'] === '1' ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 }
  },
}

function memoryStore() {
  const sessions = new Map<string, NetworkSessionState>()
  const calls: ToolAttribution[] = []
  return {
    getSession: (sessionId: string) => sessions.get(sessionId),
    setSession: async (sessionId: string, state: NetworkSessionState) => {
      sessions.set(sessionId, state)
      return state
    },
    recordCall: async (entry: ToolAttribution) => {
      calls.push(entry)
      return entry
    },
    listCalls: (sessionId: string) => calls.filter((call) => call.sessionId === sessionId),
  }
}

function ctx(): Context {
  return {
    sessions: { get: () => ({ header: { cwd: '/work' } }) },
    tools: {
      getAll: () => [{ name: 'bash', description: 'shell', parameters: { type: 'object' } }],
    },
  } as unknown as Context
}

let server: Server | undefined

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  server = undefined
})

async function start(tools: Context = ctx()): Promise<{ base: string; service: NetworkService }> {
  const service = new NetworkService(tools, { readConfig: () => config, store: memoryStore() as never })
  server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://route.invalid').pathname
    const handler =
      path === NETWORK_STATE_ROUTE
        ? networkStateRoute(admission, service)
        : path === NETWORK_HEALTH_ROUTE
          ? networkHealthRoute(admission, service)
          : path === NETWORK_RPC_ROUTE
            ? networkRpcRoute(admission, service)
            : path === NETWORK_FORK_ROUTE
              ? networkForkRoute(admission, service)
              : path === NETWORK_DIRECTORY_ROUTE
                ? networkDirectoryRoute(admission, service)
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
  return { base: `http://127.0.0.1:${address.port}`, service }
}

const owner = { 'x-owner': '1' }

describe('network routes', () => {
  it('requires owner admission for Session state and round-trips a selection', async () => {
    const { base } = await start()
    const denied = await fetch(`${base}${NETWORK_STATE_ROUTE}?sessionId=s1`)
    expect(denied.status).toBe(401)

    const initial = await fetch(`${base}${NETWORK_STATE_ROUTE}?sessionId=s1`, { headers: owner })
    expect(initial.status).toBe(200)
    await expect(initial.json()).resolves.toMatchObject({
      sessionId: 's1',
      mode: 'fixed',
      activeNode: 'win11',
      localCwd: '/work',
      calls: [],
    })

    const saved = await fetch(`${base}${NETWORK_STATE_ROUTE}`, {
      method: 'POST',
      headers: { ...owner, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', mode: 'auto' }),
    })
    expect(saved.status).toBe(200)
    await expect(saved.json()).resolves.toMatchObject({ sessionId: 's1', mode: 'auto', activeNode: 'win11' })

    const invalid = await fetch(`${base}${NETWORK_STATE_ROUTE}`, {
      method: 'POST',
      headers: { ...owner, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', mode: 'auto', extra: true }),
    })
    expect(invalid.status).toBe(400)
    await expect(invalid.json()).resolves.toEqual({ error: 'invalid-request' })
  })

  it('checks the shared token for peer health and RPC', async () => {
    const { base } = await start()
    expect((await fetch(`${base}${NETWORK_HEALTH_ROUTE}`)).status).toBe(401)
    expect((await fetch(`${base}${NETWORK_HEALTH_ROUTE}`, { headers: { Authorization: 'Bearer wrong' } })).status).toBe(
      401,
    )
    const health = await fetch(`${base}${NETWORK_HEALTH_ROUTE}`, {
      headers: { Authorization: 'Bearer secret' },
    })
    expect(health.status).toBe(200)
    await expect(health.json()).resolves.toEqual({
      schemaVersion: 1,
      ok: true,
      nodeId: 'win11',
      displayName: 'Win11 WSL',
      workspaces: [],
    })
  })

  it('answers ping/catalog and reports execution as not implemented yet', async () => {
    const { base } = await start()
    const rpc = async (body: unknown) =>
      fetch(`${base}${NETWORK_RPC_ROUTE}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

    const ping = await rpc({ method: 'ping' })
    expect(ping.status).toBe(200)
    await expect(ping.json()).resolves.toMatchObject({ ok: true, result: { nodeId: 'win11' } })

    const catalog = await rpc({ method: 'tools.catalog' })
    await expect(catalog.json()).resolves.toEqual({
      ok: true,
      result: [{ name: 'bash', description: 'shell', parameters: { type: 'object' } }],
    })

    const execute = await rpc({ method: 'tools.execute', toolName: 'bash', arguments: {}, cwd: null })
    expect(execute.status).toBe(501)
    await expect(execute.json()).resolves.toEqual({ ok: false, error: 'not-implemented' })

    expect((await rpc({ method: 'unknown' })).status).toBe(400)
    expect(
      (
        await fetch(`${base}${NETWORK_RPC_ROUTE}`, {
          method: 'POST',
          headers: { Authorization: 'Bearer secret' },
          body: JSON.stringify({ method: 'ping' }),
        })
      ).status,
    ).toBe(400)
  })

  it('gates the hub directory on the shared token and serves this node plus known peers', async () => {
    const { base } = await start()
    expect((await fetch(`${base}${NETWORK_DIRECTORY_ROUTE}`)).status).toBe(401)
    expect(
      (await fetch(`${base}${NETWORK_DIRECTORY_ROUTE}`, { headers: { Authorization: 'Bearer wrong' } })).status,
    ).toBe(401)
    expect((await fetch(`${base}${NETWORK_DIRECTORY_ROUTE}`, { headers: owner })).status).toBe(200)
    const directory = await fetch(`${base}${NETWORK_DIRECTORY_ROUTE}`, {
      headers: { Authorization: 'Bearer secret' },
    })
    expect(directory.status).toBe(200)
    await expect(directory.json()).resolves.toEqual({
      schemaVersion: 1,
      nodeId: 'win11',
      displayName: 'Win11 WSL',
      advertiseUrl: '',
      peers: [],
    })
    const post = await fetch(`${base}${NETWORK_DIRECTORY_ROUTE}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret' },
    })
    expect(post.status).toBe(405)
  })

  it('lets only the owner call the fork route and maps errors to 400/405/503', async () => {
    const { base } = await start()
    const post = (headers: Record<string, string>, body: unknown, method = 'POST') =>
      fetch(`${base}${NETWORK_FORK_ROUTE}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
      })
    expect((await post({}, { sessionId: 's1', targetNode: 'mac' })).status).toBe(401)
    expect((await post({ Authorization: 'Bearer secret' }, { sessionId: 's1', targetNode: 'mac' })).status).toBe(401)
    expect((await post(owner, undefined, 'GET')).status).toBe(405)
    const invalid = await post(owner, { sessionId: 's1', targetNode: 'mac', extra: true })
    expect(invalid.status).toBe(400)
    await expect(invalid.json()).resolves.toEqual({ error: 'invalid-request' })
    // Without a shared workspace the valid request is a domain conflict (409), while
    // malformed requests above already mapped to 400 instead of a blanket 409.
    const unshared = await post(owner, { sessionId: 's1', targetNode: 'mac' })
    expect(unshared.status).toBe(409)
    await expect(unshared.json()).resolves.toEqual({ error: 'workspace-share-missing' })
    const malformedJson = await fetch(`${base}${NETWORK_FORK_ROUTE}`, {
      method: 'POST',
      headers: { ...owner, 'Content-Type': 'application/json' },
      body: '{',
    })
    expect(malformedJson.status).toBe(400)
  })

  it('maps service unavailability on the fork route to 503', async () => {
    const fake = {
      forkToNode: async () => {
        throw new NetworkError('unavailable')
      },
    }
    server = createServer((request, response) => {
      void networkForkRoute(admission, fake as unknown as NetworkService)(request, response)
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('test server did not bind')
    const response = await fetch(`http://127.0.0.1:${address.port}${NETWORK_FORK_ROUTE}`, {
      method: 'POST',
      headers: { ...owner, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', targetNode: 'mac' }),
    })
    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({ error: 'unavailable' })
  })
})
