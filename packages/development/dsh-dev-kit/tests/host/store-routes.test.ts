import { describe, expect, it, vi } from 'vitest'
import type { KvUnit } from '@deepseek-ai/dsh-storage'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ActivityStore } from '../../src/directory-activity/store.js'
import { initialActivity } from '../../src/directory-activity/activity.js'
import { directoryRoute } from '../../src/directory-activity/routes.js'
import { ActivityNotFound } from '../../src/directory-activity/service.js'
import type { DirectorySnapshot } from '../../src/types.js'
import { UNIT_NAME_RE } from '@deepseek-ai/dsh-storage'

function memoryUnit(): KvUnit {
  const rows: Record<string, unknown> = {}
  return {
    loadAll: async () => ({ tables: { sessions: structuredClone(rows) }, global: null }),
    putRecord: vi.fn(async (_table, key, value) => {
      rows[key] = structuredClone(value)
    }),
    deleteRecord: async (_table, key) => {
      delete rows[key]
    },
    deleteRecords: async (_table, keys) => {
      keys.forEach((key) => {
        delete rows[key]
      })
    },
    setGlobal: async () => {},
    close: vi.fn(async () => {}),
  }
}
const state = (id = 'owner') =>
  initialActivity({ sessionId: id, workspaceRoot: '/w', inheritedEventCount: 0, sourceThroughSeq: -1, events: [] })
const snapshot: DirectorySnapshot = {
  schemaVersion: 1,
  sessionId: 'owner',
  workspaceRoot: '/w',
  agents: [],
  revision: 'a'.repeat(24),
  coverage: {
    status: 'complete',
    throughSeq: -1,
    sourceThroughSeq: -1,
    inheritedEventCount: 0,
    truncated: false,
    unknownExecutions: 0,
    unresolvedPaths: 0,
    notes: [],
  },
}

