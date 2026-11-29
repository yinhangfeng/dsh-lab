/**
 * When an idle restart may happen.
 *
 * The timing vocabulary mirrors Host Schedule: the same seven authority types (`daily`,
 * `weekly`, `cron`, `rrule`, `every`, `at`, `after`) resolve to concrete instants. A restart
 * is not one instant though — an instant that lands on a busy Host would be lost — so each
 * occurrence opens a window of `windowMinutes` during which the idle check keeps retrying.
 *
 * Cron and RRULE parsing come from `@deepseek-ai/dsh-util-time`, the parser Host Schedule
 * uses, so an expression means exactly what it means there.
 */

import z from '@deepseek-ai/schemastery'
import { Cron, RRule } from '@deepseek-ai/dsh-util-time'
import { isValidTimeZone, localClock, localWeekday, parseClock } from './window.js'

export type TimingKind = 'daily' | 'weekly' | 'cron' | 'rrule' | 'every' | 'at' | 'after'

export interface TimingConfig {
  kind: TimingKind
  /** `daily` and `weekly`: local `HH:mm`. */
  time: string
  /** `weekly`: ISO weekdays, Monday 1 through Sunday 7. */
  weekdays: readonly number[]
  /** `cron`: five numeric fields; `rrule`: one DTSTART line then one RRULE line. */
  expression: string
  /** `every`: fixed interval in seconds, at least 60. */
  everySeconds: number
  /** `at`: one RFC 3339 instant with an explicit offset. */
  at: string
  /** `after`: seconds from the first evaluation of this configuration. */
  afterSeconds: number
  /** Zone for `daily`, `weekly` and `cron`; empty uses the Host zone. */
  timeZone: string
}

/** Schema for one timing block; the interface above is the read shape. */
export const TimingConfigSchema = z.object({
  kind: z
    .union([
      z.const('daily'),
      z.const('weekly'),
      z.const('cron'),
      z.const('rrule'),
      z.const('every'),
      z.const('at'),
      z.const('after'),
    ])
    .default('daily'),
  time: z.string().default('02:00'),
  weekdays: z.array(z.number().step(1).min(1).max(7)).default([]),
  expression: z.string().default(''),
  everySeconds: z.number().step(1).min(60).max(31_536_000).default(86_400),
  at: z.string().default(''),
  afterSeconds: z.number().step(1).min(0).max(31_536_000).default(3600),
  timeZone: z.string().default(''),
})

const MINUTE = 60_000
const DAY = 86_400_000
/** Guard against a rule that matches nothing inside a bounded search. */
const WEEKDAY_SEARCH_DAYS = 8

/** Validate one timing block; a reason code names the first unusable field. */
export function validateTiming(timing: TimingConfig): string | undefined {
  if (!isValidTimeZone(timing.timeZone)) return `invalid-time-zone:${timing.timeZone}`
  switch (timing.kind) {
    case 'daily':
    case 'weekly':
      if (parseClock(timing.time) === undefined) return `invalid-time:${timing.time}`
      if (timing.kind === 'weekly') {
        const unique = new Set(timing.weekdays)
        if (timing.weekdays.length === 0 || unique.size !== timing.weekdays.length) return 'invalid-weekdays'
        if (timing.weekdays.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) return 'invalid-weekdays'
      }
      return undefined
    case 'cron': {
      const parsed = Cron.parse(timing.expression, timing.timeZone === '' ? 'UTC' : timing.timeZone)
      return parsed.kind === 'accepted' ? undefined : `invalid-cron:${parsed.reason}`
    }
    case 'rrule': {
      const parsed = RRule.parse(timing.expression)
      return parsed.kind === 'accepted' ? undefined : `invalid-rrule:${parsed.reason}`
    }
    case 'every':
      return Number.isInteger(timing.everySeconds) && timing.everySeconds >= 60 ? undefined : 'invalid-every'
    case 'at':
      return Number.isFinite(Date.parse(timing.at)) ? undefined : `invalid-at:${timing.at}`
    case 'after':
      return Number.isInteger(timing.afterSeconds) && timing.afterSeconds >= 0 ? undefined : 'invalid-after'
  }
}

/** One-line description used by logs, the status route and the settings help. */
export function describeTiming(timing: TimingConfig): string {
  switch (timing.kind) {
    case 'daily':
      return `daily ${timing.time}${timing.timeZone === '' ? '' : ` ${timing.timeZone}`}`
    case 'weekly':
      return `weekly ${timing.weekdays.join(',')} at ${timing.time}${timing.timeZone === '' ? '' : ` ${timing.timeZone}`}`
    case 'cron':
      return `cron "${timing.expression}"${timing.timeZone === '' ? '' : ` ${timing.timeZone}`}`
    case 'rrule':
      return 'rrule'
    case 'every':
      return `every ${timing.everySeconds}s`
    case 'at':
      return `at ${timing.at}`
    case 'after':
      return `after ${timing.afterSeconds}s`
  }
}

