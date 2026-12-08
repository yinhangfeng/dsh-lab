import {
  checkSessionLog,
  SessionId,
  SessionLogOffset,
  SESSION_FORMAT_VERSION,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'

/**
 * Build a detached Session for tests.
 *
 * `0.3.0` removed `Session.create`: a Session is now constructed from its data, and the data
 * comes from a provider. Tests need the object, not the storage, so this builds the array-backed
 * data directly. The data service argument is only reached by fork, which these tests never do.
 */
export function makeSession(id: string, events: readonly SessionEvent[] = [], header?: SessionHeader): Session {
  const sessionId = SessionId(id)
  const complete: SessionHeader = header ?? {
    version: SESSION_FORMAT_VERSION,
    id: sessionId,
    createdAt: Date.now(),
    isSeeded: false,
  }
  const log = checkSessionLog(sessionId, complete, events, undefined, 'detached')
  return Session.fromData(new ArraySessionData(log, undefined as never), { mode: 'create' })
}

/**
 * Read-only data for a fake observation.
 *
 * `0.3.0` made `SessionObservation.data` required: an observation hands out the data it read
 * rather than only the events. Tests that build an observation by hand need one of these.
 */
export function makeSessionData(
  id: string,
  events: readonly SessionEvent[] = [],
  header?: SessionHeader,
  inheritedEventCount?: number,
) {
  const sessionId = SessionId(id)
  const complete: SessionHeader = header ?? {
    version: SESSION_FORMAT_VERSION,
    id: sessionId,
    createdAt: Date.now(),
    isSeeded: false,
  }
  const log = checkSessionLog(
    sessionId,
    complete,
    events,
    inheritedEventCount === undefined ? undefined : SessionLogOffset(inheritedEventCount),
    'detached',
  )
  return new ArraySessionData(log, undefined as never)
}

/**
 * Prepare a Session inside a real store, for tests that drive the store itself.
 *
 * `0.3.0` replaced `store.create(id, { meta, seed })` with data-owned construction: the caller
 * builds the data, then prepares the Session from it. This keeps the old call shape for tests
 * while going through the new API.
 */
export function prepareSession(
  store: {
    prepare(data: never, options: { mode: 'create' }): Session
    enter(session: Session): () => void
    announce(session: Session): void
  },
  service: unknown,
  id: string,
  meta: Record<string, unknown> = {},
  seed: readonly SessionEvent[] = [],
  publish = true,
): Session {
  const sessionId = SessionId(id)
  const header = {
    version: SESSION_FORMAT_VERSION,
    id: sessionId,
    createdAt: Date.now(),
    isSeeded: false,
    ...meta,
  } as SessionHeader
  // A seeded header must pair with an explicit inherited cut; the old `create` accepted the
  // two as separate arguments and callers passed the cut only when they meant it.
  const cut = header.isSeeded === true ? SessionLogOffset(0) : undefined
  const log = checkSessionLog(sessionId, header, seed, cut, 'detached')
  const session = store.prepare(new ArraySessionData(log, service as never) as never, { mode: 'create' })
  // A prepared Session is read-only until it is entered and announced; the old `create` returned
  // one that was already live, so publish by default and let callers opt out to drive the store.
  if (publish) {
    store.enter(session)
    store.announce(session)
  }
  return session
}
