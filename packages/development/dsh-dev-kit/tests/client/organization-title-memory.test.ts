import { afterEach, describe, expect, it } from 'vitest'
import {
  clearRememberedSessionTitles,
  rememberedSessionTitle,
  recordSessionTitles,
} from '../../src/client/organization/title-memory.ts'

describe('remembered Session titles', () => {
  afterEach(() => clearRememberedSessionTitles())

  it('keeps the last delivered name and treats a missing projection as no news', () => {
    recordSessionTitles([
      ['a', 'First'],
      ['b', 'Second'],
    ])
    expect(rememberedSessionTitle('a')).toBe('First')
    // An empty title is a missing projection — the Host refuses empty renames — so it must not
    // erase the name the list already showed.
    recordSessionTitles([
      ['a', ''],
      ['b', 'Renamed'],
    ])
    expect(rememberedSessionTitle('a')).toBe('First')
    expect(rememberedSessionTitle('b')).toBe('Renamed')
    expect(rememberedSessionTitle('never-seen')).toBeUndefined()
  })

  it('forgets a Session the catalog no longer holds', () => {
    recordSessionTitles([
      ['a', 'First'],
      ['b', 'Second'],
    ])
    recordSessionTitles([['a', 'First']])
    expect(rememberedSessionTitle('a')).toBe('First')
    expect(rememberedSessionTitle('b')).toBeUndefined()
  })
})
