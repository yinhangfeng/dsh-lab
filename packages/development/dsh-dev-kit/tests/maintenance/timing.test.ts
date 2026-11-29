import { describe, expect, it } from 'vitest'
import {
  describeTiming,
  nextOccurrence,
  occurrenceWindow,
  validateTiming,
  type TimingConfig,
} from '../../src/maintenance/timing.js'

const HOST = 'Asia/Shanghai'
const at = (iso: string): number => Date.parse(iso)

function timing(overrides: Partial<TimingConfig> = {}): TimingConfig {
  return {
    kind: 'daily',
    time: '02:00',
    weekdays: [],
    expression: '',
    everySeconds: 86_400,
    at: '',
    afterSeconds: 3600,
    timeZone: '',
    ...overrides,
  }
}

describe('validateTiming', () => {
  it('accepts every supported kind', () => {
    expect(validateTiming(timing())).toBeUndefined()
    expect(validateTiming(timing({ kind: 'weekly', weekdays: [1, 3, 5] }))).toBeUndefined()
    expect(validateTiming(timing({ kind: 'cron', expression: '0 2 * * 1-5', timeZone: HOST }))).toBeUndefined()
    expect(
      validateTiming(
        timing({ kind: 'rrule', expression: 'DTSTART;TZID=Asia/Shanghai:20261122T020000\nRRULE:FREQ=WEEKLY' }),
      ),
    ).toBeUndefined()
    expect(validateTiming(timing({ kind: 'every', everySeconds: 3600 }))).toBeUndefined()
    expect(validateTiming(timing({ kind: 'at', at: '2026-11-22T02:00:00+08:00' }))).toBeUndefined()
    expect(validateTiming(timing({ kind: 'after', afterSeconds: 0 }))).toBeUndefined()
  })

  it('names the first unusable field', () => {
    expect(validateTiming(timing({ timeZone: 'Mars/Olympus' }))).toBe('invalid-time-zone:Mars/Olympus')
    expect(validateTiming(timing({ time: '2:00' }))).toBe('invalid-time:2:00')
    expect(validateTiming(timing({ kind: 'weekly', weekdays: [] }))).toBe('invalid-weekdays')
    expect(validateTiming(timing({ kind: 'weekly', weekdays: [1, 1] }))).toBe('invalid-weekdays')
    expect(validateTiming(timing({ kind: 'weekly', weekdays: [0] }))).toBe('invalid-weekdays')
    expect(validateTiming(timing({ kind: 'cron', expression: '0 2 * *', timeZone: HOST }))).toContain('invalid-cron')
    expect(validateTiming(timing({ kind: 'rrule', expression: 'not a rule' }))).toContain('invalid-rrule')
    expect(validateTiming(timing({ kind: 'every', everySeconds: 5 }))).toBe('invalid-every')
    expect(validateTiming(timing({ kind: 'at', at: 'tomorrow' }))).toBe('invalid-at:tomorrow')
    expect(validateTiming(timing({ kind: 'after', afterSeconds: -1 }))).toBe('invalid-after')
  })
})

describe('describeTiming', () => {
  it('renders one line per kind', () => {
    expect(describeTiming(timing())).toBe('daily 02:00')
    expect(describeTiming(timing({ timeZone: HOST }))).toBe(`daily 02:00 ${HOST}`)
    expect(describeTiming(timing({ kind: 'weekly', weekdays: [1, 3] }))).toBe('weekly 1,3 at 02:00')
    expect(describeTiming(timing({ kind: 'cron', expression: '0 2 * * *' }))).toBe('cron "0 2 * * *"')
    expect(describeTiming(timing({ kind: 'rrule', expression: 'x' }))).toBe('rrule')
    expect(describeTiming(timing({ kind: 'every', everySeconds: 3600 }))).toBe('every 3600s')
    expect(describeTiming(timing({ kind: 'at', at: '2026-11-22T02:00:00+08:00' }))).toBe('at 2026-11-22T02:00:00+08:00')
    expect(describeTiming(timing({ kind: 'after', afterSeconds: 60 }))).toBe('after 60s')
  })
})

