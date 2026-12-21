import { describe, expect, it, vi } from 'vitest'
import { NetworkStore, NETWORK_STORE_LIMITS } from '../../src/network/store.js'

function unit(seed?: { sessions?: unknown; calls?: unknown; imports?: unknown; sources?: unknown }) {
  const records = new Map<string, unknown>()
  if (seed?.sessions !== undefined) records.set('sessions:sessions', seed.sessions)
  if (seed?.calls !== undefined) records.set('calls:calls', seed.calls)
  if (seed?.imports !== undefined) records.set('forks:imports', seed.imports)
  if (seed?.sources !== undefined) records.set('forks:sources', seed.sources)
  return {
    records,
    loadAll: async () => {
      const tables: Record<string, Record<string, unknown>> = { sessions: {}, calls: {}, forks: {} }
      if (seed?.sessions !== undefined) tables.sessions!.sessions = seed.sessions
      if (seed?.calls !== undefined) tables.calls!.calls = seed.calls
      if (seed?.imports !== undefined) tables.forks!.imports = seed.imports
      if (seed?.sources !== undefined) tables.forks!.sources = seed.sources
      return { tables }
    },
    putRecord: vi.fn(async (table: string, key: string, value: unknown) => {
      records.set(`${table}:${key}`, structuredClone(value))
    }),
    close: vi.fn(async () => {}),
  }
}

function attribution(callId: string, sessionId: string, at = 1) {
  return { callId, sessionId, nodeId: 'win11', toolName: 'bash', cwd: '/work', at }
}

