import { describe, expect, it } from 'vitest'
import { isValidTimeZone, localClock, localWeekday, parseClock, sameLocalDay } from '../../src/maintenance/window.js'

const SHANGHAI = 'Asia/Shanghai'
const at = (iso: string): Date => new Date(iso)

describe('localWeekday', () => {
  it('reports ISO weekdays in the requested zone', () => {
    // 2026-11-21 is a Saturday.
    expect(localWeekday(at('2026-11-21T12:00:00+08:00'), SHANGHAI)).toBe(6)
    expect(localWeekday(at('2026-11-22T12:00:00+08:00'), SHANGHAI)).toBe(7)
    expect(localWeekday(at('2026-11-23T12:00:00+08:00'), SHANGHAI)).toBe(1)
  })

  it('follows the zone across a date boundary', () => {
    expect(localWeekday(at('2026-11-21T20:00:00Z'), SHANGHAI)).toBe(7)
    expect(localWeekday(at('2026-11-21T20:00:00Z'), 'UTC')).toBe(6)
  })
})

describe('parseClock', () => {
  it('parses valid wall-clock values', () => {
    expect(parseClock('00:00')).toBe(0)
    expect(parseClock('02:30')).toBe(150)
    expect(parseClock('23:59')).toBe(1439)
  })

  it('rejects malformed values', () => {
    for (const value of ['', '2:30', '24:00', '02:60', '0200', 'ab:cd', '02:3']) {
      expect(parseClock(value)).toBeUndefined()
    }
  })
})

describe('isValidTimeZone', () => {
  it('accepts the empty zone and real zones', () => {
    expect(isValidTimeZone('')).toBe(true)
    expect(isValidTimeZone(SHANGHAI)).toBe(true)
  })

  it('rejects unknown zones', () => {
    expect(isValidTimeZone('Mars/Olympus')).toBe(false)
  })
})

describe('localClock', () => {
  it('reports the local day and minute of day', () => {
    expect(localClock(at('2026-11-21T02:30:00+08:00'), SHANGHAI)).toEqual({ dayKey: '2026-11-21', minuteOfDay: 150 })
  })

  it('crosses the UTC day boundary with the zone', () => {
    expect(localClock(at('2026-11-20T16:30:00Z'), SHANGHAI).dayKey).toBe('2026-11-21')
    expect(localClock(at('2026-11-20T16:30:00Z'), 'UTC').dayKey).toBe('2026-11-20')
  })

  it('treats midnight as minute zero', () => {
    expect(localClock(at('2026-11-21T00:00:00+08:00'), SHANGHAI).minuteOfDay).toBe(0)
  })
})

describe('sameLocalDay', () => {
  it('compares days inside one zone', () => {
    const a = Date.parse('2026-11-21T00:30:00+08:00')
    const b = Date.parse('2026-11-21T23:30:00+08:00')
    expect(sameLocalDay(a, b, SHANGHAI)).toBe(true)
    expect(sameLocalDay(a, b, 'UTC')).toBe(false)
  })
})
