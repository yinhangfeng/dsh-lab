import { describe, expect, it, vi } from 'vitest'
import { CommandStore } from '../../src/quick-commands/store.js'
import { COMMAND_LIMITS, type QuickCommand } from '../../src/quick-commands/types.js'

const command = (id: string, patch: Partial<QuickCommand> = {}): QuickCommand => ({
  id,
  kind: 'prompt',
  title: `T-${id}`,
  body: 'body',
  tags: [],
  uses: 0,
  createdAt: 10,
  updatedAt: 10,
  ...patch,
})

function unit(seed?: unknown) {
  const records = new Map<string, unknown>()
  if (seed !== undefined) records.set('library', seed)
  return {
    records,
    loadAll: async () => ({ tables: { commands: Object.fromEntries(records) } }),
    putRecord: vi.fn(async (table: string, key: string, value: unknown) => {
      records.set(key, structuredClone(value))
    }),
    deleteRecord: vi.fn(async (_table: string, key: string) => {
      records.delete(key)
    }),
    close: vi.fn(async () => {}),
  }
}

describe('quick command store', () => {
  it('round-trips commands through one owned record', async () => {
    const u = unit(),
      store = new CommandStore(u as never)
    await store.load()
    expect(store.list()).toHaveLength(0)
    await store.save(command('qcAAAAAAAAAAAA'))
    expect(store.find('qcAAAAAAAAAAAA')?.title).toBe('T-qcAAAAAAAAAAAA')
    expect(u.putRecord).toHaveBeenCalledTimes(1)

    const reloaded = new CommandStore(unit(u.records.get('library')) as never)
    await reloaded.load()
    expect(reloaded.list()).toHaveLength(1)
  })

  it('refuses to load a corrupted library instead of dropping records', async () => {
    const store = new CommandStore(unit({ schemaVersion: 1, commands: [{ id: 'bad' }] }) as never)
    await expect(store.load()).rejects.toThrow('Invalid Dev Kit quick command library')
    const wrongVersion = new CommandStore(unit({ schemaVersion: 2, commands: [] }) as never)
    await expect(wrongVersion.load()).rejects.toThrow()
  })

  it('enforces the library capacity', async () => {
    const commands = Array.from({ length: COMMAND_LIMITS.commands }, (_, index) =>
      command(`qc${String(index).padStart(12, '0')}`),
    )
    const store = new CommandStore(unit({ schemaVersion: 1, commands }) as never)
    await store.load()
    await expect(store.save(command('qcZZZZZZZZZZZZ'))).rejects.toThrow('capacity')
    expect(store.list()).toHaveLength(COMMAND_LIMITS.commands)
  })

  it('keeps the previous snapshot when a write fails', async () => {
    const u = unit()
    await new CommandStore(u as never).load()
    const store = new CommandStore(u as never)
    await store.load()
    await store.save(command('qcAAAAAAAAAAAA'))
    u.putRecord.mockRejectedValueOnce(new Error('disk'))
    await expect(store.save(command('qcBBBBBBBBBBBB'))).rejects.toThrow()
    expect(store.find('qcBBBBBBBBBBBB')).toBeUndefined()
    expect(store.find('qcAAAAAAAAAAAA')).toBeDefined()
  })

  it('counts uses without changing content and removes on request', async () => {
    const u = unit(),
      store = new CommandStore(u as never)
    await store.load()
    await store.save(command('qcAAAAAAAAAAAA'))
    await store.touch('qcAAAAAAAAAAAA')
    expect(store.find('qcAAAAAAAAAAAA')?.uses).toBe(1)
    expect(store.find('qcAAAAAAAAAAAA')?.updatedAt).toBe(10)
    await store.touch('qcMISSING00000')
    expect(store.list()).toHaveLength(1)
    expect(await store.remove('qcAAAAAAAAAAAA')).toBe(true)
    expect(await store.remove('qcAAAAAAAAAAAA')).toBe(false)
    expect(store.list()).toHaveLength(0)
  })

  it('refuses to write before the library was loaded', async () => {
    const store = new CommandStore(unit() as never)
    await expect(store.save(command('qcAAAAAAAAAAAA'))).rejects.toThrow('not loaded')
  })
})
