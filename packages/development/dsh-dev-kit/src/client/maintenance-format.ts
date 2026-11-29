/**
 * The idle-restart journal as one readable line.
 *
 * Kept out of the settings component because it is pure string work with no React in it:
 * the settings page imports it, and the tests read it directly without a DOM. A Host that
 * reports no record, or a record whose timestamp cannot be parsed, must still produce a
 * sentence — this line is informational and never blocks the page.
 */
import type { LocaleKey, Translate } from './locale.ts'

/** Host journal statuses a restart record can carry. */
const RESTART_STATUS_KEYS: Readonly<Record<string, LocaleKey>> = Object.freeze({
  planned: 'restartStatusPlanned',
  completed: 'restartStatusCompleted',
  failed: 'restartStatusFailed',
  refused: 'restartStatusRefused',
  abandoned: 'restartStatusAbandoned',
})

/**
 * Format a journal timestamp for the schedule's own clock.
 *
 * The record is an ISO instant; the page above it talks in the policy's time zone, so a
 * restart shown in the device's zone would disagree with the "02:00" the user typed. An
 * empty zone means "the Host's zone", which the client cannot know, so it falls back to the
 * device zone. An unusable zone or timestamp degrades instead of throwing.
 * @param iso - journal timestamp.
 * @param zone - IANA zone chosen in the policy, or empty for the Host's own.
 * @param locale - BCP 47 tag; the caller's UI language.
 * @returns the formatted local date and time, or an empty string when the timestamp is unreadable.
 */
export function formatRestartAt(iso: string, zone: string, locale?: string): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  // Follow the page's own language, not the browser's: the rest of this form is already in
  // that language, and a US-style date under Chinese labels reads as a bug.
  const tag = locale ?? (typeof document === 'undefined' ? undefined : document.documentElement?.lang || undefined)
  const shape: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }
  try {
    return new Intl.DateTimeFormat(tag, { ...shape, ...(zone === '' ? {} : { timeZone: zone }) }).format(at)
  } catch {
    return new Intl.DateTimeFormat(tag, shape).format(at)
  }
}

/**
 * One line describing the last restart the Host journaled.
 * @param t - locale lookup.
 * @param record - the journal's newest record, or null when there is none.
 * @param zone - the policy's zone, empty for the Host's own.
 * @param locale - BCP 47 tag; the caller's UI language.
 * @returns the localized line, always naming the record or its absence.
 */
export function lastRestartLine(
  t: Translate,
  record: { startedAt: string; status: string } | null,
  zone: string,
  locale?: string,
): string {
  const when = record === null ? '' : formatRestartAt(record.startedAt, zone, locale)
  // The label carries its own separator: Chinese uses a full-width colon, English a colon
  // and a space, and neither belongs hard-coded here.
  if (when === '') return t('restartLastAt').replace('{when}', t('restartLastNone'))
  const statusKey = record === null ? undefined : RESTART_STATUS_KEYS[record.status]
  return t('restartLastAt').replace('{when}', statusKey === undefined ? when : `${when} (${t(statusKey)})`)
}