describe('NetworkStore', () => {
  it('round-trips Session selection and call attribution', async () => {
    const u = unit()
    const store = new NetworkStore(u as never)
    await store.load()
    expect(store.getSession('s1')).toBeUndefined()

    await store.setSession('s1', { mode: 'auto', activeNode: 'mac', updatedAt: 10 })
    await store.recordCall(attribution('c1', 's1', 11))
    await store.recordCall(attribution('c2', 's1', 12))
    await store.recordCall(attribution('c3', 's2', 13))

    expect(store.getSession('s1')).toEqual({ mode: 'auto', activeNode: 'mac', updatedAt: 10 })
    expect(store.listCalls('s1').map((call) => call.callId)).toEqual(['c1', 'c2'])
    expect(store.listCalls('s2').map((call) => call.callId)).toEqual(['c3'])

    const reloaded = new NetworkStore(
      unit({
        sessions: u.records.get('sessions:sessions'),
        calls: u.records.get('calls:calls'),
      }) as never,
    )
    await reloaded.load()
    expect(reloaded.getSession('s1')).toEqual({ mode: 'auto', activeNode: 'mac', updatedAt: 10 })
    expect(reloaded.listCalls('s1')).toHaveLength(2)
  })

  it('serializes concurrent writes so later operations see earlier ones', async () => {
    const u = unit()
    const store = new NetworkStore(u as never)
    await store.load()
    await Promise.all([
      store.setSession('s1', { mode: 'fixed', activeNode: 'win11', updatedAt: 1 }),
      store.setSession('s2', { mode: 'auto', activeNode: 'mac', updatedAt: 2 }),
      store.recordCall(attribution('c1', 's1', 3)),
    ])
    expect(store.getSession('s1')?.activeNode).toBe('win11')
    expect(store.getSession('s2')?.mode).toBe('auto')
    expect(store.listCalls('s1')).toHaveLength(1)
  })

  it('does not overwrite an attribution when the same call id is recorded twice', async () => {
    const u = unit()
    const store = new NetworkStore(u as never)
    await store.load()
    await store.recordCall({ ...attribution('c1', 's1', 1), nodeId: 'win11' })
    const stored = await store.recordCall({ ...attribution('c1', 's1', 2), nodeId: 'mac' })
    expect(stored.nodeId).toBe('win11')
    expect(store.listCalls('s1')).toEqual([{ ...attribution('c1', 's1', 1), nodeId: 'win11' }])
    expect(u.putRecord).toHaveBeenCalledTimes(1)
  })

  it('prunes the oldest attributions for one Session without touching another', async () => {
    const u = unit()
    const store = new NetworkStore(u as never)
    await store.load()
    for (let index = 0; index <= NETWORK_STORE_LIMITS.callsPerSession; index += 1) {
      await store.recordCall(attribution(`c${index}`, 's1', index))
    }
    await store.recordCall(attribution('other', 's2', 1))
    const calls = store.listCalls('s1')
    expect(calls).toHaveLength(NETWORK_STORE_LIMITS.callsPerSession)
    expect(calls[0]!.callId).toBe('c1')
    expect(store.listCalls('s2').map((call) => call.callId)).toEqual(['other'])
  })

  it('quarantines a malformed sessions record and boots that section empty', async () => {
    const broken = { schemaVersion: 1, sessions: { s1: { mode: 'broken', activeNode: 'x', updatedAt: 1 } } }
    const u = unit({ sessions: broken })
    const store = new NetworkStore(u as never)
    await expect(store.load()).resolves.toBeUndefined()
    expect(store.recovered).toBe(true)
    expect(store.recoveryReason).toMatch(/network sessions/i)
    expect(store.getSession('s1')).toBeUndefined()
    expect(u.putRecord).toHaveBeenCalledTimes(1)
    const [table, key, value] = u.putRecord.mock.calls[0]!
    expect(table).toBe('sessions')
    expect(String(key)).toMatch(/^sessions-corrupt-\d+$/)
    expect(value).toEqual(broken)
    // The store stays usable after recovery.
    await store.setSession('s1', { mode: 'auto', activeNode: 'win11', updatedAt: 5 })
    expect(store.getSession('s1')?.activeNode).toBe('win11')
  })

  it('quarantines an unsupported schema version without throwing', async () => {
    const future = { schemaVersion: 2, calls: { c1: attribution('c1', 's1', 1) } }
    const u = unit({ calls: future })
    const store = new NetworkStore(u as never)
    await store.load()
    expect(store.recovered).toBe(true)
    expect(store.listCalls('s1')).toEqual([])
    expect(u.putRecord).toHaveBeenCalledWith('calls', expect.stringMatching(/^calls-corrupt-\d+$/), future)
  })

  it('keeps a valid section when only the other section is corrupted', async () => {
    const validCalls = { schemaVersion: 1, calls: { c1: attribution('c1', 's1', 1) } }
    const u = unit({ sessions: null, calls: validCalls })
    const store = new NetworkStore(u as never)
    await store.load()
    expect(store.recovered).toBe(true)
    expect(store.listCalls('s1')).toHaveLength(1)
  })
  it('round-trips durable fork imports and source fork records', async () => {
    const u = unit()
    const store = new NetworkStore(u as never)
    await store.load()
    const imported = {
      sourceNode: 'win11',
      sourceSession: 's1',
      atSeq: 1,
      sharedId: 'dsh-lab',
      nodeId: 'mac',
      sessionId: 'child-1',
      cwd: '/Users/yinhf/work/dsh-lab',
      createdAt: 100,
    }
    const source = {
      sourceSession: 's1',
      targetNode: 'mac',
      targetSessionId: 'child-1',
      cwd: '/Users/yinhf/work/dsh-lab',
      atSeq: 1,
      sharedId: 'dsh-lab',
      createdAt: 101,
    }
    await store.recordForkImport(imported)
    await store.recordSourceFork(source)
    expect(store.getForkImport('win11\u0000s1\u00001')).toEqual(imported)
    expect(store.listSourceForks('s1')).toEqual([source])
    expect(store.listSourceForks('other')).toEqual([])

    // Reload from the persisted records: idempotency survives a Host restart.
    const reloaded = new NetworkStore(
      unit({
        sessions: u.records.get('sessions:sessions'),
        calls: u.records.get('calls:calls'),
        imports: u.records.get('forks:imports'),
        sources: u.records.get('forks:sources'),
      }) as never,
    )
    await reloaded.load()
    expect(reloaded.getForkImport('win11\u0000s1\u00001')).toEqual(imported)
    expect(reloaded.listSourceForks('s1')).toEqual([source])

    await reloaded.removeForkImport('win11\u0000s1\u00001')
    expect(reloaded.getForkImport('win11\u0000s1\u00001')).toBeUndefined()
  })

  it('quarantines a malformed fork record without touching other sections', async () => {
    const u = unit({
      imports: { schemaVersion: 1, imports: { bad: { sourceNode: 1 } } },
      sources: { schemaVersion: 1, sources: {} },
    })
    const store = new NetworkStore(u as never)
    await store.load()
    expect(store.recovered).toBe(true)
    expect(store.recoveryReason).toMatch(/fork imports/i)
    expect(store.listSourceForks()).toEqual([])
  })
})
