import { describe, expect, it, vi } from 'vitest'
import { deriveNodeId, generateIdentity } from '../../src/network/crypto.js'
import {
  NetworkStore,
  NETWORK_STORE_LIMITS,
  type GatewayMemberRecord,
  type TrustPinRecord,
} from '../../src/network/store.js'

const PUB = 'ab'.repeat(32)
const NODE_ID = deriveNodeId(PUB)
const OTHER_PUB = 'cd'.repeat(32)
const OTHER_ID = deriveNodeId(OTHER_PUB)

function unit(seed?: {
  sessions?: unknown
  calls?: unknown
  imports?: unknown
  sources?: unknown
  origins?: unknown
  identity?: unknown
  members?: unknown
  pins?: unknown
}) {
  const records = new Map<string, unknown>()
  const tables: Record<string, Record<string, unknown>> = {
    sessions: {},
    calls: {},
    forks: {},
    identity: {},
    gateway: {},
    trust: {},
  }
  const entries: Array<[string, string, string, unknown]> = [
    ['sessions', 'sessions', 'sessions', seed?.sessions],
    ['calls', 'calls', 'calls', seed?.calls],
    ['forks', 'imports', 'imports', seed?.imports],
    ['forks', 'sources', 'sources', seed?.sources],
    ['forks', 'origins', 'origins', seed?.origins],
    ['identity', 'identity', 'identity', seed?.identity],
    ['gateway', 'members', 'members', seed?.members],
    ['trust', 'pins', 'pins', seed?.pins],
  ]
  for (const [table, key, , value] of entries) {
    if (value === undefined) continue
    records.set(`${table}:${key}`, value)
    tables[table]![key] = value
  }
  return {
    records,
    loadAll: async () => ({ tables }),
    putRecord: vi.fn(async (table: string, key: string, value: unknown) => {
      records.set(`${table}:${key}`, structuredClone(value))
    }),
    close: vi.fn(async () => {}),
  }
}

function attribution(callId: string, sessionId: string, at = 1) {
  return { callId, sessionId, nodeId: 'workstation', toolName: 'bash', cwd: '/work', at }
}

function member(overrides: Partial<GatewayMemberRecord> = {}): GatewayMemberRecord {
  return {
    nodeId: NODE_ID,
    displayName: 'workstation',
    publicKeyHex: PUB,
    state: 'authorized',
    joinedAt: 1,
    updatedAt: 2,
    ...overrides,
  }
}

