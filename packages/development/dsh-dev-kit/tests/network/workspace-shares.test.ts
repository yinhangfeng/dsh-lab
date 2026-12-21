import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import type { RequestAdmission } from '../../src/admission.js'
import { SharedIdConflictError, WorkspaceShareStore } from '../../src/network/workspace-shares.js'
import { networkWorkspacesRoute } from '../../src/network/routes.js'
import { NETWORK_WORKSPACES_ROUTE, type WorkspaceSharesResponse } from '../../src/network/types.js'
import type { KvUnit } from '@deepseek-ai/dsh-storage'

function memoryUnit(initial: Record<string, unknown> = {}) {
  let tables: Record<string, Record<string, unknown>> = {}
  if (Object.keys(initial).length > 0) tables = { shares: structuredClone(initial) }
  let closed = false
  const unit = {
    loadAll: async () => ({ tables: structuredClone(tables), global: null }),
    putRecord: async (table: string, key: string, value: unknown) => {
      tables[table] ??= {}
      tables[table][key] = structuredClone(value)
    },
    close: async () => {
      closed = true
    },
  }
  return { unit: unit as unknown as KvUnit, tables: () => tables, closed: () => closed }
}

describe('WorkspaceShareStore', () => {
  it('persists shared ids keyed by Workspace.id and reloads them', async () => {
    const fake = memoryUnit()
    const store = new WorkspaceShareStore(fake.unit)
    await store.load()
    expect(store.list()).toEqual([])
    expect(store.sharedIdFor('ws-1')).toBeUndefined()
    await store.set('ws-1', 'dsh-lab')
    await store.set('ws-2', '共享工作区')
    expect(store.sharedIdFor('ws-1')).toBe('dsh-lab')
    expect(store.hasSharedId('dsh-lab')).toBe(true)
    expect(store.hasSharedId('dsh-lab', 'ws-1')).toBe(false)
    await store.close()
    expect(fake.closed()).toBe(true)

    const reloaded = new WorkspaceShareStore(memoryUnit(fake.tables().shares ?? {}).unit)
    await reloaded.load()
    expect(reloaded.list()).toEqual([
      { workspaceId: 'ws-1', sharedId: 'dsh-lab' },
      { workspaceId: 'ws-2', sharedId: '共享工作区' },
    ])
    await reloaded.remove('ws-1')
    expect(reloaded.sharedIdFor('ws-1')).toBeUndefined()
    expect(reloaded.sharedIdFor('ws-2')).toBe('共享工作区')
  })

  it('quarantines corrupted stored shares and still rejects invalid ids', async () => {
    const corruptedRecord = { schemaVersion: 1, shares: { 'ws-1': 'bad\nid' } }
    const fake = memoryUnit({ shares: corruptedRecord })
    const corrupted = new WorkspaceShareStore(fake.unit)
    await expect(corrupted.load()).resolves.toBeUndefined()
    expect(corrupted.recovered).toBe(true)
    expect(corrupted.list()).toEqual([])
    expect(
      Object.entries(fake.tables().shares ?? {}).some(
        ([key, value]) => /^shares-corrupt-\d+$/.test(key) && value && typeof value === 'object',
      ),
    ).toBe(true)
    const store = new WorkspaceShareStore(memoryUnit().unit)
    await store.load()
    await expect(store.set('ws-1', '')).rejects.toThrow(/workspace share/i)
    await expect(store.set('', 'dsh-lab')).rejects.toThrow(/workspace share/i)
  })

  it('rejects claiming a shared id already owned by another workspace, also under concurrency', async () => {
    const store = new WorkspaceShareStore(memoryUnit().unit)
    await store.load()
    await store.set('ws-1', 'dsh-lab')
    await expect(store.set('ws-2', 'dsh-lab')).rejects.toBeInstanceOf(SharedIdConflictError)
    // Re-setting the same workspace keeps working.
    await store.set('ws-1', 'dsh-lab')

    const race = new WorkspaceShareStore(memoryUnit().unit)
    await race.load()
    const results = await Promise.allSettled([race.set('ws-a', 'shared'), race.set('ws-b', 'shared')])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find((result) => result.status === 'rejected')
    expect(rejected?.status === 'rejected' && rejected.reason).toBeInstanceOf(SharedIdConflictError)
    expect(race.list()).toHaveLength(1)
  })
})

const admission: RequestAdmission = {
  admit(request) {
    return request.headers['x-owner'] === '1' ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 }
  },
}

let server: Server | undefined
afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  server = undefined
})