describe('nextOccurrence', () => {
  it('finds the next local daily instant', () => {
    const next = nextOccurrence(timing({ timeZone: HOST }), at('2026-11-21T00:30:00+08:00'), 0, HOST)
    expect(new Date(next!).toISOString()).toBe('2026-11-20T18:00:00.000Z')
  })

  it('rolls to the next day once today’s time has passed', () => {
    const next = nextOccurrence(timing({ timeZone: HOST }), at('2026-11-21T03:00:00+08:00'), 0, HOST)
    expect(new Date(next!).toISOString()).toBe('2026-11-21T18:00:00.000Z')
  })

  it('honours the configured weekdays', () => {
    // 2026-11-21 is a Saturday; weekdays-only must land on Monday the 23rd.
    const next = nextOccurrence(
      timing({ kind: 'weekly', weekdays: [1, 2, 3, 4, 5], timeZone: HOST }),
      at('2026-11-21T03:00:00+08:00'),
      0,
      HOST,
    )
    expect(new Date(next!).toISOString()).toBe('2026-11-22T18:00:00.000Z')
  })

  it('delegates cron and rrule to the Host parser', () => {
    const cron = nextOccurrence(
      timing({ kind: 'cron', expression: '0 2 * * *', timeZone: HOST }),
      at('2026-11-21T03:00:00+08:00'),
      0,
      HOST,
    )
    expect(new Date(cron!).toISOString()).toBe('2026-11-21T18:00:00.000Z')

    const rrule = nextOccurrence(
      timing({ kind: 'rrule', expression: 'DTSTART;TZID=Asia/Shanghai:20261122T020000\nRRULE:FREQ=DAILY' }),
      at('2026-11-21T03:00:00+08:00'),
      0,
      HOST,
    )
    expect(rrule).toBeDefined()
  })

  it('anchors every and after on the first evaluation', () => {
    const anchor = at('2026-11-21T03:00:00+08:00')
    expect(nextOccurrence(timing({ kind: 'every', everySeconds: 3600 }), anchor + 60_000, anchor, HOST)).toBe(
      anchor + 3_600_000,
    )
    expect(nextOccurrence(timing({ kind: 'after', afterSeconds: 120 }), anchor, anchor, HOST)).toBe(anchor + 120_000)
    expect(nextOccurrence(timing({ kind: 'after', afterSeconds: 120 }), anchor + 200_000, anchor, HOST)).toBeUndefined()
  })

  it('drops a one-shot at instant that already passed', () => {
    expect(
      nextOccurrence(timing({ kind: 'at', at: '2026-11-21T02:00:00+08:00' }), at('2026-11-21T03:00:00+08:00'), 0, HOST),
    ).toBeUndefined()
  })
})

describe('occurrenceWindow', () => {
  const daily = timing({ timeZone: HOST })

  it('opens for windowMinutes after the occurrence', () => {
    const inside = occurrenceWindow(daily, at('2026-11-21T03:00:00+08:00'), 120, 0, HOST)
    expect(inside.open).toBe(true)
    expect(inside.occurrenceId).toBe('2026-11-20T18:00:00.000Z')
    expect(inside.closesInMs).toBe(60 * 60_000)
  })

  it('is closed before the occurrence and after the window', () => {
    expect(occurrenceWindow(daily, at('2026-11-21T01:30:00+08:00'), 120, 0, HOST).open).toBe(false)
    expect(occurrenceWindow(daily, at('2026-11-21T04:30:00+08:00'), 120, 0, HOST).open).toBe(false)
  })

  it('treats a zero window as the instant only', () => {
    expect(occurrenceWindow(daily, at('2026-11-21T02:00:00+08:00'), 0, 0, HOST).open).toBe(true)
    expect(occurrenceWindow(daily, at('2026-11-21T02:01:00+08:00'), 0, 0, HOST).open).toBe(false)
  })

  it('reports the local minute for the decision log', () => {
    expect(occurrenceWindow(daily, at('2026-11-21T03:15:00+08:00'), 120, 0, HOST).minuteOfDay).toBe(195)
  })
})
