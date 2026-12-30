import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { RequestAdmission } from '../../src/admission.js'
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
} from '../../src/network/routes.js'
import { generateIdentity } from '../../src/network/crypto.js'
import { NetworkError, NetworkService } from '../../src/network/service.js'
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
  type NetworkConfig,
  type NetworkSessionState,
  type ToolAttribution,
} from '../../src/network/types.js'

const TARGET_NODE = 'fedcba9876543210'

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

async function start(tools: Context = ctx()): Promise<{ base: string; service: NetworkService; nodeId: string }> {
  const identity = generateIdentity()
  const config: NetworkConfig = {
    enabled: true,
    displayName: 'Workstation WSL',
    description: '',
    role: 'gateway',
    gatewayUrl: '',
    networkId: 'a'.repeat(32),
    joinKey: 'A'.repeat(43),
    gatewayBindHost: '0.0.0.0',
    gatewayPort: 39871,
    pendingApproval: false,
  }
  const service = new NetworkService(tools, {
    readConfig: () => config,
    store: memoryStore() as never,
    identity,
    hostname: () => 'workstation',
  })
  server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://route.invalid').pathname
    const handler =
      path === NETWORK_STATE_ROUTE
        ? networkStateRoute(admission, service)
        : path === NETWORK_FORK_ROUTE
          ? networkForkRoute(admission, service)
          : path === NETWORK_DIAGNOSTICS_ROUTE
            ? networkDiagnosticsRoute(admission, service)
            : path === NETWORK_EVENTS_ROUTE
              ? networkEventsRoute(admission, service)
              : path === NETWORK_GATEWAY_MEMBERS_ROUTE
                ? networkGatewayMembersRoute(admission, service)
                : path === NETWORK_TRUST_ROUTE
                  ? networkTrustRoute(admission, service)
                  : path === NETWORK_REMOTE_SCOPE_ROUTE
                    ? networkRemoteScopeRoute(admission, service)
                    : path === NETWORK_REMOTE_NODE_ROUTE
                      ? networkRemoteNodeRoute(admission, service)
                      : path === NETWORK_REMOTE_SESSIONS_ROUTE
                        ? networkRemoteSessionsRoute(admission, service)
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
  return { base: `http://127.0.0.1:${address.port}`, service, nodeId: identity.nodeId }
}

const owner = { 'x-owner': '1' }

