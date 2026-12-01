import { describe, expect, it, vi } from 'vitest'
import type { KvUnit } from '@deepseek-ai/dsh-storage'
import { REFERENCE_LIMITS, validStoredReferences, type StoredReferences } from '../../src/repositories/references.js'
import { RepositoryReferenceStore } from '../../src/repositories/references-store.js'

interface MemoryUnit extends KvUnit {
  /** Durable rows by table then key; the store must never alias what it handed over. */
  tables: Record<string, Record<string, unknown>>
  /** Every durable write in call order, so a test can count the picks that landed. */
  puts: Array<{ table: string; key: string; value: unknown }>
  closed: boolean
}

/**
 * In-memory KvUnit double: one table, durable across reopenings.
 *
 * Writes are deep copies and reads hand back a snapshot, so a store that kept a
 * reference into the medium would be caught here rather than in production.
 */
function memoryUnit(seed?: unknown): MemoryUnit {
  const tables: Record<string, Record<string, unknown>> = { references: {} }
  if (seed !== undefined) tables.references = { roots: structuredClone(seed) }
  const puts: MemoryUnit['puts'] = []
  const flags = { closed: false }
  return {
    tables,
    puts,
    get closed() {
      return flags.closed
    },
    loadAll: async () => ({ tables: structuredClone(tables), global: null }),
    putRecord: async (table, key, value) => {
      tables[table] ??= {}
      tables[table]![key] = structuredClone(value)
      puts.push({ table, key, value: structuredClone(value) })
    },
    deleteRecord: async (table, key) => {
      const rows = tables[table]
      if (rows) delete rows[key]
    },
    deleteRecords: async (table, keys) => {
      const rows = tables[table]
      if (rows) for (const key of keys) delete rows[key]
    },
    setGlobal: async () => {},
    close: vi.fn(async () => {
      flags.closed = true
    }),
  }
}

/** Read the one record the store owns back as the wire shape, asserting it is contract-valid. */
function persisted(medium: MemoryUnit): StoredReferences {
  const value = medium.tables.references?.['roots']
  expect(validStoredReferences(value)).toBe(true)
  return value as StoredReferences
}