describe('versioned storage with safe keys and bounded durability', () => {
  it('uses the actual rc.1 storage unit grammar', () => {
    expect(UNIT_NAME_RE.test('dev_kit')).toBe(true)
    expect(UNIT_NAME_RE.test('dev-kit')).toBe(false)
  })
  it('survives restart, deduplicates unchanged writes and uses opaque safe keys', async () => {
    const unit = memoryUnit(),
      first = new ActivityStore(unit)
    await first.load()
    await first.put({ schemaVersion: 1, state: state('id/with unsafe:chars') })
    await first.put({ schemaVersion: 1, state: state('id/with unsafe:chars') })
    expect(unit.putRecord).toHaveBeenCalledTimes(1)
    expect(vi.mocked(unit.putRecord).mock.calls[0]?.[1]).toMatch(/^[a-z0-9]+$/)
    const second = new ActivityStore(unit)
    await second.load()
    expect(second.ids()).toEqual(['id/with unsafe:chars'])
    await second.remove('id/with unsafe:chars')
    expect(second.ids()).toEqual([])
    await first.close()
    expect(unit.close).toHaveBeenCalled()
  })
  it('does not begin a queued removal after its owner becomes invalid', async () => {
    const unit = memoryUnit()
    const store = new ActivityStore(unit)
    await store.load()
    await store.put({ schemaVersion: 1, state: state() })
    const put = unit.putRecord
    const remove = unit.deleteRecord
    unit.deleteRecord = vi.fn(remove)
    let release!: () => void
    let entered = false
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    unit.putRecord = vi.fn(async (...args: Parameters<KvUnit['putRecord']>) => {
      entered = true
      await gate
      await put(...args)
    })
    const write = store.put({ schemaVersion: 1, state: { ...state(), lastActivityTime: 2 } })
    await vi.waitFor(() => expect(entered).toBe(true))
    let valid = true
    const deletion = store.remove('owner', () => valid)
    valid = false
    release()
    await write
    await expect(deletion).resolves.toBe(false)
    expect(unit.deleteRecord).not.toHaveBeenCalled()
    expect(store.get('owner')?.state.lastActivityTime).toBe(2)
    const restored = new ActivityStore(unit)
    await restored.load()
    expect(restored.get('owner')?.state.lastActivityTime).toBe(2)
  })

  it('restores durable state if a removal loses its owner while deleteRecord is pending', async () => {
    const unit = memoryUnit()
    const store = new ActivityStore(unit)
    await store.load()
    await store.put({ schemaVersion: 1, state: state() })
    const remove = unit.deleteRecord
    let release!: () => void
    let entered = false
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    unit.deleteRecord = vi.fn(async (...args: Parameters<KvUnit['deleteRecord']>) => {
      entered = true
      await gate
      await remove(...args)
    })
    let valid = true
    const deletion = store.remove('owner', () => valid)
    await vi.waitFor(() => expect(entered).toBe(true))
    valid = false
    const write = store.put({ schemaVersion: 1, state: { ...state(), lastActivityTime: 3 } })
    release()
    await expect(deletion).resolves.toBe(false)
    await write
    expect(store.get('owner')?.state.lastActivityTime).toBe(3)
    const restored = new ActivityStore(unit)
    await restored.load()
    expect(restored.get('owner')?.state.lastActivityTime).toBe(3)
  })

  it('propagates failed deletion compensation and retries an identical durable cut', async () => {
    const unit = memoryUnit()
    const store = new ActivityStore(unit)
    await store.load()
    const original = { schemaVersion: 1 as const, state: state() }
    await store.put(original)
    let valid = true
    const remove = unit.deleteRecord
    unit.deleteRecord = async (...args) => {
      await remove(...args)
      valid = false
    }
    const put = unit.putRecord
    unit.putRecord = vi.fn().mockRejectedValueOnce(new Error('compensation failed')).mockImplementation(put)
    await expect(store.remove('owner', () => valid)).rejects.toThrow('compensation failed')
    expect(store.get('owner')).toBeDefined()
    await store.put(original)
    expect(unit.putRecord).toHaveBeenCalledTimes(2)
    const restored = new ActivityStore(unit)
    await restored.load()
    expect(restored.get('owner')).toBeDefined()
  })

  it('evicts the oldest session on capacity instead of failing the write', async () => {
    const unit = memoryUnit(),
      store = new ActivityStore(unit, 1)
    await store.load()
    await store.put({ schemaVersion: 1, state: state('a') })
    await store.put({ schemaVersion: 1, state: state('b') })
    // Capacity is a policy: the newest write wins and the loss is reported, not thrown.
    expect(store.ids()).toEqual(['b'])
    expect(store.skipped).toContain('evicted:a')
    expect(new ActivityStore(unit, 1).ids).toBeDefined()
  })
  it('quarantines a malformed record and keeps the rest of the index', async () => {
    const unit = memoryUnit(),
      store = new ActivityStore(unit)
    await store.load()
    await store.put({ schemaVersion: 1, state: state('a') })
    await unit.putRecord('sessions', 'malformed', {
      schemaVersion: 1,
      state: { sessionId: 'bad', facts: [], receipts: [], ownership: [] },
    })
    const restored = new ActivityStore(unit)
    // A derived index is rebuildable: an unreadable record must not make every Dev Kit
    // module unusable, and dropping it is surfaced rather than silent.
    await expect(restored.load()).resolves.toBeUndefined()
    expect(restored.ids()).toEqual(['a'])
    expect(restored.skipped).toContain('invalid:malformed')
    const remaining = await unit.loadAll()
    expect(remaining.tables.sessions).not.toHaveProperty('malformed')
  })
  it.each([-1, NaN, Infinity, '55'])('quarantines malformed persisted activity timestamps %s', async (time) => {
    const unit = memoryUnit()
    await unit.putRecord('sessions', 'bad', { schemaVersion: 1, state: { ...state(), lastActivityTime: time } })
    const store = new ActivityStore(unit)
    await expect(store.load()).resolves.toBeUndefined()
    expect(store.ids()).toEqual([])
    expect(store.skipped).toContain('invalid:bad')
  })
  it('persists positive write bits and rejects malformed flags without reinterpreting old records', async () => {
    const unit = memoryUnit(),
      store = new ActivityStore(unit),
      original = state()
    original.facts.push({
      key: 'write',
      sourceSeq: 0,
      time: 0,
      status: 'confirmed',
      incompleteShell: false,
      paths: [{ path: '/w/file', inputPath: '/w/file', evidence: 'file-path', written: true, writtenAt: 1000 }],
    })
    await store.put({ schemaVersion: 1, state: original })
    const restored = new ActivityStore(unit)
    await restored.load()
    expect(restored.get('owner')?.state.facts[0]?.paths[0]?.written).toBe(true)
    expect(restored.get('owner')?.state.facts[0]?.paths[0]?.writtenAt).toBe(1000)
    for (const written of [false, 'true', 1, null]) {
      await unit.putRecord('sessions', 'bad', {
        schemaVersion: 1,
        state: {
          ...state('bad'),
          facts: [{ ...original.facts[0], paths: [{ ...original.facts[0]!.paths[0], written }] }],
        },
      })
      const candidate = new ActivityStore(unit)
      await candidate.load()
      // The malformed flag never reinterprets an old record: it is dropped instead.
      expect(candidate.get('bad')).toBeUndefined()
      expect(candidate.skipped).toContain('invalid:bad')
      expect(candidate.get('owner')?.state.facts[0]?.paths[0]?.written).toBe(true)
    }
  })
  it('persists optional fact tool identity while accepting legacy absence and rejecting invalid types', async () => {
    const unit = memoryUnit()
    const store = new ActivityStore(unit)
    await store.load()
    const original = state()
    const fact = {
      key: 'call:old',
      tool: 'write',
      sourceSeq: 0,
      time: 0,
      status: 'confirmed' as const,
      incompleteShell: false,
      paths: [
        { path: '/w/file', inputPath: '/w/file', evidence: 'file-path' as const, written: true as const, writtenAt: 1 },
      ],
    }
    original.facts.push(fact)
    await store.put({ schemaVersion: 1, state: original })
    const restored = new ActivityStore(unit)
    await restored.load()
    expect(restored.get('owner')?.state.facts[0]?.tool).toBe('write')
    for (const tool of [null, 42, {}, 'bad\u0000tool']) {
      for (const field of ['facts', 'retainedFacts']) {
        await unit.putRecord('sessions', 'bad', {
          schemaVersion: 1,
          state: {
            ...state('bad'),
            [field]: [{ ...fact, tool }],
          },
        })
        const candidate = new ActivityStore(unit)
        await candidate.load()
        expect(candidate.get('bad')).toBeUndefined()
        expect(candidate.get('owner')?.state.facts[0]?.paths[0]?.written).toBe(true)
      }
    }
  })

  it('propagates failed durability and retries identical content', async () => {
    const unit = memoryUnit()
    let fail = true
    unit.putRecord = vi.fn(async () => {
      if (fail) {
        fail = false
        throw new Error('secret filesystem error')
      }
    })
    const store = new ActivityStore(unit)
    await store.load()
    await expect(store.put({ schemaVersion: 1, state: state() })).rejects.toThrow('Derived storage write failed')
    await store.put({ schemaVersion: 1, state: state() })
    expect(unit.putRecord).toHaveBeenCalledTimes(2)
  })
})

