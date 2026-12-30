import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RequestAdmission } from '../admission.js'
import type { NetworkService } from './service.js'
import { NetworkError } from './service.js'
import { normalizeSharedId } from './config.js'
import type { WorkspaceShareStore } from './workspace-shares.js'
import { SharedIdConflictError } from './workspace-shares.js'
import {
  NETWORK_DIAGNOSTICS_ROUTE,
  NETWORK_EVENTS_ROUTE,
  NETWORK_FORK_PULL_ROUTE,
  NETWORK_FORK_ROUTE,
  NETWORK_GATEWAY_MEMBERS_ROUTE,
  NETWORK_REMOTE_NODE_ROUTE,
  NETWORK_REMOTE_SCOPE_ROUTE,
  NETWORK_REMOTE_SESSIONS_ROUTE,
  NETWORK_TRUST_ROUTE,
  WORKSPACE_SHARES_SCHEMA_VERSION,
  NETWORK_STATE_ROUTE,
  NETWORK_WORKSPACES_ROUTE,
  type NetworkStateResponse,
  type WorkspaceSharesResponse,
} from './types.js'

const BODY_BYTES = 64 * 1024
const SESSION_ID = /^[A-Za-z0-9_.:@-]{1,256}$/
const NODE_ID = /^[0-9a-f]{16}$/

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}

function headers(response: ServerResponse): void {
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('X-Content-Type-Options', 'nosniff')
}

function ownerAdmitted(connection: RequestAdmission, request: IncomingMessage): boolean {
  return !('rejection' in connection.admit(request))
}

async function readJson(
  request: IncomingMessage,
  signal: AbortSignal,
  limit = BODY_BYTES,
): Promise<Record<string, unknown>> {
  const declared = request.headers['content-length']
  if (declared !== undefined && (!/^\d+$/.test(String(declared)) || Number(declared) > limit)) {
    throw new NetworkError('invalid-request')
  }
  if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
    throw new NetworkError('invalid-request')
  }
  const chunks: Buffer[] = []
  let total = 0
  const abort = () => request.destroy(new NetworkError('unavailable'))
  signal.addEventListener('abort', abort, { once: true })
  try {
    if (signal.aborted) throw new NetworkError('unavailable')
    for await (const chunk of request) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += bytes.length
      if (total > limit) throw new NetworkError('invalid-request')
      chunks.push(bytes)
    }
  } finally {
    signal.removeEventListener('abort', abort)
  }
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error()
    return value as Record<string, unknown>
  } catch {
    throw new NetworkError('invalid-request')
  }
}

function sessionIdOf(value: unknown): string {
  if (typeof value !== 'string' || !SESSION_ID.test(value)) throw new NetworkError('invalid-request')
  return value
}

function nodeIdOf(value: unknown): string {
  if (typeof value !== 'string' || !NODE_ID.test(value)) throw new NetworkError('invalid-request')
  return value
}

function stateResponse(service: NetworkService, sessionId: string): NetworkStateResponse {
  return {
    ...service.view(sessionId),
    calls: service.attribution(sessionId),
    forks: service.sourceForks(sessionId),
    origin: service.forkOrigin(sessionId),
  }
}

function failureStatus(error: unknown): number {
  if (!(error instanceof NetworkError)) return 503
  if (error.code === 'invalid-request') return 400
  if (error.code === 'unavailable') return 503
  if (error.code === 'disabled') return 409
  return 409
}

/**
 * Owner-only Session state route plus peer-authenticated health and RPC routes.
 * The owner browser never needs the peer token. Peer requests must present it exactly.
 */
export function networkStateRoute(connection: RequestAdmission, service: NetworkService) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    headers(response)
    if (!ownerAdmitted(connection, request)) {
      response.writeHead(401)
      response.end()
      return
    }
    if (request.method !== 'GET' && request.method !== 'POST') {
      response.writeHead(405, { Allow: 'GET, POST' })
      response.end()
      return
    }
    const controller = new AbortController()
    try {
      if (request.method === 'GET') {
        const url = new URL(request.url ?? '', 'http://route.invalid')
        const ids = url.searchParams.getAll('sessionId')
        if (ids.length !== 1) throw new NetworkError('invalid-request')
        json(response, 200, stateResponse(service, sessionIdOf(ids[0])))
        return
      }
      const input = await readJson(request, controller.signal)
      const keys = Object.keys(input)
      if (keys.some((key) => !['sessionId', 'mode', 'activeNode', 'node'].includes(key)))
        throw new NetworkError('invalid-request')
      const sessionId = sessionIdOf(input.sessionId)
      const mode = input.mode
      if (mode !== 'fixed' && mode !== 'auto') throw new NetworkError('invalid-request')
      const rawNode = input.activeNode ?? input.node
      const activeNode = rawNode === undefined ? undefined : nodeIdOf(rawNode)
      await service.setSelection(sessionId, { mode, ...(activeNode === undefined ? {} : { activeNode }) })
      json(response, 200, stateResponse(service, sessionId))
    } catch (error) {
      json(response, failureStatus(error), { error: error instanceof NetworkError ? error.code : 'unavailable' })
    }
  }
}