function pin(overrides: Partial<TrustPinRecord> = {}): TrustPinRecord {
  return {
    nodeId: NODE_ID,
    displayName: 'mac',
    publicKeyHex: PUB,
    pinnedAt: 1,
    updatedAt: 2,
    disabled: false,
    trusted: true,
    autoSwitch: true,
    ...overrides,
  }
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
      unit({ sessions: u.records.get('sessions:sessions'), calls: u.records.get('calls:calls') }) as never,
    )
    await reloaded.load()
    expect(reloaded.getSession('s1')).toEqual({ mode: 'auto', activeNode: 'mac', updatedAt: 10 })
    expect(reloaded.listCalls('s1')).toHaveLength(2)
    expect(reloaded.recovered).toBe(false)
  })

  it('round-trips proxy attribution metadata and rejects invalid persisted execution fields', async () => {
    const u = unit()
    const store = new NetworkStore(u as never)
    await store.load()
    const proxy = {
      ...attribution('proxy-1', 's1', 20),
      catalogVersion: 'c'.repeat(64),
      execution: 'proxy' as const,
    }
    const gateway = {
      ...attribution('gateway-1', 's1', 21),
      catalogVersion: 'c'.repeat(64),
      execution: 'gateway' as const,
      gateway: 'desktop',
      gatewayAction: 'screenshot',
    }
    await store.recordCall(proxy)
    await store.recordCall(gateway)
    const reloaded = new NetworkStore(
      unit({ sessions: u.records.get('sessions:sessions'), calls: u.records.get('calls:calls') }) as never,
    )
    await reloaded.load()
    expect(reloaded.listCalls('s1')).toEqual([proxy, gateway])

    const malformed = unit({
      calls: {
        schemaVersion: 3,
        calls: { bad: { ...attribution('bad', 's1', 1), execution: 'magic' } },
      },
    })
    const recovered = new NetworkStore(malformed as never)
    await recovered.load()
    expect(recovered.recovered).toBe(true)
    expect(recovered.listCalls('s1')).toEqual([])

    const malformedGateway = unit({
      calls: {
        schemaVersion: 3,
        calls: { bad: { ...attribution('bad', 's1', 1), gatewayAction: 'screenshot' } },
      },
    })
    const recoveredGateway = new NetworkStore(malformedGateway as never)
    await recoveredGateway.load()
    expect(recoveredGateway.recovered).toBe(true)
    expect(recoveredGateway.listCalls('s1')).toEqual([])
  })

  it('serializes concurrent writes so later operations see earlier ones', async () => {
    const u = unit()
    const store = new NetworkStore(u as never)
    await store.load()
    await Promise.all([
      store.setSession('s1', { mode: 'fixed', activeNode: 'workstation', updatedAt: 1 }),
      store.setSession('s2', { mode: 'auto', activeNode: 'mac', updatedAt: 2 }),
      store.recordCall(attribution('c1', 's1', 3)),
    ])
    expect(store.getSession('s1')?.activeNode).toBe('workstation')
    expect(store.getSession('s2')?.mode).toBe('auto')
    expect(store.listCalls('s1')).toHaveLength(1)
  })

  it('rejects mutation before load and keeps memory when a write fails', async () => {
    const u = unit()
    const store = new NetworkStore(u as never)
    await expect(store.setSession('s1', { mode: 'auto', activeNode: 'mac', updatedAt: 1 })).rejects.toThrow(
      'not loaded',
    )
    await store.load()
    u.putRecord.mockRejectedValueOnce(new Error('disk full'))
    await expect(store.setSession('s1', { mode: 'auto', activeNode: 'mac', updatedAt: 1 })).rejects.toThrow('disk full')
    expect(store.getSession('s1')).toBeUndefined()
    await store.setSession('s1', { mode: 'auto', activeNode: 'mac', updatedAt: 2 })
    expect(store.getSession('s1')?.updatedAt).toBe(2)
  })

  it('does not overwrite an attribution when the same call id is recorded twice', async () => {
    const u = unit()
    const store = new NetworkStore(u as never)
    await store.load()
    await store.recordCall({ ...attribution('c1', 's1', 1), nodeId: 'workstation' })
    const stored = await store.recordCall({ ...attribution('c1', 's1', 2), nodeId: 'mac' })
    expect(stored.nodeId).toBe('workstation')
    expect(store.listCalls('s1')).toEqual([{ ...attribution('c1', 's1', 1), nodeId: 'workstation' }])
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

  it('enforces global call and session capacity', async () => {
    const u = unit()
    const store = new NetworkStore(u as never)
    await store.load()
    const originalCalls = NETWORK_STORE_LIMITS.calls
    const originalCallsPerSession = NETWORK_STORE_LIMITS.callsPerSession
    const originalSessions = NETWORK_STORE_LIMITS.sessions
    Object.assign(NETWORK_STORE_LIMITS, { calls: 2, callsPerSession: 10, sessions: 1 })
    try {
      await store.recordCall(attribution('a', 's1', 1))
      await store.recordCall(attribution('b', 's1', 2))
      await store.recordCall(attribution('c', 's1', 3))
      expect(store.listCalls('s1').map((c) => c.callId)).toEqual(['b', 'c'])
      await store.setSession('s1', { mode: 'auto', activeNode: 'a', updatedAt: 1 })
      await store.setSession('s1', { mode: 'fixed', activeNode: 'b', updatedAt: 2 })
      await expect(store.setSession('s2', { mode: 'auto', activeNode: 'a', updatedAt: 3 })).rejects.toThrow('capacity')
    } finally {
      Object.assign(NETWORK_STORE_LIMITS, {
        calls: originalCalls,
        callsPerSession: originalCallsPerSession,
        sessions: originalSessions,
      })
    }
  })

  it('quarantines malformed and unsupported records without blocking other sections', async () => {
    const broken = { schemaVersion: 3, sessions: { s1: { mode: 'broken', activeNode: 'x', updatedAt: 1 } } }
    const validCalls = { schemaVersion: 3, calls: { c1: attribution('c1', 's1', 1) } }
    const u = unit({ sessions: broken, calls: validCalls })
    const store = new NetworkStore(u as never)
    await expect(store.load()).resolves.toBeUndefined()
    expect(store.recovered).toBe(true)
    expect(store.recoveryReason).toMatch(/network sessions/i)
    expect(store.getSession('s1')).toBeUndefined()
    expect(store.listCalls('s1')).toHaveLength(1)
    const [table, key, value] = u.putRecord.mock.calls[0]!
    expect(table).toBe('sessions')
    expect(String(key)).toMatch(/^sessions-corrupt-\d+$/)
    expect(value).toEqual(broken)
    await store.setSession('s1', { mode: 'auto', activeNode: 'workstation', updatedAt: 5 })
    expect(store.getSession('s1')?.activeNode).toBe('workstation')
  })

  it('rejects pre-release schema 1 and malformed payload shapes', async () => {
    const oldSessions = { schemaVersion: 1, sessions: {} }
    const oldCalls = { schemaVersion: 3, calls: [] }
    const oldImports = { schemaVersion: 3, imports: null }
    const oldSources = { schemaVersion: 3, sources: { x: { sourceSession: '' } } }
    const u = unit({ sessions: oldSessions, calls: oldCalls, imports: oldImports, sources: oldSources })
    const store = new NetworkStore(u as never)
    await store.load()
    expect(store.recovered).toBe(true)
    expect(store.listCalls('s1')).toEqual([])
    expect(store.listSourceForks()).toEqual([])
    expect(u.putRecord).toHaveBeenCalledWith('calls', expect.stringMatching(/^calls-corrupt-\d+$/), oldCalls)
    expect(u.putRecord).toHaveBeenCalledWith('forks', expect.stringMatching(/^imports-corrupt-\d+$/), oldImports)
    expect(u.putRecord).toHaveBeenCalledWith('forks', expect.stringMatching(/^sources-corrupt-\d+$/), oldSources)
  })

  it('survives quarantine backup failures', async () => {
    const u = unit({ calls: null })
    u.putRecord.mockRejectedValue(new Error('read only'))
    const store = new NetworkStore(u as never)
    await expect(store.load()).resolves.toBeUndefined()
    expect(store.recovered).toBe(true)
  })

  it('validates session and attribution field types on load', async () => {
    const u = unit({
      sessions: { schemaVersion: 3, sessions: { s1: { mode: 'auto', activeNode: 'a', updatedAt: -1 } } },
    })
    const store = new NetworkStore(u as never)
    await store.load()
    expect(store.recovered).toBe(true)
    const u2 = unit({ calls: { schemaVersion: 3, calls: { c1: { ...attribution('c1', 's1'), cwd: 1 } } } })
    const store2 = new NetworkStore(u2 as never)
    await store2.load()
    expect(store2.recovered).toBe(true)
  })

  it('round-trips durable fork imports and source fork records', async () => {
    const u = unit()
    const store = new NetworkStore(u as never)
    await store.load()
    const imported = {
      sourceNode: 'workstation',
      sourceSession: 's1',
      atSeq: 1,
      sharedId: 'dsh-lab',
      nodeId: 'mac',
      sessionId: 'child-1',
      cwd: '/work/dsh-lab',
      createdAt: 100,
    }
    const source = {
      sourceSession: 's1',
      targetNode: 'mac',
      targetSessionId: 'child-1',
      cwd: '/work/dsh-lab',
      atSeq: 1,
      sharedId: 'dsh-lab',
      createdAt: 101,
    }
    await store.recordForkImport(imported)
    await store.recordSourceFork(source)
    expect(store.getForkImport('workstation\u0000s1\u00001')).toEqual(imported)
    expect(store.listSourceForks('s1')).toEqual([source])
    expect(store.listSourceForks('other')).toEqual([])
    const reloaded = new NetworkStore(
      unit({
        imports: u.records.get('forks:imports'),
        sources: u.records.get('forks:sources'),
      }) as never,
    )
    await reloaded.load()
    expect(reloaded.getForkImport('workstation\u0000s1\u00001')).toEqual(imported)
    expect(reloaded.listSourceForks('s1')).toEqual([source])
    await reloaded.removeForkImport('workstation\u0000s1\u00001')
    expect(reloaded.getForkImport('workstation\u0000s1\u00001')).toBeUndefined()
    await reloaded.removeForkImport('missing')
  })

  it('round-trips fork origins, tracks notice injection, and removes them', async () => {
    const u = unit()
    const store = new NetworkStore(u as never)
    await store.load()
    const origin = {
      sessionId: 'child-1',
      source: { nodeId: 'workstation', nodeName: 'Workstation WSL', sessionId: 's1', title: 'Source', atSeq: 2 },
      ancestors: [{ nodeId: 'linux', nodeName: 'Linux', sessionId: 'root', title: 'Root', atSeq: 1 }],
      sharedId: 'dsh-lab',
      sourceCwd: '/work/win',
      targetCwd: '/work/mac',
      sourceCategory: '网络',
      sourcePreset: 'coding',
      createdAt: 200,
      noticeInjected: false,
    }
    await store.recordForkOrigin(origin)
    expect(store.getForkOrigin('child-1')).toEqual(origin)
    expect(await store.markForkOriginNotice('child-1', true)).toMatchObject({ noticeInjected: true })
    expect(await store.markForkOriginNotice('child-1', true)).toMatchObject({ noticeInjected: true })
    expect(await store.markForkOriginNotice('missing', true)).toBeUndefined()
    const reloaded = new NetworkStore(unit({ origins: u.records.get('forks:origins') }) as never)
    await reloaded.load()
    expect(reloaded.getForkOrigin('child-1')).toEqual({ ...origin, noticeInjected: true })
    await reloaded.removeForkOrigin('child-1')
    expect(reloaded.getForkOrigin('child-1')).toBeUndefined()
    await reloaded.removeForkOrigin('missing')
  })

  it('quarantines malformed fork origins independently', async () => {
    const u = unit({ origins: { schemaVersion: 3, origins: { bad: { sessionId: 'x' } } } })
    const store = new NetworkStore(u as never)
    await store.load()
    expect(store.recovered).toBe(true)
    expect(store.recoveryReason).toMatch(/fork origin/i)
    expect(store.getForkOrigin('bad')).toBeUndefined()
  })

  it('quarantines a malformed fork record without touching other sections', async () => {
    const u = unit({
      imports: { schemaVersion: 3, imports: { bad: { sourceNode: 1 } } },
      sources: { schemaVersion: 3, sources: {} },
    })
    const store = new NetworkStore(u as never)
    await store.load()
    expect(store.recovered).toBe(true)
    expect(store.recoveryReason).toMatch(/fork imports/i)
    expect(store.listSourceForks()).toEqual([])
  })

  it('generates and persists a first-use identity and loads it back', async () => {
    const u = unit()
    const store = new NetworkStore(u as never)
    await expect(store.ensureIdentity()).rejects.toThrow('not loaded')
    await store.load()
    expect(store.getIdentity()).toBeUndefined()
    const identity = await store.ensureIdentity()
    expect(identity.nodeId).toBe(deriveNodeId(identity.publicKeyHex))
    expect(identity.nodeId).toMatch(/^[0-9a-f]{16}$/)
    expect(await store.ensureIdentity()).toBe(identity)
    await store.close()
    expect(u.close).toHaveBeenCalled()
    const reloaded = new NetworkStore(unit({ identity: u.records.get('identity:identity') }) as never)
    await reloaded.load()
    expect(reloaded.getIdentity()).toEqual(identity)
  })

  it('quarantines a corrupted or old-schema identity and generates a new one', async () => {
    const bad = { schemaVersion: 1, identity: generateIdentity() }
    const u = unit({ identity: bad })
    const store = new NetworkStore(u as never)
    await store.load()
    expect(store.recovered).toBe(true)
    expect(store.recoveryReason).toMatch(/identity/i)
    expect(store.getIdentity()).toBeUndefined()
    expect(u.putRecord).toHaveBeenCalledWith('identity', expect.stringMatching(/^identity-corrupt-\d+$/), bad)
    const fresh = await store.ensureIdentity()
    expect(fresh.publicKeyHex).toHaveLength(64)
  })

  it('persists and orders gateway members', async () => {
    const u = unit()
    const store = new NetworkStore(u as never)
    await store.load()
    expect(store.listGatewayMembers()).toEqual([])
    await store.upsertGatewayMember(
      member({ nodeId: OTHER_ID, publicKeyHex: OTHER_PUB, joinedAt: 20, state: 'pending' }),
    )
    await store.upsertGatewayMember(member({ nodeId: NODE_ID, joinedAt: 10 }))
    expect(store.listGatewayMembers().map((m) => m.nodeId)).toEqual([NODE_ID, OTHER_ID])
    await store.upsertGatewayMember(member({ state: 'paused', updatedAt: 5 }))
    expect(store.getGatewayMember(NODE_ID)?.state).toBe('paused')
    const reloaded = new NetworkStore(unit({ members: u.records.get('gateway:members') }) as never)
    await reloaded.load()
    expect(reloaded.listGatewayMembers()).toHaveLength(2)
    await reloaded.removeGatewayMember(NODE_ID)
    expect(reloaded.getGatewayMember(NODE_ID)).toBeUndefined()
    await reloaded.removeGatewayMember('missing')
  })

  it('quarantines invalid gateway members and trust pins', async () => {
    const u = unit({ members: { schemaVersion: 3, members: { bad: member({ nodeId: 'NOTHEX' }) } } })
    const store = new NetworkStore(u as never)
    await store.load()
    expect(store.recovered).toBe(true)
    expect(store.listGatewayMembers()).toEqual([])
    const u2 = unit({ pins: { schemaVersion: 3, pins: { bad: pin({ publicKeyHex: 'zz' }) } } })
    const uMismatch = unit({ members: { schemaVersion: 3, members: { bad: member({ nodeId: OTHER_ID }) } } })
    const mismatchStore = new NetworkStore(uMismatch as never)
    await mismatchStore.load()
    expect(mismatchStore.recovered).toBe(true)
    expect(mismatchStore.listGatewayMembers()).toEqual([])
    const store2 = new NetworkStore(u2 as never)
    await store2.load()
    expect(store2.listTrustPins()).toEqual([])
    const u3 = unit({ pins: { schemaVersion: 3, pins: [] } })
    const store3 = new NetworkStore(u3 as never)
    await store3.load()
    expect(store3.recovered).toBe(true)
  })

  it('persists the automatic-switch preference and defaults older pins to eligible', async () => {
    const u = unit()
    const store = new NetworkStore(u as never)
    await store.load()
    await store.setTrustPin(pin())
    expect(store.getTrustPin(NODE_ID)?.autoSwitch).toBe(true)
    await store.setTrustPin(pin({ autoSwitch: false }))
    expect(store.getTrustPin(NODE_ID)).toMatchObject({ autoSwitch: false, trusted: true })
    const reloaded = new NetworkStore(unit({ pins: u.records.get('trust:pins') }) as never)
    await reloaded.load()
    expect(reloaded.getTrustPin(NODE_ID)?.autoSwitch).toBe(false)

    const legacy = pin() as unknown as Record<string, unknown>
    delete legacy.autoSwitch
    const legacyStore = new NetworkStore(unit({ pins: { schemaVersion: 3, pins: { [NODE_ID]: legacy } } }) as never)
    await legacyStore.load()
    expect(legacyStore.getTrustPin(NODE_ID)?.autoSwitch).toBe(true)

    const storedFalse = new NetworkStore(
      unit({ pins: { schemaVersion: 3, pins: { [NODE_ID]: { ...legacy, autoSwitch: false } } } }) as never,
    )
    await storedFalse.load()
    expect(storedFalse.getTrustPin(NODE_ID)?.autoSwitch).toBe(false)

    const invalid = new NetworkStore(
      unit({ pins: { schemaVersion: 3, pins: { [NODE_ID]: { ...legacy, autoSwitch: 1 } } } }) as never,
    )
    await invalid.load()
    expect(invalid.recovered).toBe(true)
    expect(invalid.listTrustPins()).toEqual([])
  })

  it('persists and sorts TOFU trust pins', async () => {
    const u = unit()
    const store = new NetworkStore(u as never)
    await store.load()
    expect(store.listTrustPins()).toEqual([])
    await store.setTrustPin(pin({ nodeId: OTHER_ID, publicKeyHex: OTHER_PUB }))
    await store.setTrustPin(pin({ nodeId: NODE_ID, displayName: 'workstation' }))
    expect(store.listTrustPins().map((p) => p.nodeId)).toEqual([NODE_ID, OTHER_ID].sort())
    await store.setTrustPin(pin({ nodeId: NODE_ID, disabled: true, updatedAt: 9 }))
    expect(store.getTrustPin(NODE_ID)).toMatchObject({ displayName: 'mac', disabled: true, updatedAt: 9 })
    const reloaded = new NetworkStore(unit({ pins: u.records.get('trust:pins') }) as never)
    await reloaded.load()
    expect(reloaded.getTrustPin(NODE_ID)?.disabled).toBe(true)
    await reloaded.removeTrustPin(NODE_ID)
    expect(reloaded.getTrustPin(NODE_ID)).toBeUndefined()
    await reloaded.removeTrustPin('missing')
  })
})