describe('network routes', () => {
  it('requires owner admission for Session state and round-trips a selection', async () => {
    const { base, nodeId } = await start()
    const denied = await fetch(`${base}${NETWORK_STATE_ROUTE}?sessionId=s1`)
    expect(denied.status).toBe(401)

    const initial = await fetch(`${base}${NETWORK_STATE_ROUTE}?sessionId=s1`, { headers: owner })
    expect(initial.status).toBe(200)
    await expect(initial.json()).resolves.toMatchObject({
      schemaVersion: 10,
      enabled: true,
      sessionId: 's1',
      mode: 'fixed',
      activeNode: nodeId,
      localNode: nodeId,
      localCwd: '/work',
      calls: [],
      forks: [],
    })
    expect((await fetch(`${base}${NETWORK_STATE_ROUTE}`, { method: 'PUT', headers: owner })).status).toBe(405)
    expect((await fetch(`${base}${NETWORK_STATE_ROUTE}`, { headers: owner })).status).toBe(400)
    expect((await fetch(`${base}${NETWORK_STATE_ROUTE}?sessionId=s1&sessionId=s2`, { headers: owner })).status).toBe(
      400,
    )

    const saved = await fetch(`${base}${NETWORK_STATE_ROUTE}`, {
      method: 'POST',
      headers: { ...owner, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', mode: 'auto' }),
    })
    expect(saved.status).toBe(200)
    await expect(saved.json()).resolves.toMatchObject({ sessionId: 's1', mode: 'auto', activeNode: nodeId })

    const fixedUnknown = await fetch(`${base}${NETWORK_STATE_ROUTE}`, {
      method: 'POST',
      headers: { ...owner, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', mode: 'fixed', node: TARGET_NODE }),
    })
    expect(fixedUnknown.status).toBe(409)

    const invalid = await fetch(`${base}${NETWORK_STATE_ROUTE}`, {
      method: 'POST',
      headers: { ...owner, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', mode: 'auto', extra: true }),
    })
    expect(invalid.status).toBe(400)
    await expect(invalid.json()).resolves.toEqual({ error: 'invalid-request' })

    for (const bad of [
      { sessionId: 'bad id', mode: 'auto' },
      { sessionId: 's1', mode: 'wrong' },
      { sessionId: 's1', mode: 'fixed', activeNode: 'not-hex' },
    ]) {
      const response = await fetch(`${base}${NETWORK_STATE_ROUTE}`, {
        method: 'POST',
        headers: { ...owner, 'Content-Type': 'application/json' },
        body: JSON.stringify(bad),
      })
      expect(response.status).toBe(400)
    }
  })

  it('serves the classified scope list and one node view only to the owner with strict nodeId validation', async () => {
    const { base } = await start()
    expect((await fetch(`${base}${NETWORK_REMOTE_SCOPE_ROUTE}`)).status).toBe(401)
    expect((await fetch(`${base}${NETWORK_REMOTE_SCOPE_ROUTE}`, { method: 'POST', headers: owner })).status).toBe(405)
    const scope = await fetch(`${base}${NETWORK_REMOTE_SCOPE_ROUTE}`, { headers: owner })
    expect(scope.status).toBe(200)
    await expect(scope.json()).resolves.toMatchObject({ schemaVersion: 10, enabled: true, nodes: [] })

    expect((await fetch(`${base}${NETWORK_REMOTE_NODE_ROUTE}?nodeId=${TARGET_NODE}`)).status).toBe(401)
    expect(
      (await fetch(`${base}${NETWORK_REMOTE_NODE_ROUTE}?nodeId=${TARGET_NODE}`, { method: 'POST', headers: owner }))
        .status,
    ).toBe(405)
    expect((await fetch(`${base}${NETWORK_REMOTE_NODE_ROUTE}`, { headers: owner })).status).toBe(400)
    expect(
      (
        await fetch(`${base}${NETWORK_REMOTE_NODE_ROUTE}?nodeId=${TARGET_NODE}&nodeId=${TARGET_NODE}`, {
          headers: owner,
        })
      ).status,
    ).toBe(400)
    expect((await fetch(`${base}${NETWORK_REMOTE_NODE_ROUTE}?nodeId=not-hex`, { headers: owner })).status).toBe(400)
    const unknown = await fetch(`${base}${NETWORK_REMOTE_NODE_ROUTE}?nodeId=${TARGET_NODE}`, { headers: owner })
    expect(unknown.status).toBe(409)
    await expect(unknown.json()).resolves.toEqual({ error: 'node-unknown' })
  })

  it('lets only the owner call the fork route and maps errors to 400/405/409/503', async () => {
    const { base } = await start()
    const post = (headers: Record<string, string>, body: unknown, method = 'POST') =>
      fetch(`${base}${NETWORK_FORK_ROUTE}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
      })
    expect((await post({}, { sessionId: 's1', targetNode: TARGET_NODE })).status).toBe(401)
    expect((await post(owner, undefined, 'GET')).status).toBe(405)
    const invalid = await post(owner, { sessionId: 's1', targetNode: TARGET_NODE, extra: true })
    expect(invalid.status).toBe(400)
    await expect(invalid.json()).resolves.toEqual({ error: 'invalid-request' })
    expect((await post(owner, { sessionId: 's1', targetNode: 'workstation' })).status).toBe(400)
    expect((await post(owner, { sessionId: 's1', targetNode: TARGET_NODE, atSeq: -1 })).status).toBe(400)
    const malformedJson = await fetch(`${base}${NETWORK_FORK_ROUTE}`, {
      method: 'POST',
      headers: { ...owner, 'Content-Type': 'application/json' },
      body: '{',
    })
    expect(malformedJson.status).toBe(400)
    const unshared = await post(owner, { sessionId: 's1', targetNode: TARGET_NODE })
    expect(unshared.status).toBe(409)
    await expect(unshared.json()).resolves.toEqual({ error: 'workspace-share-missing' })

    const fake = {
      forkToNode: async () => {
        throw new NetworkError('unavailable')
      },
    }
    const fakeServer = createServer((request, response) => {
      void networkForkRoute(admission, fake as unknown as NetworkService)(request, response)
    })
    await new Promise<void>((resolve) => fakeServer.listen(0, '127.0.0.1', resolve))
    const address = fakeServer.address()
    if (address === null || typeof address === 'string') throw new Error('test server did not bind')
    const response = await fetch(`http://127.0.0.1:${address.port}${NETWORK_FORK_ROUTE}`, {
      method: 'POST',
      headers: { ...owner, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', targetNode: TARGET_NODE }),
    })
    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({ error: 'unavailable' })
    await new Promise<void>((resolve) => fakeServer.close(() => resolve()))
  })

  it('serves owner-only diagnostics with exec host state and no secrets', async () => {
    const { base, service, nodeId } = await start()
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
      schemaVersion: 10,
      enabled: true,
      nodeId,
      displayName: 'Workstation WSL',
      description: '',
      role: 'gateway',
      networkId: 'a'.repeat(32),
      notes: [],
      peers: [],
      gateway: {
        running: false,
        bindHost: '0.0.0.0',
        port: 39871,
        url: null,
        invite: null,
        lastError: null,
        members: [],
      },
      client: { state: 'offline', gatewayUrl: null, lastError: null, reconnectAttempt: 0 },
      transport: { natType: 'unknown', localEndpoints: [], publicEndpoint: null, gatewayUdpPorts: [] },
      execHost: { available: false, registeredIds: [], lastError: 'registry-unavailable', retryScheduled: true },
    })
    expect(JSON.stringify(body)).not.toContain('A'.repeat(43))
  })

  it('administers gateway members through the owner-only route', async () => {
    const members = [
      {
        nodeId: TARGET_NODE,
        displayName: 'Mac',
        publicKeyHex: 'b'.repeat(64),
        state: 'authorized' as const,
        online: true,
      },
    ]
    const gatewayAction = vi.fn(async () => members)
    const fake = { gatewayAction } as unknown as NetworkService
    server = createServer((request, response) => {
      void networkGatewayMembersRoute(admission, fake)(request, response)
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('test server did not bind')
    const url = `http://127.0.0.1:${address.port}${NETWORK_GATEWAY_MEMBERS_ROUTE}`
    expect((await fetch(url, { method: 'POST', body: '{}' })).status).toBe(401)
    expect((await fetch(url, { headers: owner })).status).toBe(405)
    const post = (body: unknown) =>
      fetch(url, {
        method: 'POST',
        headers: { ...owner, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await post({ action: 'approve', nodeId: 'bad' })).status).toBe(400)
    expect((await post({ action: 'nope', nodeId: TARGET_NODE })).status).toBe(400)
    expect((await post({ action: 'approve', nodeId: TARGET_NODE, extra: 1 })).status).toBe(400)
    const ok = await post({ action: 'approve', nodeId: TARGET_NODE })
    expect(ok.status).toBe(200)
    await expect(ok.json()).resolves.toEqual({ members })
    expect(gatewayAction).toHaveBeenCalledWith('approve', TARGET_NODE)

    gatewayAction.mockRejectedValueOnce(new NetworkError('invalid-request'))
    expect((await post({ action: 'revoke', nodeId: TARGET_NODE })).status).toBe(400)
    gatewayAction.mockRejectedValueOnce(new Error('boom'))
    expect((await post({ action: 'remove', nodeId: TARGET_NODE })).status).toBe(503)
  })

  it('updates TOFU trust pins through the owner-only route', async () => {
    const trustPeer = vi.fn(async () => {})
    const fake = { trustPeer } as unknown as NetworkService
    server = createServer((request, response) => {
      void networkTrustRoute(admission, fake)(request, response)
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('test server did not bind')
    const url = `http://127.0.0.1:${address.port}${NETWORK_TRUST_ROUTE}`
    expect((await fetch(url, { method: 'POST', body: '{}' })).status).toBe(401)
    expect((await fetch(url, { headers: owner })).status).toBe(405)
    const post = (body: unknown) =>
      fetch(url, {
        method: 'POST',
        headers: { ...owner, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await post({ action: 'repin', nodeId: 'workstation' })).status).toBe(400)
    expect((await post({ action: 'bad', nodeId: TARGET_NODE })).status).toBe(400)
    expect((await post({ action: 'repin', nodeId: TARGET_NODE, extra: 1 })).status).toBe(400)
    const ok = await post({ action: 'repin', nodeId: TARGET_NODE })
    expect(ok.status).toBe(200)
    await expect(ok.json()).resolves.toEqual({ ok: true })
    expect(trustPeer).toHaveBeenCalledWith('repin', TARGET_NODE)
    trustPeer.mockRejectedValueOnce(new NetworkError('invalid-request'))
    expect((await post({ action: 'disable', nodeId: TARGET_NODE })).status).toBe(400)
    trustPeer.mockRejectedValueOnce(new Error('boom'))
    expect((await post({ action: 'enable', nodeId: TARGET_NODE })).status).toBe(503)

    const setTrustAutoSwitch = vi.fn(async () => {})
    server.close()
    server!.closeAllConnections()
    const autoFake = { setTrustAutoSwitch } as unknown as NetworkService
    server = createServer((request, response) => {
      void networkTrustRoute(admission, autoFake)(request, response)
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const autoAddress = server.address()
    if (autoAddress === null || typeof autoAddress === 'string') throw new Error('test server did not bind')
    const autoUrl = `http://127.0.0.1:${autoAddress.port}${NETWORK_TRUST_ROUTE}`
    const autoPost = (body: unknown) =>
      fetch(autoUrl, {
        method: 'POST',
        headers: { ...owner, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await autoPost({ action: 'auto:off', nodeId: TARGET_NODE })).status).toBe(200)
    expect(setTrustAutoSwitch).toHaveBeenLastCalledWith(TARGET_NODE, false)
    expect((await autoPost({ action: 'auto:on', nodeId: TARGET_NODE })).status).toBe(200)
    expect(setTrustAutoSwitch).toHaveBeenLastCalledWith(TARGET_NODE, true)
    expect((await autoPost({ action: 'auto:on', nodeId: 'bad' })).status).toBe(400)
    expect((await autoPost({ action: 'auto:on:off', nodeId: TARGET_NODE })).status).toBe(400)
    setTrustAutoSwitch.mockRejectedValueOnce(new NetworkError('invalid-request'))
    expect((await autoPost({ action: 'auto:off', nodeId: TARGET_NODE })).status).toBe(400)
    setTrustAutoSwitch.mockRejectedValueOnce(new NetworkError('unavailable'))
    expect((await autoPost({ action: 'auto:off', nodeId: TARGET_NODE })).status).toBe(503)
  })

  it('serves owner-only remote Session summaries and pull-fork with strict request validation', async () => {
    const snapshot = {
      schemaVersion: 10,
      enabled: true,
      workspaceId: 'ws-win',
      sharedId: 'dsh-lab',
      nodes: [],
      categories: [],
      presets: { available: false, presets: [] },
    }
    const pull = {
      targetNode: 'workstation',
      targetSessionId: 'child-1',
      cwd: '/work/win',
      atSeq: 2,
      sourceNode: TARGET_NODE,
      sourceSessionId: 's1',
    }
    const remoteWorkspaceSessions = vi.fn(async () => snapshot)
    const pullForkFromNode = vi.fn(async () => pull)
    const fake = { remoteWorkspaceSessions, pullForkFromNode } as unknown as NetworkService
    server = createServer((request, response) => {
      if (request.url?.startsWith(NETWORK_REMOTE_SESSIONS_ROUTE)) {
        void networkRemoteSessionsRoute(admission, fake)(request, response)
      } else {
        void networkForkPullRoute(admission, fake)(request, response)
      }
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('test server did not bind')
    const base = `http://127.0.0.1:${address.port}`
    const listUrl = `${base}${NETWORK_REMOTE_SESSIONS_ROUTE}`
    const pullUrl = `${base}${NETWORK_FORK_PULL_ROUTE}`

    expect((await fetch(`${listUrl}?workspaceId=ws-win`)).status).toBe(401)
    expect((await fetch(`${listUrl}?workspaceId=ws-win`, { method: 'POST', headers: owner })).status).toBe(405)
    expect((await fetch(listUrl, { headers: owner })).status).toBe(400)
    expect((await fetch(`${listUrl}?workspaceId=ws-win&workspaceId=ws-win`, { headers: owner })).status).toBe(400)
    const listed = await fetch(`${listUrl}?workspaceId=ws-win`, { headers: owner })
    expect(listed.status).toBe(200)
    await expect(listed.json()).resolves.toEqual(snapshot)
    expect(remoteWorkspaceSessions).toHaveBeenCalledWith('ws-win')
    remoteWorkspaceSessions.mockRejectedValueOnce(new NetworkError('invalid-request'))
    expect((await fetch(`${listUrl}?workspaceId=ws-win`, { headers: owner })).status).toBe(400)
    remoteWorkspaceSessions.mockRejectedValueOnce(new Error('boom'))
    expect((await fetch(`${listUrl}?workspaceId=ws-win`, { headers: owner })).status).toBe(503)

    expect((await fetch(pullUrl, { method: 'POST', body: '{}' })).status).toBe(401)
    expect((await fetch(pullUrl, { headers: owner })).status).toBe(405)
    const post = (body: unknown) =>
      fetch(pullUrl, {
        method: 'POST',
        headers: { ...owner, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await post({ workspaceId: 'ws-win', sourceNode: TARGET_NODE, sessionId: 's1', extra: 1 })).status).toBe(400)
    expect((await post({ workspaceId: '', sourceNode: TARGET_NODE, sessionId: 's1' })).status).toBe(400)
    expect((await post({ workspaceId: 'ws-win', sourceNode: 'bad', sessionId: 's1' })).status).toBe(400)
    expect((await post({ workspaceId: 'ws-win', sourceNode: TARGET_NODE, sessionId: '' })).status).toBe(400)
    expect((await post({ workspaceId: 'ws-win', sourceNode: TARGET_NODE, sessionId: 's1', atSeq: -1 })).status).toBe(
      400,
    )
    expect((await post({ workspaceId: 'ws-win', sourceNode: TARGET_NODE, sessionId: 's1', atSeq: 1.5 })).status).toBe(
      400,
    )
    const ok = await post({
      workspaceId: 'ws-win',
      sourceNode: TARGET_NODE,
      sessionId: 's1',
      atSeq: 2,
      category: { mode: 'existing', taskSetId: 't1' },
      preset: { mode: 'host-default' },
    })
    expect(ok.status).toBe(200)
    await expect(ok.json()).resolves.toEqual(pull)
    expect(pullForkFromNode).toHaveBeenCalledWith({
      workspaceId: 'ws-win',
      sourceNode: TARGET_NODE,
      sessionId: 's1',
      atSeq: 2,
      category: { mode: 'existing', taskSetId: 't1' },
      preset: { mode: 'host-default' },
    })
    pullForkFromNode.mockRejectedValueOnce(new NetworkError('preset-unavailable'))
    const presetFailure = await post({
      workspaceId: 'ws-win',
      sourceNode: TARGET_NODE,
      sessionId: 's1',
      preset: { mode: 'set', id: 'gone' },
    })
    expect(presetFailure.status).toBe(409)
    await expect(presetFailure.json()).resolves.toEqual({ error: 'preset-unavailable' })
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
    const beforeOther = (buffer.match(/event: state/g) ?? []).length
    await service.setSelection('s2', { mode: 'auto' })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect((buffer.match(/event: state/g) ?? []).length).toBe(beforeOther)

    controller.abort()
    await reader.cancel().catch(() => undefined)
  })
})
