import { describe, expect, it } from 'vitest'
import { EXPANDED_GROUPS_KEY, readExpandedGroups, writeExpandedGroups } from '../src/client/settings-expansion.ts'

/** A storage stub: the module only ever touches one key, so a map is the whole surface. */
function memory(initial?: string) {
  const data = new Map<string, string>()
  if (initial !== undefined) data.set(EXPANDED_GROUPS_KEY, initial)
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    stored: () => data.get(EXPANDED_GROUPS_KEY),
  }
}

describe('DevKit settings expansion storage', () => {
  it('reads a missing or unavailable storage as everything collapsed', () => {
    expect(readExpandedGroups(undefined)).toEqual(new Set())
    expect(readExpandedGroups(memory())).toEqual(new Set())
  })

  it('round-trips the open groups in a stable order', () => {
    const storage = memory()
    writeExpandedGroups(new Set(['outline', 'code-server']), storage)
    expect(storage.stored()).toBe(JSON.stringify(['code-server', 'outline']))
    expect(readExpandedGroups(storage)).toEqual(new Set(['code-server', 'outline']))
  })

  it('keeps only string keys from a damaged or foreign payload', () => {
    for (const raw of ['not json', '{"outline":true}', 'null', '7'])
      expect(readExpandedGroups(memory(raw))).toEqual(new Set())
    expect(readExpandedGroups(memory('["outline",3,"","gwm",null]'))).toEqual(new Set(['outline', 'gwm']))
  })

  it('survives storage that refuses both reads and writes', () => {
    const blocked = {
      getItem() {
        throw new Error('blocked')
      },
      setItem() {
        throw new Error('blocked')
      },
    }
    expect(readExpandedGroups(blocked)).toEqual(new Set())
    expect(() => writeExpandedGroups(new Set(['outline']), blocked)).not.toThrow()
  })
})