/** Owner-only diagnostics snapshot: probe errors, hub freshness and exec-host availability. */
export function networkDiagnosticsRoute(connection: RequestAdmission, service: NetworkService) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    headers(response)
    if (!ownerAdmitted(connection, request)) {
      response.writeHead(401)
      response.end()
      return
    }
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' })
      response.end()
      return
    }
    try {
      json(response, 200, service.diagnostics())
    } catch {
      json(response, 503, { error: 'unavailable' })
    }
  }
}

/** Owner-only gateway member administration (approve/pause/revoke/remove). */
export function networkGatewayMembersRoute(connection: RequestAdmission, service: NetworkService) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    headers(response)
    if (!ownerAdmitted(connection, request)) {
      response.writeHead(401)
      response.end()
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'POST' })
      response.end()
      return
    }
    try {
      const body = await readJson(request, new AbortController().signal)
      const keys = Object.keys(body)
      if (keys.some((key) => !['action', 'nodeId'].includes(key))) throw new NetworkError('invalid-request')
      const action = body.action
      if (action !== 'approve' && action !== 'pause' && action !== 'revoke' && action !== 'remove') {
        throw new NetworkError('invalid-request')
      }
      const nodeId = nodeIdOf(body.nodeId)
      const members = await service.gatewayAction(action, nodeId)
      json(response, 200, { members })
    } catch (error) {
      json(response, failureStatus(error), { error: error instanceof NetworkError ? error.code : 'unavailable' })
    }
  }
}

/** Owner-only TOFU trust changes: re-pin the observed peer key, disable or re-enable a peer. */
export function networkTrustRoute(connection: RequestAdmission, service: NetworkService) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    headers(response)
    if (!ownerAdmitted(connection, request)) {
      response.writeHead(401)
      response.end()
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'POST' })
      response.end()
      return
    }
    try {
      const body = await readJson(request, new AbortController().signal)
      const keys = Object.keys(body)
      if (keys.some((key) => !['action', 'nodeId'].includes(key))) throw new NetworkError('invalid-request')
      const action = body.action
      const nodeId = nodeIdOf(body.nodeId)
      if (action === 'auto:on' || action === 'auto:off') {
        await service.setTrustAutoSwitch(nodeId, action === 'auto:on')
      } else if (action === 'repin' || action === 'disable' || action === 'enable') {
        await service.trustPeer(action, nodeId)
      } else {
        throw new NetworkError('invalid-request')
      }
      json(response, 200, { ok: true })
    } catch (error) {
      json(response, failureStatus(error), { error: error instanceof NetworkError ? error.code : 'unavailable' })
    }
  }
}

/** Owner-only cross-node fork endpoint: forks this Session onto an associated peer. */
export function networkForkRoute(connection: RequestAdmission, service: NetworkService) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    headers(response)
    if (!ownerAdmitted(connection, request)) {
      response.writeHead(401)
      response.end()
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'POST' })
      response.end()
      return
    }
    try {
      const body = await readJson(request, new AbortController().signal)
      const keys = Object.keys(body)
      if (keys.some((key) => !['sessionId', 'targetNode', 'atSeq'].includes(key)))
        throw new NetworkError('invalid-request')
      const sessionId = sessionIdOf(body.sessionId)
      const targetNode = nodeIdOf(body.targetNode)
      const atSeq = body.atSeq
      if (atSeq !== undefined && (!Number.isSafeInteger(atSeq) || (atSeq as number) < 0))
        throw new NetworkError('invalid-request')
      const result = await service.forkToNode(sessionId, targetNode, atSeq as number | undefined)
      json(response, 200, result)
    } catch (error) {
      json(response, failureStatus(error), { error: error instanceof NetworkError ? error.code : 'unavailable' })
    }
  }
}

/** Owner-only workspace-scoped remote Session list for the pull-fork UI. */
export function networkRemoteSessionsRoute(connection: RequestAdmission, service: NetworkService) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    headers(response)
    if (!ownerAdmitted(connection, request)) {
      response.writeHead(401)
      response.end()
      return
    }
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' })
      response.end()
      return
    }
    try {
      const url = new URL(request.url ?? '', 'http://route.invalid')
      const ids = url.searchParams.getAll('workspaceId')
      if (ids.length !== 1) throw new NetworkError('invalid-request')
      const workspaceId = ids[0]!
      if (workspaceId === '' || workspaceId.length > 256) throw new NetworkError('invalid-request')
      json(response, 200, await service.remoteWorkspaceSessions(workspaceId))
    } catch (error) {
      json(response, failureStatus(error), { error: error instanceof NetworkError ? error.code : 'unavailable' })
    }
  }
}

