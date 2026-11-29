import type {
  DirectoryResponse,
  DirectoryStoreOptions,
  DirectorySummaryState,
  DirectorySummaryStore,
} from './directory-types.ts'
import { CLIENT_LIMITS, validSummary } from './directory-validation.ts'

interface Entry {
  sessionId: string
  value: DirectorySummaryState
  users: number
  listeners: Set<() => void>
  generation: number
  touched: number
  timer?: ReturnType<typeof setTimeout> | undefined
  request?: AbortController | undefined
}

const SUMMARY_BYTES = 256 * 1024
async function readSummaryBody(response: DirectoryResponse): Promise<string> {
  if (!response.body) {
    const body = await response.text()
    if (body.length * 2 > SUMMARY_BYTES) throw new Error('invalid')
    return body
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0,
    body = ''
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) return body + decoder.decode()
      bytes += chunk.value.byteLength
      if (bytes > SUMMARY_BYTES) {
        await reader.cancel()
        throw new Error('invalid')
      }
      body += decoder.decode(chunk.value, { stream: true })
    }
  } catch {
    throw new Error('invalid')
  } finally {
    reader.releaseLock()
  }
}

/** Lightweight, independently bounded reads. No detail history, Git demand or detail-store writes. */
export function createSummaryStore(options: DirectoryStoreOptions): DirectorySummaryStore {
  const entries = new Map<string, Entry>()
  const EMPTY: DirectorySummaryState = Object.freeze({ status: 'loading', summary: undefined })
  const CAPACITY: DirectorySummaryState = Object.freeze({ status: 'capacity', summary: undefined })
  const doc = options.document
  const timer = options.setTimeout ?? setTimeout
  const clear = options.clearTimeout ?? clearTimeout
  let disposed = false
  const visible = () => !doc || doc.visibilityState !== 'hidden'
  const active = (entry: Entry) => !disposed && entry.users > 0 && visible()
  const publish = (entry: Entry, value: DirectorySummaryState) => {
    if (entry.value.status === value.status && entry.value.summary === value.summary) return
    entry.value = value
    for (const listener of entry.listeners) listener()
  }
  const stop = (entry: Entry) => {
    entry.generation++
    if (entry.timer !== undefined) clear(entry.timer)
    entry.timer = undefined
    entry.request?.abort()
    entry.request = undefined
  }
  const entryFor = (sessionId: string): Entry | undefined => {
    const existing = entries.get(sessionId)
    if (existing || disposed) return existing
    if (entries.size >= CLIENT_LIMITS.seats) {
      const victim = [...entries.values()]
        .filter((entry) => !entry.users && !entry.listeners.size)
        .sort((a, b) => a.touched - b.touched)[0]
      if (!victim) return undefined
      stop(victim)
      entries.delete(victim.sessionId)
    }
    const entry: Entry = { sessionId, value: EMPTY, users: 0, listeners: new Set(), generation: 0, touched: Date.now() }
    entries.set(sessionId, entry)
    return entry
  }
  const poll = async (entry: Entry): Promise<void> => {
    if (!active(entry) || entry.request) return
    if (entry.timer !== undefined) clear(entry.timer)
    entry.timer = undefined
    const generation = entry.generation
    const controller = new AbortController()
    entry.request = controller
    try {
      const url = new URL(options.routeUrl())
      url.searchParams.set('sessionId', entry.sessionId)
      if (entry.value.summary) url.searchParams.set('revision', entry.value.summary.revision)
      const response = await options.fetch(url.href, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      })
      if (!active(entry) || generation !== entry.generation) return
      if (response.status === 304) {
        if (!entry.value.summary) throw new Error('invalid')
        publish(entry, { status: entry.value.summary.state, summary: entry.value.summary })
      } else {
        if (!response.ok) throw new Error([403, 404, 503].includes(response.status) ? 'unavailable' : 'failed')
        const body = await readSummaryBody(response)
        if (!active(entry) || generation !== entry.generation) return
        let value: unknown
        try {
          value = JSON.parse(body)
        } catch {
          throw new Error('invalid')
        }
        if (!validSummary(value, entry.sessionId)) throw new Error('invalid')
        const previous = entry.value.summary
        const summary = previous?.revision === value.revision && previous.state === value.state ? previous : value
        publish(entry, { status: summary.state, summary })
      }
    } catch (error) {
      if (active(entry) && generation === entry.generation && !controller.signal.aborted) {
        const status =
          error instanceof Error && (error.message === 'invalid' || error.message === 'unavailable')
            ? error.message
            : 'failed'
        publish(entry, { status, summary: entry.value.summary })
      }
    } finally {
      if (generation === entry.generation) {
        entry.request = undefined
        if (active(entry))
          entry.timer = timer(() => {
            void poll(entry)
          }, options.interval ?? 2500)
      }
    }
  }
  const visibility = () => {
    for (const entry of entries.values()) {
      if (active(entry)) void poll(entry)
      else stop(entry)
    }
  }
  doc?.addEventListener('visibilitychange', visibility)
  return {
    getSnapshot: (sessionId) => entries.get(sessionId)?.value ?? EMPTY,
    subscribe(sessionId, listener) {
      const entry = entryFor(sessionId)
      if (!entry) return () => undefined
      entry.listeners.add(listener)
      return () => {
        entry.listeners.delete(listener)
        entry.touched = Date.now()
      }
    },
    retain(sessionId) {
      const entry = entryFor(sessionId)
      if (!entry) return { value: CAPACITY, dispose: () => undefined }
      entry.users++
      entry.touched = Date.now()
      void poll(entry)
      let released = false
      return {
        dispose() {
          if (released) return
          released = true
          entry.users--
          entry.touched = Date.now()
          if (!entry.users) stop(entry)
        },
      }
    },
    refresh(sessionId) {
      const entry = entries.get(sessionId)
      if (entry) void poll(entry)
    },
    size: () => entries.size,
    dispose() {
      if (disposed) return
      disposed = true
      doc?.removeEventListener('visibilitychange', visibility)
      for (const entry of entries.values()) {
        stop(entry)
        entry.listeners.clear()
      }
      entries.clear()
    },
  }
}
