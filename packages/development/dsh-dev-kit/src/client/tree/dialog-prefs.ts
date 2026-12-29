/** Profile-wide adapter over public sidebar settings RPC, never its private store. */
import * as React from 'react'
import { api } from './upstream/client/shell/api.ts'
import { parsePrefs } from './upstream/client/shell/prefs.ts'

function checkedPrefs(value: unknown) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('sidebar-settings-invalid')
  const raw = value as Record<string, unknown>
  if (
    raw.explorerExclude !== undefined &&
    (!Array.isArray(raw.explorerExclude) || !raw.explorerExclude.every((item) => typeof item === 'string'))
  )
    throw new Error('sidebar-exclude-invalid')
  return parsePrefs(raw)
}
let prefs = parsePrefs(undefined)
let snapshot = { prefs }
const listeners = new Set<() => void>()
let queue: Promise<void> = Promise.resolve()
function enqueue(task: () => Promise<void>): Promise<void> {
  const pending = queue.then(task)
  queue = pending.catch(() => {})
  return pending
}
const store = {
  getSnapshot: () => snapshot,
  getPrefs: () => prefs,
  setPrefs(next: typeof prefs) {
    prefs = next
    snapshot = { prefs }
    for (const listener of listeners) listener()
  },
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
  /** Every mutation rebases on a fresh document and revision; close/reopen cannot drop queued pins. */
  updatePluginSettings(id: string, updater: (blob: Record<string, unknown>) => Record<string, unknown>) {
    return enqueue(async () => {
      const current = await api.settingsGet()
      const latest = checkedPrefs(current.value)
      if (!Number.isSafeInteger(current.revision) || (current.revision ?? -1) < 0)
        throw new Error('sidebar-revision-missing')
      const blob = latest.pluginSettings[id] ?? {}
      const next = updater({ ...blob })
      const view = await api.settingsUpdate(
        { pluginSettings: { ...latest.pluginSettings, [id]: next } },
        current.revision,
      )
      store.setPrefs(checkedPrefs(view.value))
    })
  },
}

export function useDialogPrefs() {
  const [status, setStatus] = React.useState<'loading' | 'ready' | 'error'>('loading')
  const [attempt, setAttempt] = React.useState(0)
  React.useEffect(() => {
    setStatus('loading')
    let active = true
    void enqueue(async () => {
      const view = await api.settingsGet()
      if (!active) return
      store.setPrefs(checkedPrefs(view.value))
      setStatus('ready')
    }).catch(() => {
      if (active) setStatus('error')
    })
    return () => {
      active = false
    }
  }, [attempt])
  return { store, status, retry: () => setAttempt((value) => value + 1) }
}
