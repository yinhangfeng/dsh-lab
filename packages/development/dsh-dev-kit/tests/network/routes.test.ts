import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { RequestAdmission } from '../../src/admission.js'
import {
  networkDiagnosticsRoute,
  networkDirectoryHandler,
  networkEventsRoute,
  networkForkRoute,
  networkHealthHandler,
  networkRpcHandler,
  networkStateRoute,
} from '../../src/network/routes.js'
import { NetworkError, NetworkService } from '../../src/network/service.js'
import {
  NETWORK_DIAGNOSTICS_ROUTE,
  NETWORK_DIRECTORY_ROUTE,
  NETWORK_EVENTS_ROUTE,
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
  token: '0123456789abcdef0123456789abcdef',
  advertiseUrl: '',
  hubUrl: '',
  bindHost: '0.0.0.0',
  port: 39871,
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
    getForkImport: () => undefined,
    recordForkImport: async (record: unknown) => record,
    removeForkImport: async () => {},
    listSourceForks: () => [],
    recordSourceFork: async (record: unknown) => record,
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
          ? networkHealthHandler(service)
          : path === NETWORK_RPC_ROUTE
            ? networkRpcHandler(service)
            : path === NETWORK_FORK_ROUTE
              ? networkForkRoute(admission, service)
              : path === NETWORK_DIRECTORY_ROUTE
                ? networkDirectoryHandler(service)
                : path === NETWORK_DIAGNOSTICS_ROUTE
                  ? networkDiagnosticsRoute(admission, service)
                  : path === NETWORK_EVENTS_ROUTE
                    ? networkEventsRoute(admission, service)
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
      headers: { Authorization: 'Bearer 0123456789abcdef0123456789abcdef' },
    })
    expect(health.status).toBe(200)
    await expect(health.json()).resolves.toMatchObject({
      schemaVersion: 3,
      ok: true,
      nodeId: 'win11',
      displayName: 'Win11 WSL',
      workspaces: [],
      protocolVersion: 4,
      capabilities: expect.arrayContaining(['health', 'fork.import', 'exec.upgrade', 'relay.control', 'relay.data']),
    })
    const healthBody = (await (
      await fetch(`${base}${NETWORK_HEALTH_ROUTE}`, {
        headers: { Authorization: 'Bearer 0123456789abcdef0123456789abcdef' },
      })
    ).json()) as { pluginVersion?: unknown; capabilities?: unknown }
    expect(typeof healthBody.pluginVersion).toBe('string')
    expect(Array.isArray(healthBody.capabilities)).toBe(true)
  })

  it('answers ping/catalog and reports execution as not implemented yet', async () => {
    const { base } = await start()
    const rpc = async (body: unknown) =>
      fetch(`${base}${NETWORK_RPC_ROUTE}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer 0123456789abcdef0123456789abcdef', 'Content-Type': 'application/json' },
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
          headers: { Authorization: 'Bearer 0123456789abcdef0123456789abcdef' },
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
    expect((await fetch(`${base}${NETWORK_DIRECTORY_ROUTE}`, { headers: owner })).status).toBe(401)
    const directory = await fetch(`${base}${NETWORK_DIRECTORY_ROUTE}`, {
      headers: { Authorization: 'Bearer 0123456789abcdef0123456789abcdef' },
    })
    expect(directory.status).toBe(200)
    await expect(directory.json()).resolves.toMatchObject({
      schemaVersion: 3,
      nodeId: 'win11',
      displayName: 'Win11 WSL',
      advertiseUrl: expect.any(String),
      peers: [],
      protocolVersion: 4,
      pluginVersion: expect.any(String),
      capabilities: expect.arrayContaining(['directory', 'exec.upgrade', 'relay.control', 'relay.data']),
    })
    const post = await fetch(`${base}${NETWORK_DIRECTORY_ROUTE}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer 0123456789abcdef0123456789abcdef' },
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
    expect(
      (await post({ Authorization: 'Bearer 0123456789abcdef0123456789abcdef' }, { sessionId: 's1', targetNode: 'mac' }))
        .status,
    ).toBe(401)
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
  it('serves owner-only diagnostics with probe errors and honors GET only', async () => {
    const { base, service } = await start()
    expect((await fetch(`${base}${NETWORK_DIAGNOSTICS_ROUTE}`)).status).toBe(401)
    expect((await fetch(`${base}${NETWORK_DIAGNOSTICS_ROUTE}`, { method: 'POST', headers: owner })).status).toBe(405)
    service.setExecDiagnosticsProvider(() => ({
      available: false,
      registeredIds: [],
      lastError: 'registry-unavailable',
      retryScheduled: true,
    }))
    const response = await fetch(`${base}${NETWORK_DIAGNOSTICS_ROUTE}`, { headers: owner })
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    expect(body).toMatchObject({
      schemaVersion: 3,
      enabled: true,
      nodeId: 'win11',
      displayName: 'Win11 WSL',
      advertiseUrl: expect.any(String),
      notes: [],
      peers: [],
      hub: { url: null, discoveredCount: 0, lastError: null },
      listener: {
        listening: false,
        bindHost: '0.0.0.0',
        port: 39871,
        lastError: null,
      },
      relayMembers: [],
      relayClient: { connected: false, hubUrl: null, lastError: null, reconnectAttempt: 0 },
      execHost: { available: false, lastError: 'registry-unavailable', retryScheduled: true },
    })
    expect(JSON.stringify(body)).not.toContain('0123456789abcdef0123456789abcdef')
  })

  it('streams owner-only Session state events over SSE and pushes changes', async () => {
    const { base, service } = await start()
    expect((await fetch(`${base}${NETWORK_EVENTS_ROUTE}?sessionId=s1`)).status).toBe(401)
    expect(
      (await fetch(`${base}${NETWORK_EVENTS_ROUTE}?sessionId=s1`, { method: 'POST', headers: owner })).status,
    ).toBe(405)
    expect((await fetch(`${base}${NETWORK_EVENTS_ROUTE}`, { headers: owner })).status).toBe(400)
    expect((await fetch(`${base}${NETWORK_EVENTS_ROUTE}?sessionId=s1&sessionId=s2`, { headers: owner })).status).toBe(
      400,
    )

    const controller = new AbortController()
    const response = await fetch(`${base}${NETWORK_EVENTS_ROUTE}?sessionId=s1`, {
      headers: owner,
      signal: controller.signal,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(response.headers.get('cache-control')).toContain('no-transform')
    expect(response.headers.get('x-accel-buffering')).toBe('no')
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const readUntil = async (predicate: (text: string) => boolean): Promise<void> => {
      for (let attempt = 0; attempt < 50 && !predicate(buffer); attempt += 1) {
        const chunk = await reader.read()
        if (chunk.done) break
        buffer += decoder.decode(chunk.value, { stream: true })
      }
    }
    await readUntil((text) => text.includes('event: state') && text.includes('"sessionId":"s1"'))
    const initialCount = (buffer.match(/event: state/g) ?? []).length
    expect(initialCount).toBe(1)
    expect(buffer).toContain('"mode":"fixed"')

    await service.setSelection('s1', { mode: 'auto' })
    await readUntil((text) => (text.match(/event: state/g) ?? []).length > initialCount)
    expect(buffer).toContain('"mode":"auto"')
    // Unrelated Session changes do not push duplicate events to this stream.
    const beforeOther = (buffer.match(/event: state/g) ?? []).length
    await service.setSelection('s2', { mode: 'auto' })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect((buffer.match(/event: state/g) ?? []).length).toBe(beforeOther)

    controller.abort()
    await reader.cancel().catch(() => undefined)
  })
})
