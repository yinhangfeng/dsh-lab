/**
 * The last name this browser actually showed for a Session.
 *
 * A title is not part of the Session list row on the wire: the Client keeps it in a per-Session
 * projection store and clears every one of those stores when a connection generation ends, so one
 * reconnect can empty every name at once and refill them a moment later. Remembering the delivered
 * text keeps the list readable across that window instead of turning a page of names into
 * placeholders. This is display memory only: a value the Host delivers always wins, and nothing is
 * persisted — a reload re-pulls the list, which carries the rows and their titles together.
 */
const remembered = new Map<string, string>()

/** The last title delivered for one Session, or undefined before any list showed one. */
export function rememberedSessionTitle(sessionId: string): string | undefined {
  return remembered.get(sessionId)
}

/**
 * Record the titles one Session catalog is showing right now, and forget the Sessions it no longer
 * holds. Call this with the whole catalog, never with one Workspace section's members: a section
 * cannot see the other sections, so pruning from one would drop their names.
 *
 * An empty title is a missing projection, never a real name — the Host refuses empty renames — so
 * it leaves what is stored alone.
 * @param titles - every listed Session's id and its durable title.
 */
export function recordSessionTitles(titles: Iterable<readonly [string, string]>): void {
  const present = new Set<string>()
  for (const [sessionId, title] of titles) {
    present.add(sessionId)
    if (title !== '') remembered.set(sessionId, title)
  }
  for (const sessionId of remembered.keys()) if (!present.has(sessionId)) remembered.delete(sessionId)
}

/** Forget everything. Only tests need this: one mounted view owns one browser profile. */
export function clearRememberedSessionTitles(): void {
  remembered.clear()
}