describe('repository reference store', () => {
  it('answers an unknown workspace with no picks and writes nothing on load', async () => {
    const medium = memoryUnit()
    const store = new RepositoryReferenceStore(medium)
    await store.load()
    expect(store.list('/w')).toEqual([])
    expect(medium.puts).toEqual([])
    await store.close()
  })

  it('lists picks newest first and returns the list it just wrote', async () => {
    const store = new RepositoryReferenceStore(memoryUnit())
    await store.load()
    await store.record('/w', '/w/alpha', 1)
    await expect(store.record('/w', '/w/beta', 2)).resolves.toEqual(['/w/beta', '/w/alpha'])
    expect(store.list('/w')).toEqual(['/w/beta', '/w/alpha'])
  })

  it('moves a repeated pick to the top instead of storing it twice', async () => {
    const medium = memoryUnit()
    const store = new RepositoryReferenceStore(medium)
    await store.load()
    await store.record('/w', '/w/alpha', 1)
    await store.record('/w', '/w/beta', 2)
    await store.record('/w', '/w/alpha', 3)
    expect(store.list('/w')).toEqual(['/w/alpha', '/w/beta'])
    // The pick's own time is refreshed too: recency, not first sighting, orders the list.
    expect(persisted(medium).roots[0]?.entries).toEqual([
      { path: '/w/alpha', at: 3 },
      { path: '/w/beta', at: 2 },
    ])
  })

  it('keeps only the newest picks of one workspace', async () => {
    const medium = memoryUnit()
    const store = new RepositoryReferenceStore(medium)
    await store.load()
    for (let index = 0; index < REFERENCE_LIMITS.entries + 2; index += 1)
      await store.record('/w', `/w/pick-${index}`, index + 1)
    const paths = store.list('/w')
    expect(paths).toHaveLength(REFERENCE_LIMITS.entries)
    expect(paths[0]).toBe('/w/pick-25')
    expect(paths.at(-1)).toBe('/w/pick-2')
    expect(persisted(medium).roots[0]?.entries).toHaveLength(REFERENCE_LIMITS.entries)
  })

  it('keeps workspaces apart', async () => {
    const store = new RepositoryReferenceStore(memoryUnit())
    await store.load()
    await store.record('/one', '/one/alpha', 1)
    await store.record('/two', '/two/beta', 2)
    expect(store.list('/one')).toEqual(['/one/alpha'])
    expect(store.list('/two')).toEqual(['/two/beta'])
  })

  it('drops the least recently touched workspace past the workspace bound', async () => {
    const medium = memoryUnit()
    const store = new RepositoryReferenceStore(medium)
    await store.load()
    for (let index = 0; index < REFERENCE_LIMITS.roots + 1; index += 1)
      await store.record(`/w${index}`, `/w${index}/pick`, index + 1)
    // Nine workspaces were touched; the oldest pick evicts the whole oldest workspace.
    expect(store.list('/w0')).toEqual([])
    expect(store.list('/w8')).toEqual(['/w8/pick'])
    expect(persisted(medium).roots.map((bucket) => bucket.root)).toEqual([
      '/w8',
      '/w7',
      '/w6',
      '/w5',
      '/w4',
      '/w3',
      '/w2',
      '/w1',
    ])
  })

  it('persists one record the contract accepts and reloads it', async () => {
    const medium = memoryUnit()
    const store = new RepositoryReferenceStore(medium)
    await store.load()
    await store.record('/w', '/w/alpha', 1)
    await store.record('/w', '/w/beta', 2)
    expect(medium.puts.map((put) => `${put.table}/${put.key}`)).toEqual(['references/roots', 'references/roots'])
    expect(persisted(medium)).toEqual({
      schemaVersion: 1,
      roots: [
        {
          root: '/w',
          at: 2,
          entries: [
            { path: '/w/beta', at: 2 },
            { path: '/w/alpha', at: 1 },
          ],
        },
      ],
    })
    // A restart reads the same record back, so recency survives the process.
    const reopened = new RepositoryReferenceStore(medium)
    await reopened.load()
    expect(reopened.list('/w')).toEqual(['/w/beta', '/w/alpha'])
    await store.close()
    await reopened.close()
  })

  it('refuses a stored record that breaks the contract', async () => {
    const corrupt = [
      ['wrong schema version', { schemaVersion: 2, roots: [] }],
      [
        'too many entries in one workspace',
        {
          schemaVersion: 1,
          roots: [
            {
              root: '/w',
              at: 1,
              entries: Array.from({ length: REFERENCE_LIMITS.entries + 1 }, (_, index) => ({
                path: `/w/pick-${index}`,
                at: index,
              })),
            },
          ],
        },
      ],
      ['an unusable path', { schemaVersion: 1, roots: [{ root: '/w', at: 1, entries: [{ path: '', at: 1 }] }] }],
    ] as const
    for (const [label, seed] of corrupt) {
      const store = new RepositoryReferenceStore(memoryUnit(seed))
      // Trusting it would present another Host's or a tampered ranking as this Host's own.
      await expect(store.load(), label).rejects.toThrow(/Invalid Dev Kit repository references record/)
    }
  })

  it('refuses a pick before the record is loaded', async () => {
    const medium = memoryUnit()
    const store = new RepositoryReferenceStore(medium)
    await expect(store.record('/w', '/w/alpha', 1)).rejects.toThrow(/not loaded/)
    // The rejection happens before the durable write, so nothing reached the medium.
    expect(medium.puts).toEqual([])
  })

  it('serializes concurrent picks so none is lost', async () => {
    const medium = memoryUnit()
    const put = medium.putRecord
    // Widen the durable window: unserialized picks would all read the same starting map
    // and the last write would keep a single pick.
    medium.putRecord = async (table, key, value) => {
      await new Promise((resolve) => setTimeout(resolve, 1))
      await put(table, key, value)
    }
    const store = new RepositoryReferenceStore(medium)
    await store.load()
    await Promise.all(Array.from({ length: 10 }, (_, index) => store.record('/w', `/w/pick-${index}`, index + 1)))
    expect(medium.puts).toHaveLength(10)
    expect(persisted(medium).roots[0]?.entries.map((entry) => entry.path)).toEqual([
      '/w/pick-9',
      '/w/pick-8',
      '/w/pick-7',
      '/w/pick-6',
      '/w/pick-5',
      '/w/pick-4',
      '/w/pick-3',
      '/w/pick-2',
      '/w/pick-1',
      '/w/pick-0',
    ])
  })

  it('closes the storage unit after the last queued pick', async () => {
    const medium = memoryUnit()
    const store = new RepositoryReferenceStore(medium)
    await store.load()
    const pick = store.record('/w', '/w/alpha', 1)
    await store.close()
    await pick
    expect(medium.close).toHaveBeenCalledTimes(1)
    expect(medium.closed).toBe(true)
    // Close drained the queue, so the pick that was in flight is durable, not lost.
    expect(persisted(medium).roots[0]?.entries).toEqual([{ path: '/w/alpha', at: 1 }])
  })
})
