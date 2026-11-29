/**
 * Local wall-clock arithmetic.
 *
 * Only `Intl.DateTimeFormat` is used: a third-party time-zone database would add an
 * install-time dependency for one comparison, and `Intl` already tracks DST for the
 * Host's own zone data. Nothing here reads the clock; callers pass the instant.
 */

const CLOCK_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/
const formatters = new Map<string, Intl.DateTimeFormat>()

/** Parse `HH:mm` into minutes since local midnight, or undefined when malformed. */
export function parseClock(value: string): number | undefined {
  const match = CLOCK_PATTERN.exec(value)
  if (match === null) return undefined
  return Number(match[1]) * 60 + Number(match[2])
}

/** Whether the zone is usable by `Intl`; the empty string always means "Host zone". */
export function isValidTimeZone(timeZone: string): boolean {
  if (timeZone === '') return true
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
    return true
  } catch {
    return false
  }
}

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timeZone)
  if (cached !== undefined) return cached
  const created = new Intl.DateTimeFormat('en-US', {
    ...(timeZone === '' ? {} : { timeZone }),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  formatters.set(timeZone, created)
  return created
}

/** Local calendar day (`YYYY-MM-DD`) and minute of day for one instant. */
export function localClock(now: Date, timeZone: string): { dayKey: string; minuteOfDay: number } {
  let year = '0000',
    month = '01',
    day = '01',
    hour = '00',
    minute = '00'
  for (const part of formatterFor(timeZone).formatToParts(now)) {
    if (part.type === 'year') year = part.value
    else if (part.type === 'month') month = part.value
    else if (part.type === 'day') day = part.value
    else if (part.type === 'hour') hour = part.value
    else if (part.type === 'minute') minute = part.value
  }
  // Some ICU builds report midnight as hour 24 even under `h23`.
  return { dayKey: `${year}-${month}-${day}`, minuteOfDay: (Number(hour) % 24) * 60 + Number(minute) }
}

/** ISO weekday at one instant: Monday 1 through Sunday 7. */
export function localWeekday(now: Date, timeZone: string): number {
  let weekday = 'Mon'
  for (const part of formatterFor(timeZone).formatToParts(now)) {
    if (part.type === 'weekday') weekday = part.value
  }
  return ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(weekday) + 1
}

/** Whether two instants fall on the same local calendar day. */
export function sameLocalDay(a: number, b: number, timeZone: string): boolean {
  return localClock(new Date(a), timeZone).dayKey === localClock(new Date(b), timeZone).dayKey
}