/** Next local instant whose wall clock matches `time`, strictly after `after`. */
function nextLocalTime(after: number, time: string, timeZone: string): number | undefined {
  const target = parseClock(time)
  if (target === undefined) return undefined
  const current = localClock(new Date(after), timeZone).minuteOfDay
  let candidate = after + ((target - current + 1440) % 1440) * MINUTE
  candidate -= candidate % MINUTE
  if (candidate <= after) candidate += DAY
  // A DST shift can move the wall clock off the target; re-align a bounded number of times.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const observed = localClock(new Date(candidate), timeZone).minuteOfDay
    if (observed === target) return candidate
    candidate += ((target - observed + 1440) % 1440 || 1440) * MINUTE
  }
  return undefined
}

/**
 * Resolve the next occurrence strictly after `after`.
 * @param timing - validated timing block.
 * @param after - exclusive lower bound in epoch milliseconds.
 * @param anchor - when this configuration was first evaluated; `every` and `after` count from it.
 * @param hostZone - the zone used when the block names none.
 * @returns the next instant, or undefined when a one-shot already elapsed.
 */
export function nextOccurrence(
  timing: TimingConfig,
  after: number,
  anchor: number,
  hostZone: string,
): number | undefined {
  const zone = timing.timeZone === '' ? hostZone : timing.timeZone
  switch (timing.kind) {
    case 'daily':
      return nextLocalTime(after, timing.time, zone)
    case 'weekly': {
      let cursor = after
      for (let day = 0; day < WEEKDAY_SEARCH_DAYS; day += 1) {
        const candidate = nextLocalTime(cursor, timing.time, zone)
        if (candidate === undefined) return undefined
        if (timing.weekdays.includes(localWeekday(new Date(candidate), zone))) return candidate
        cursor = candidate
      }
      return undefined
    }
    case 'cron': {
      const parsed = Cron.parse(timing.expression, zone)
      if (parsed.kind !== 'accepted') return undefined
      const next = parsed.rule.next(after)
      return next === undefined ? undefined : Date.parse(next)
    }
    case 'rrule': {
      const parsed = RRule.parse(timing.expression)
      if (parsed.kind !== 'accepted') return undefined
      const next = parsed.rule.next(after)
      return next === undefined ? undefined : Date.parse(next)
    }
    case 'every': {
      const step = timing.everySeconds * 1000
      const elapsed = after - anchor
      return anchor + (Math.floor(elapsed / step) + 1) * step
    }
    case 'at': {
      const instant = Date.parse(timing.at)
      return Number.isFinite(instant) && instant > after ? instant : undefined
    }
    case 'after': {
      const instant = anchor + timing.afterSeconds * 1000
      return instant > after ? instant : undefined
    }
  }
}

/** The occurrence window that contains `now`, if any. */
export interface OccurrenceWindow {
  open: boolean
  /** Canonical occurrence identity; also the once-per-occurrence key. */
  occurrenceId: string | null
  /** Milliseconds until this window closes; null outside a window. */
  closesInMs: number | null
  /** Local minute of day at `now`, kept for the decision log. */
  minuteOfDay: number
}

/**
 * Decide whether `now` falls inside a retry window opened by an occurrence.
 * @param timing - validated timing block.
 * @param now - instant under evaluation.
 * @param windowMinutes - how long each occurrence stays open; zero means the instant only.
 * @param anchor - first evaluation of this configuration.
 * @param hostZone - zone used when the block names none.
 * @returns the window state the decision machine consumes.
 */
export function occurrenceWindow(
  timing: TimingConfig,
  now: number,
  windowMinutes: number,
  anchor: number,
  hostZone: string,
): OccurrenceWindow {
  const zone = timing.timeZone === '' ? hostZone : timing.timeZone
  const minuteOfDay = localClock(new Date(now), zone).minuteOfDay
  const span = Math.max(0, windowMinutes) * MINUTE
  // Look back one window: the only occurrence that can still be open started no earlier.
  const candidate = nextOccurrence(timing, now - span - 1, anchor, hostZone)
  if (candidate === undefined || candidate > now) {
    return { open: false, occurrenceId: null, closesInMs: null, minuteOfDay }
  }
  const closesInMs = candidate + span - now
  if (closesInMs < 0) return { open: false, occurrenceId: null, closesInMs: null, minuteOfDay }
  return { open: true, occurrenceId: new Date(candidate).toISOString(), closesInMs, minuteOfDay }
}
