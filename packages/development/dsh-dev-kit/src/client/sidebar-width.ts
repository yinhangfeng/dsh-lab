/**
 * Remember the desktop left Sidebar's width.
 *
 * The shell keeps the width in `layoutInfo.sidebar` and exposes no setter, so a
 * CSS override of the grid track is not enough: the column would move while the
 * inner content and the splitter's drag origin stayed at the shell's own value.
 * This module therefore drives the shell's own action — one synthetic drag on the
 * official splitter — so the remembered width lands in the state the whole layout
 * is computed from.
 *
 * It stays opt-in and fails open: the width is bounded by the shell's own range,
 * nothing happens while the column is collapsed or the narrow drawer owns it, and
 * a missing splitter simply leaves the shell in charge.
 */

/** Browser key holding the remembered width, in CSS pixels. */
export const SIDEBAR_WIDTH_KEY = 'dsh-dev-kit.sidebar-width.v1'

/** The shell's own default, used whenever nothing was remembered. */
export const SIDEBAR_WIDTH_DEFAULT = 280

/** The shell's own drag bounds; a wider value squeezes the conversation. */
export const SIDEBAR_WIDTH_MIN = 264
export const SIDEBAR_WIDTH_MAX = 420

/** Space the centre column needs before a remembered width is applied at all. */
const CENTER_MIN = 720

/** The collapsed column the shell draws instead of a remembered width. */
const COLLAPSED_TRACK = 56

export interface SidebarWidthForm {
  /** The Host form snapshot; narrowed at runtime so any ConfigForm stays assignable. */
  getSnapshot(): unknown
  subscribe(listener: () => void): () => void
}

export interface SidebarWidthDeps {
  readonly form: SidebarWidthForm | undefined
  readonly storage?: Pick<Storage, 'getItem' | 'setItem'> | undefined
  readonly document?: Document | undefined
  readonly window?: (Window & typeof globalThis) | undefined
  /** Frame boundary for the coalesced work; defaults to one animation frame. */
  readonly schedule?: ((run: () => void) => void) | undefined
}

export interface SidebarWidthController {
  dispose(): void
}

/** Only an explicit `true` turns the feature on; every other shape is off. */
export function sidebarWidthEnabled(value: unknown): boolean {
  return value === true
}

/**
 * The shell writes the sidebar track first and then whatever it computed for the
 * rest, e.g. `280px minmax(0px, 1fr) minmax(0px, 0px)`.
 */
const LEADING_TRACK = /^(\d+(?:\.\d+)?)px(?=\s|$)/u

/** The sidebar track as a pixel width, when the template still starts with one. */
export function firstTrackWidth(template: string): number | undefined {
  const match = template.trim().match(LEADING_TRACK)
  return match ? Number(match[1]) : undefined
}

/**
 * Keep a remembered or dragged width inside the shell's own range and inside what
 * the current viewport can spare.
 * @param value - the width to use.
 * @param viewport - current window width; 0 or NaN means "unknown".
 * @returns the width to apply, or `undefined` when the viewport cannot afford one
 *   and the shell's own default must stay in charge.
 */
export function clampSidebarWidth(value: number, viewport: number): number | undefined {
  const finite = Number.isFinite(value) ? value : SIDEBAR_WIDTH_DEFAULT
  const room = Number.isFinite(viewport) && viewport > 0 ? viewport - CENTER_MIN : SIDEBAR_WIDTH_MAX
  const ceiling = Math.min(SIDEBAR_WIDTH_MAX, room)
  if (ceiling < SIDEBAR_WIDTH_MIN) return undefined
  return Math.min(ceiling, Math.max(SIDEBAR_WIDTH_MIN, Math.round(finite)))
}

export function readStoredWidth(storage: SidebarWidthDeps['storage']): number | undefined {
  try {
    const raw = storage?.getItem(SIDEBAR_WIDTH_KEY)
    if (typeof raw !== 'string' || !/^\d{1,4}$/u.test(raw)) return undefined
    const value = Number(raw)
    return value >= SIDEBAR_WIDTH_MIN && value <= SIDEBAR_WIDTH_MAX ? value : undefined
  } catch {
    return undefined
  }
}

function storeWidth(storage: SidebarWidthDeps['storage'], width: number): void {
  try {
    storage?.setItem(SIDEBAR_WIDTH_KEY, String(width))
  } catch {
    /* A blocked or full storage must not break the drag. */
  }
}

/** The frame is the one element that both carries an inline template and holds the browser. */
function findFrame(document: Document): HTMLElement | undefined {
  for (const element of document.querySelectorAll<HTMLElement>('[style*="grid-template-columns"]')) {
    if (element.querySelector('[data-sidebar-workspace-header]')) return element
  }
  return undefined
}

/**
 * Own the remember/restore behaviour for one plugin lifetime.
 * @param deps - settings source, storage and the document the shell lives in.
 * @returns a controller whose `dispose` stops observing.
 */