/** Owner-only scope list for the classified view's node switcher. */
export function networkRemoteScopeRoute(connection: RequestAdmission, service: NetworkService) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    headers(response)
    if (!ownerAdmitted(connection, request)) {
      response.writeHead(401)
      response.end()
      return
    }
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' })
      response.end()
      return
    }
    try {
      json(response, 200, await service.remoteScope())
    } catch (error) {
      json(response, failureStatus(error), { error: error instanceof NetworkError ? error.code : 'unavailable' })
    }
  }
}

/** Owner-only read-only view of one peer node's shared workspaces and sessions. */
export function networkRemoteNodeRoute(connection: RequestAdmission, service: NetworkService) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    headers(response)
    if (!ownerAdmitted(connection, request)) {
      response.writeHead(401)
      response.end()
      return
    }
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' })
      response.end()
      return
    }
    try {
      const url = new URL(request.url ?? '', 'http://route.invalid')
      const ids = url.searchParams.getAll('nodeId')
      if (ids.length !== 1) throw new NetworkError('invalid-request')
      const nodeId = nodeIdOf(ids[0])
      json(response, 200, await service.remoteNodeWorkspaces(nodeId))
    } catch (error) {
      json(response, failureStatus(error), { error: error instanceof NetworkError ? error.code : 'unavailable' })
    }
  }
}

/** Owner-only pull-fork endpoint: fetch a remote Session into the matching local workspace. */
export function networkForkPullRoute(connection: RequestAdmission, service: NetworkService) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    headers(response)
    if (!ownerAdmitted(connection, request)) {
      response.writeHead(401)
      response.end()
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'POST' })
      response.end()
      return
    }
    try {
      const body = await readJson(request, new AbortController().signal)
      const keys = Object.keys(body)
      if (
        keys.some((key) => !['workspaceId', 'sourceNode', 'sessionId', 'atSeq', 'category', 'preset'].includes(key))
      ) {
        throw new NetworkError('invalid-request')
      }
      const workspaceId = body.workspaceId
      if (typeof workspaceId !== 'string' || workspaceId === '' || workspaceId.length > 256)
        throw new NetworkError('invalid-request')
      const sourceNode = nodeIdOf(body.sourceNode)
      const sessionId = sessionIdOf(body.sessionId)
      const atSeq = body.atSeq
      if (atSeq !== undefined && (!Number.isSafeInteger(atSeq) || (atSeq as number) < 0))
        throw new NetworkError('invalid-request')
      const result = await service.pullForkFromNode({
        workspaceId,
        sourceNode,
        sessionId,
        ...(atSeq === undefined ? {} : { atSeq: atSeq as number }),
        ...(body.category === undefined ? {} : { category: body.category as never }),
        ...(body.preset === undefined ? {} : { preset: body.preset as never }),
      })
      json(response, 200, result)
    } catch (error) {
      json(response, failureStatus(error), { error: error instanceof NetworkError ? error.code : 'unavailable' })
    }
  }
}

/** Owner-only Server-Sent Events stream pushing Session state whenever it changes. */
export function networkEventsRoute(connection: RequestAdmission, service: NetworkService) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (!ownerAdmitted(connection, request)) {
      response.writeHead(401, { 'Cache-Control': 'no-store' })
      response.end()
      return
    }
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' })
      response.end()
      return
    }
    let sessionId: string
    try {
      const url = new URL(request.url ?? '', 'http://route.invalid')
      const ids = url.searchParams.getAll('sessionId')
      if (ids.length !== 1) throw new NetworkError('invalid-request')
      sessionId = sessionIdOf(ids[0])
    } catch {
      json(response, 400, { error: 'invalid-request' })
      return
    }
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    })
    if (typeof response.flushHeaders === 'function') response.flushHeaders()
    let closed = false
    let lastSerialized = ''
    const push = (): void => {
      if (closed || response.writableEnded || response.destroyed) return
      try {
        const payload = JSON.stringify(stateResponse(service, sessionId))
        if (payload === lastSerialized) return
        lastSerialized = payload
        response.write(`event: state\ndata: ${payload}\n\n`)
      } catch {
        // The next change or heartbeat will retry; a broken socket closes below.
      }
    }
    push()
    const unsubscribe = service.onStateChanged((changed) => {
      if (changed === undefined || changed === sessionId) push()
    })
    const heartbeat = setInterval(() => {
      if (closed || response.writableEnded || response.destroyed) return
      try {
        response.write(': ping\n\n')
      } catch {
        // Ignore transient write failures; close cleanup follows the socket event.
      }
    }, 15_000)
    heartbeat.unref?.()
    await new Promise<void>((resolve) => {
      const cleanup = (): void => {
        if (closed) return
        closed = true
        clearInterval(heartbeat)
        unsubscribe()
        resolve()
      }
      request.once('close', cleanup)
      response.once('close', cleanup)
      response.once('error', cleanup)
      if (response.destroyed || response.writableEnded) cleanup()
    })
  }
}

