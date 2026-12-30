/** Public, commit-fenced navigation for directory seats targeting another Session. */
export interface TreeNavigationCapabilities {
  registry():
    | {
        getTab?(id: string): unknown
        isTabEnabled?(id: string): boolean
        openTab?(tab: { type: string; id: string; meta: { dir: boolean } }, target: { sessionId: string }): void
      }
    | undefined
  mounted?: { getSnapshot(): string | undefined; subscribe(listener: () => void): () => void }
  openSession?: (sessionId: string) => void
  reveal?: () => void
  afterRender?: (callback: () => void) => () => void
}
const TAB = 'dev-kit:agent-tree'
export function createTreeNavigation(capabilities: TreeNavigationCapabilities) {
  let pending: (() => void) | undefined
  let disposed = false
  const ready = () => {
    const registry = capabilities.registry()
    return registry?.getTab?.(TAB) && registry.isTabEnabled?.(TAB) !== false && registry.openTab ? registry : undefined
  }
  const launch = (sessionId: string): boolean => {
    const registry = ready()
    if (!registry) return false
    try {
      registry.openTab!({ type: TAB, id: TAB, meta: { dir: true } }, { sessionId })
      return true
    } catch {
      return false
    }
  }
  const preparations = new Set<() => void>()
  /** Prepare a visible, committed target for any sidebar action, without opening an Agent tab. */
  const prepare = (sessionId: string, signal: AbortSignal): boolean | Promise<boolean> => {
    if (disposed || signal.aborted) return false
    const mounted = capabilities.mounted
    const reveal = () => {
      if (disposed || signal.aborted || (mounted && mounted.getSnapshot() !== sessionId)) return false
      try {
        capabilities.reveal?.()
        return true
      } catch {
        return false
      }
    }
    if (!mounted) return false
    const initial = mounted.getSnapshot()
    if (initial !== sessionId && !capabilities.openSession) return false
    return new Promise<boolean>((resolve) => {
      let active = true
      let frame: (() => void) | undefined
      let scheduled = false
      let unsubscribe: (() => void) | undefined
      const finish = (ok: boolean) => {
        if (!active) return
        active = false
        clearTimeout(timer)
        frame?.()
        unsubscribe?.()
        signal.removeEventListener('abort', cancel)
        preparations.delete(cancel)
        resolve(ok)
      }
      const cancel = () => finish(false)
      const timer = setTimeout(cancel, 5000)
      preparations.add(cancel)
      signal.addEventListener('abort', cancel, { once: true })
      const sync = () => {
        if (!active) return
        const current = mounted.getSnapshot()
        if (current === sessionId && !scheduled) {
          scheduled = true
          const commit = () => finish(reveal())
          if (capabilities.afterRender) frame = capabilities.afterRender(commit)
          else commit()
        } else if (current !== initial && current !== sessionId && current !== undefined) cancel()
      }
      unsubscribe = mounted.subscribe(sync)
      try {
        if (initial !== sessionId) capabilities.openSession!(sessionId)
        sync()
      } catch {
        cancel()
      }
      if (!active) unsubscribe()
    })
  }
  return {
    prepare,
    async dock(sessionId: string): Promise<boolean> {
      if (!ready()) return false
      const signal = new AbortController().signal
      return (await prepare(sessionId, signal)) && !disposed && !signal.aborted && launch(sessionId)
    },
    open(sessionId: string): boolean | Promise<boolean> {
      pending?.()
      if (disposed || !ready()) return false
      const mounted = capabilities.mounted
      if (!mounted || mounted.getSnapshot() === sessionId) {
        if (!launch(sessionId)) return false
        try {
          capabilities.reveal?.()
          return true
        } catch {
          return false
        }
      }
      if (!capabilities.openSession) return false
      const initial = mounted.getSnapshot()
      return new Promise<boolean>((resolve) => {
        let active = true
        let unsubscribe: (() => void) | undefined
        let timer: ReturnType<typeof setTimeout> | undefined
        let frame: (() => void) | undefined
        let scheduled = false
        const finish = (handled: boolean) => {
          if (!active) return
          active = false
          clearTimeout(timer)
          frame?.()
          unsubscribe?.()
          if (pending === cancel) pending = undefined
          resolve(handled)
        }
        // Supersession or unrelated user navigation is handled, never a late Modal.
        const cancel = () => finish(true)
        pending = cancel
        const sync = () => {
          const current = mounted.getSnapshot()
          if (current === sessionId) {
            if (!scheduled) {
              scheduled = true
              const reveal = () => {
                if (!active) return
                if (mounted.getSnapshot() !== sessionId) {
                  cancel()
                  return
                }
                try {
                  capabilities.reveal?.()
                  finish(launch(sessionId))
                } catch {
                  finish(false)
                }
              }
              if (capabilities.afterRender) frame = capabilities.afterRender(reveal)
              else reveal()
            }
          } else if (current !== initial && current !== undefined) cancel()
        }
        unsubscribe = mounted.subscribe(sync)
        // An unknown on-screen scope is cancellation, never a late target Modal.
        timer = setTimeout(() => finish(mounted.getSnapshot() !== sessionId), 5000)
        try {
          capabilities.openSession!(sessionId)
          if (!active) return
          // The public on-screen scope publishes before React renders. Only the
          // frame-fenced target may reveal the column and open its tab, once.
          sync()
        } catch {
          finish(false)
        }
      })
    },
    cancel() {
      for (const cancel of Array.from(preparations)) cancel()
      pending?.()
      pending = undefined
    },
    dispose() {
      disposed = true
      for (const cancel of Array.from(preparations)) cancel()
      pending?.()
      pending = undefined
    },
  }
}