export function createSidebarWidthMemory(deps: SidebarWidthDeps): SidebarWidthController {
  const document = deps.document ?? (typeof globalThis.document === 'undefined' ? undefined : globalThis.document)
  const window = deps.window ?? (typeof globalThis.window === 'undefined' ? undefined : globalThis.window)
  const schedule = deps.schedule ?? ((run: () => void) => void window?.requestAnimationFrame(run))
  let unsubscribe: (() => void) | undefined
  let queued = false
  let dragging = false
  let disposed = false
  let applying = false

  // A host without a real DOM simply gets the shell's own width.
  if (
    !document ||
    typeof document.querySelectorAll !== 'function' ||
    typeof document.createElement !== 'function' ||
    typeof document.addEventListener !== 'function'
  )
    return { dispose() {} }

  const enabled = (): boolean => {
    const snapshot = deps.form?.getSnapshot() as
      | { status?: unknown; value?: { sidebarWidthMemory?: unknown } | undefined }
      | undefined
    return snapshot?.status === 'ready' && sidebarWidthEnabled(snapshot.value?.sidebarWidthMemory)
  }

  const frame = (): HTMLElement | undefined => findFrame(document)
  const handle = (): HTMLElement | undefined =>
    document.querySelector<HTMLElement>('[data-side="sidebar"]') ?? undefined

  /**
   * Drive the shell's own splitter so `layoutInfo.sidebar` becomes `width`.
   *
   * The splitter captures the pointer, which a synthetic event cannot satisfy, so
   * capture is a no-op for the duration of the sequence; the shell's move handler
   * reads the delta from `clientX`, exactly as it does for a real drag.
   */
  async function drive(width: number): Promise<void> {
    const target = handle()
    if (!target) return
    const current = firstTrackWidth(frame()?.style.gridTemplateColumns ?? '')
    if (current === undefined || current === width) return
    const rect = target.getBoundingClientRect()
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    const prototype = window?.Element?.prototype as
      | (Element & { setPointerCapture?: unknown; releasePointerCapture?: unknown })
      | undefined
    const captured = prototype as unknown as Record<string, unknown> | undefined
    const saved =
      captured === undefined
        ? []
        : (['setPointerCapture', 'releasePointerCapture'] as const).map((name) => {
            const original = captured[name]
            captured[name] = function () {}
            return [name, original] as const
          })
    const frame_ = (): Promise<void> =>
      new Promise((resolve) => {
        if (window?.requestAnimationFrame) window.requestAnimationFrame(() => resolve())
        else setTimeout(resolve, 16)
      })
    applying = true
    try {
      // `PointerEvent` exists everywhere this runs; the fallback keeps a stub host honest.
      const Ctor = (window?.PointerEvent ?? Event) as typeof PointerEvent
      const event = (type: string, clientX: number): PointerEvent =>
        new Ctor(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX, clientY: y })
      target.dispatchEvent(event('pointerdown', x))
      await frame_()
      target.dispatchEvent(event('pointermove', x + (width - current)))
      await frame_()
      await frame_()
      target.dispatchEvent(event('pointerup', x + (width - current)))
    } finally {
      for (const [name, original] of saved) if (captured) captured[name] = original
      applying = false
    }
  }

  /** Apply the remembered width once the shell is settled and in charge of the column. */
  function apply(): void {
    queued = false
    if (disposed || applying) return
    if (!enabled()) return
    const element = frame()
    if (!element) return
    // The narrow drawer owns its own width, and the collapsed column is not a width.
    if (element.hasAttribute('data-sidebar-drawer') || element.hasAttribute('data-sidebar-collapsed')) return
    const current = firstTrackWidth(element.style.gridTemplateColumns)
    if (current === undefined || current === COLLAPSED_TRACK) return
    const remembered = readStoredWidth(deps.storage)
    const usable = remembered === undefined ? undefined : clampSidebarWidth(remembered, window?.innerWidth ?? 0)
    if (usable === undefined || usable === current) return
    void drive(usable)
  }

  function queue(): void {
    if (queued || disposed) return
    queued = true
    schedule(apply)
  }

  // A real drag is the only thing that should be remembered.
  const onPointerDown = (event: Event): void => {
    const target = event.target
    const ElementCtor = (window as { Element?: typeof Element } | undefined)?.Element
    if (!ElementCtor || !(target instanceof ElementCtor)) return
    if ((target as Element).closest('[data-side="sidebar"]') === null) return
    dragging = true
  }
  const onPointerUp = (): void => {
    if (!dragging) return
    dragging = false
    const width = firstTrackWidth(frame()?.style.gridTemplateColumns ?? '')
    if (width === undefined || width <= COLLAPSED_TRACK) return
    const usable = clampSidebarWidth(width, window?.innerWidth ?? 0)
    if (usable !== undefined) storeWidth(deps.storage, usable)
  }
  const onResize = (): void => queue()

  document.addEventListener('pointerdown', onPointerDown, true)
  document.addEventListener('pointerup', onPointerUp, true)
  document.addEventListener('pointercancel', onPointerUp, true)
  window?.addEventListener('resize', onResize, { passive: true })
  unsubscribe = deps.form?.subscribe(queue)
  queue()

  return {
    dispose() {
      if (disposed) return
      disposed = true
      unsubscribe?.()
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('pointerup', onPointerUp, true)
      document.removeEventListener('pointercancel', onPointerUp, true)
      window?.removeEventListener('resize', onResize)
    },
  }
}