async function request(
  url = '/dev-kit/api/directories?sessionId=owner',
  method = 'GET',
  principal = 'owner',
  rejection?: 401 | 403,
  reader = vi.fn(async () => snapshot),
) {
  const response = { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() }
  const admission = rejection ? { rejection } : { peer: { principal: { kind: principal } } }
  await directoryRoute({ admit: () => admission } as never, { snapshot: reader })(
    { url, method, headers: {} } as IncomingMessage,
    response as unknown as ServerResponse,
  )
  return { response, reader }
}
describe('private authenticated read route', () => {
  it('refuses trust/auth and non-owner peers before any Session lookup', async () => {
    for (const [kind, rejection] of [
      ['owner', 401],
      ['owner', 403],
      ['viewer', undefined],
    ] as const) {
      const { response, reader } = await request(undefined, undefined, kind, rejection)
      expect(response.writeHead).toHaveBeenCalledWith(rejection ?? 403)
      expect(reader).not.toHaveBeenCalled()
    }
  })
  it.each([
    'sessionId=../private',
    'sessionId=owner&sessionId=other',
    'sessionId=owner&revision=bad',
    'revision=' + 'a'.repeat(24),
  ])('rejects unsafe query %s', (query) => {
    return request('/dev-kit/api/directories?' + query).then(({ response, reader }) => {
      expect(response.writeHead.mock.calls[0]?.[0]).toBe(400)
      expect(reader).not.toHaveBeenCalled()
    })
  })
  it('allows GET/HEAD but never mutation, emits opaque 304 and no-store', async () => {
    const get = await request()
    expect(get.response.writeHead.mock.calls[0]?.[0]).toBe(200)
    expect(get.response.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store')
    expect(JSON.parse(get.response.end.mock.calls[0]?.[0] as string)).toEqual(snapshot)
    const unchanged = await request('/dev-kit/api/directories?sessionId=owner&revision=' + snapshot.revision)
    expect(unchanged.response.writeHead).toHaveBeenCalledWith(304)
    expect(unchanged.response.end).toHaveBeenCalledWith()
    const head = await request(undefined, 'HEAD')
    expect(head.response.end).toHaveBeenCalledWith(undefined)
    const post = await request(undefined, 'POST')
    expect(post.response.writeHead).toHaveBeenCalledWith(405, { Allow: 'GET, HEAD' })
    expect(post.reader).not.toHaveBeenCalled()
  })
  it('returns fixed safe errors and distinguishes true deletion from transient failure', async () => {
    const missing = await request(
      undefined,
      undefined,
      undefined,
      undefined,
      vi.fn(async () => {
        throw new ActivityNotFound('private')
      }),
    )
    expect(missing.response.writeHead.mock.calls[0]?.[0]).toBe(404)
    const unavailable = await request(
      undefined,
      undefined,
      undefined,
      undefined,
      vi.fn(async () => {
        throw new Error('credential/secret')
      }),
    )
    expect(unavailable.response.writeHead.mock.calls[0]?.[0]).toBe(503)
    expect(unavailable.response.end.mock.calls[0]?.[0]).not.toContain('secret')
  })
})