async function start(
  options: {
    workspaces?: string[]
    seed?: Record<string, string>
    service?:
      | {
          config: { enabled: boolean }
          linkedNodesFor: (sharedId: string) => Array<{ id: string; name: string }>
          sharedIdOptions: () => Array<{ sharedId: string; nodes: string[] }>
        }
      | undefined
  } = {},
) {
  const store = new WorkspaceShareStore(memoryUnit().unit)
  await store.load()
  for (const [workspaceId, sharedId] of Object.entries(options.seed ?? {})) await store.set(workspaceId, sharedId)
  const known = new Set(options.workspaces ?? ['ws-1', 'ws-2'])
  const service = options.service
  const handler = networkWorkspacesRoute(admission, {
    store: async () => store,
    workspaceExists: (id) => known.has(id),
    service: () => service as never,
  })
  server = createServer((request, response) => {
    void handler(request, response)
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('test server did not bind')
  return { base: `http://127.0.0.1:${address.port}`, store }
}

const owner = { 'x-owner': '1', 'Content-Type': 'application/json' }
const post = (base: string, body: unknown) =>
  fetch(`${base}${NETWORK_WORKSPACES_ROUTE}`, { method: 'POST', headers: owner, body: JSON.stringify(body) })

describe('workspace sharing owner route', () => {
  it('requires owner admission and lists enabled state even when the node network is disabled', async () => {
    const { base } = await start()
    expect((await fetch(`${base}${NETWORK_WORKSPACES_ROUTE}`)).status).toBe(401)
    const response = await fetch(`${base}${NETWORK_WORKSPACES_ROUTE}`, { headers: owner })
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      schemaVersion: 1,
      networkEnabled: false,
      workspaces: [],
      sharedIdOptions: [],
    } satisfies WorkspaceSharesResponse)
  })

  it('saves, rejects conflicts and invalid ids, removes sharing, and reports linked nodes', async () => {
    const service = {
      config: { enabled: true },
      linkedNodesFor: (sharedId: string) => (sharedId === 'dsh-lab' ? [{ id: 'mac', name: 'MacBook Pro' }] : []),
      sharedIdOptions: () => [],
    }
    const { base, store } = await start({ service })

    const saved = await post(base, { workspaceId: 'ws-1', shared: true, sharedId: ' dsh-lab ' })
    expect(saved.status).toBe(200)
    await expect(saved.json()).resolves.toEqual({
      schemaVersion: 1,
      networkEnabled: true,
      workspaces: [{ workspaceId: 'ws-1', sharedId: 'dsh-lab', linkedNodes: [{ id: 'mac', name: 'MacBook Pro' }] }],
      sharedIdOptions: [],
    } satisfies WorkspaceSharesResponse)
    expect(store.sharedIdFor('ws-1')).toBe('dsh-lab')

    const conflict = await post(base, { workspaceId: 'ws-2', shared: true, sharedId: 'dsh-lab' })
    expect(conflict.status).toBe(409)
    await expect(conflict.json()).resolves.toEqual({ error: 'shared-id-conflict' })

    const invalid = await post(base, { workspaceId: 'ws-2', shared: true, sharedId: 'bad\nid' })
    expect(invalid.status).toBe(400)
    await expect(invalid.json()).resolves.toEqual({ error: 'invalid-shared-id' })

    const missing = await post(base, { workspaceId: 'ws-unknown', shared: true, sharedId: 'dsh-lab' })
    expect(missing.status).toBe(404)
    await expect(missing.json()).resolves.toEqual({ error: 'not-found' })

    const badBody = await post(base, { workspaceId: 'ws-2', shared: true, sharedId: 'x', extra: true })
    expect(badBody.status).toBe(400)

    // Re-saving the same workspace with the same id is allowed (not a conflict with itself).
    expect((await post(base, { workspaceId: 'ws-1', shared: true, sharedId: 'dsh-lab' })).status).toBe(200)

    const removed = await post(base, { workspaceId: 'ws-1', shared: false, sharedId: '' })
    expect(removed.status).toBe(200)
    await expect(removed.json()).resolves.toEqual({
      schemaVersion: 1,
      networkEnabled: true,
      workspaces: [],
      sharedIdOptions: [],
    } satisfies WorkspaceSharesResponse)
    expect(store.sharedIdFor('ws-1')).toBeUndefined()
  })

  it('lets only one of two concurrent requests claim the same shared id', async () => {
    const { base, store } = await start()
    const [first, second] = await Promise.all([
      post(base, { workspaceId: 'ws-1', shared: true, sharedId: 'race' }),
      post(base, { workspaceId: 'ws-2', shared: true, sharedId: 'race' }),
    ])
    expect([first.status, second.status].sort()).toEqual([200, 409])
    const loser = first.status === 409 ? first : second
    await expect(loser.json()).resolves.toEqual({ error: 'shared-id-conflict' })
    expect(store.list()).toHaveLength(1)
  })

  it('ignores stale shares of deleted workspaces when checking uniqueness', async () => {
    const { base, store } = await start({ seed: { 'ws-deleted': 'dsh-lab' } })
    const response = await post(base, { workspaceId: 'ws-1', shared: true, sharedId: 'dsh-lab' })
    expect(response.status).toBe(200)
    expect(store.sharedIdFor('ws-deleted')).toBeUndefined()
    expect(store.sharedIdFor('ws-1')).toBe('dsh-lab')
  })
  it('offers shared id suggestions aggregated from online compatible peers', async () => {
    const service = {
      config: { enabled: true },
      linkedNodesFor: () => [],
      sharedIdOptions: () => [{ sharedId: 'dsh-lab', nodes: ['MacBook Pro', 'Linux Box'] }],
    }
    const { base } = await start({ service, seed: { 'ws-1': 'dsh-lab' } })
    const response = await fetch(`${base}${NETWORK_WORKSPACES_ROUTE}`, { headers: owner })
    await expect(response.json()).resolves.toMatchObject({
      schemaVersion: 1,
      networkEnabled: true,
      workspaces: [{ workspaceId: 'ws-1', sharedId: 'dsh-lab' }],
      sharedIdOptions: [{ sharedId: 'dsh-lab', nodes: ['MacBook Pro', 'Linux Box'] }],
    })
  })
})