/**
 * Owner-facing routes mounted on the DSH Web service. Peer traffic uses the encrypted
 * gateway WebSocket and UDP paths; no plaintext peer HTTP listener remains.
 */
export const networkRoutes = [
  NETWORK_STATE_ROUTE,
  NETWORK_WORKSPACES_ROUTE,
  NETWORK_FORK_ROUTE,
  NETWORK_FORK_PULL_ROUTE,
  NETWORK_REMOTE_SESSIONS_ROUTE,
  NETWORK_REMOTE_SCOPE_ROUTE,
  NETWORK_REMOTE_NODE_ROUTE,
  NETWORK_DIAGNOSTICS_ROUTE,
  NETWORK_EVENTS_ROUTE,
  NETWORK_GATEWAY_MEMBERS_ROUTE,
  NETWORK_TRUST_ROUTE,
] as const

function workspaceSharesResponse(
  service: NetworkService | undefined,
  store: WorkspaceShareStore,
  workspaceExists: (workspaceId: string) => boolean,
): WorkspaceSharesResponse {
  const workspaces = store
    .list()
    .filter((record) => workspaceExists(record.workspaceId))
    .map((record) => ({
      workspaceId: record.workspaceId,
      sharedId: record.sharedId,
      linkedNodes: service?.linkedNodesFor(record.sharedId) ?? [],
    }))
  const sharedIdOptions = service === undefined ? [] : service.sharedIdOptions()
  return {
    schemaVersion: WORKSPACE_SHARES_SCHEMA_VERSION,
    networkEnabled: service?.config.enabled === true,
    workspaces,
    sharedIdOptions,
  }
}

/**
 * Owner-only workspace sharing settings. Sharing is stored per DSH Workspace.id and
 * lives in the workspace settings dialog, not in the node-network peer configuration.
 */
export function networkWorkspacesRoute(
  connection: RequestAdmission,
  options: {
    /** Lazily opens the share store so a disabled network does not read storage at startup. */
    store: () => Promise<WorkspaceShareStore>
    service: () => NetworkService | undefined
    workspaceExists: (workspaceId: string) => boolean
  },
) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    headers(response)
    if (!ownerAdmitted(connection, request)) {
      response.writeHead(401)
      response.end()
      return
    }
    if (request.method !== 'GET' && request.method !== 'POST') {
      response.writeHead(405, { Allow: 'GET, POST' })
      response.end()
      return
    }
    try {
      if (request.method === 'GET') {
        const store = await options.store()
        const service = options.service()
        json(response, 200, workspaceSharesResponse(service, store, options.workspaceExists))
        return
      }
      const body = await readJson(request, new AbortController().signal)
      const keys = Object.keys(body)
      if (keys.some((key) => !['workspaceId', 'shared', 'sharedId'].includes(key)))
        throw new NetworkError('invalid-request')
      const workspaceId = body.workspaceId
      if (typeof workspaceId !== 'string' || workspaceId === '' || workspaceId.length > 256)
        throw new NetworkError('invalid-request')
      if (!options.workspaceExists(workspaceId)) {
        json(response, 404, { error: 'not-found' })
        return
      }
      if (typeof body.shared !== 'boolean') throw new NetworkError('invalid-request')
      const store = await options.store()
      // Drop records left behind by deleted workspaces so they cannot reserve a shared id forever.
      for (const record of store.list()) {
        if (!options.workspaceExists(record.workspaceId)) await store.remove(record.workspaceId)
      }
      if (body.shared) {
        const sharedId = normalizeSharedId(body.sharedId)
        if (sharedId === undefined) {
          json(response, 400, { error: 'invalid-shared-id' })
          return
        }
        if (store.hasSharedId(sharedId, workspaceId)) {
          json(response, 409, { error: 'shared-id-conflict' })
          return
        }
        try {
          await store.set(workspaceId, sharedId)
        } catch (error) {
          if (error instanceof SharedIdConflictError) {
            json(response, 409, { error: 'shared-id-conflict' })
            return
          }
          throw error
        }
      } else {
        await store.remove(workspaceId)
      }
      const service = options.service()
      if (service !== undefined && typeof service.refreshHealth === 'function')
        void service.refreshHealth().catch(() => undefined)
      json(response, 200, workspaceSharesResponse(service, store, options.workspaceExists))
    } catch (error) {
      if (error instanceof NetworkError && error.code === 'invalid-request') {
        json(response, 400, { error: 'invalid-request' })
        return
      }
      json(response, 503, { error: 'unavailable' })
    }
  }
}
