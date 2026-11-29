import { validWriteTime } from './directory-validation.ts'

export interface AgentInfoTarget {
  seat: string
  agentId: string
  rowKey: string
  path: string
}
export interface PressPointer {
  pointerType?: string
  isPrimary?: boolean
  pointerId: number
  clientX: number
  clientY: number
}

/** Stable absolute clock text in the viewer's local timezone; never formats absent/invalid values. */
export function formatWrittenTime(value: number | undefined): string | undefined {
  if (!validWriteTime(value)) return undefined
  const date = new Date(value),
    pad = (n: number) => String(n).padStart(2, '0')
  const clock = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  return zone ? `${clock} (${zone})` : clock
}

const same = (left: AgentInfoTarget, right: AgentInfoTarget) =>
  left.seat === right.seat && left.agentId === right.agentId && left.rowKey === right.rowKey

/** Touch hold only. It never changes navigation; the owner guards current seat/view in onHold. */
export function createAgentPress(onHold: (target: AgentInfoTarget) => void) {
  let active:
    | {
        target: AgentInfoTarget
        pointerId: number
        x: number
        y: number
        held: boolean
        moved: boolean
        timer?: ReturnType<typeof setTimeout> | undefined
      }
    | undefined
  let suppressed: AgentInfoTarget | undefined
  let blockRelease = false
  const stopTimer = () => {
    if (active?.timer !== undefined) clearTimeout(active.timer)
  }
  const suppress = () => {
    if (active) suppressed = active.target
  }
  return {
    down(target: AgentInfoTarget, event: PressPointer) {
      stopTimer()
      active = undefined
      suppressed = undefined
      blockRelease = false
      if (event.pointerType !== 'touch' || event.isPrimary === false) return
      const press = {
        target,
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        held: false,
        moved: false,
        timer: undefined as ReturnType<typeof setTimeout> | undefined,
      }
      active = press
      press.timer = setTimeout(() => {
        if (active !== press || press.moved) return
        press.held = true
        blockRelease = true
        suppress()
        onHold(target)
      }, 500)
    },
    move(event: PressPointer) {
      if (!active || event.pointerId !== active.pointerId) return
      if (Math.hypot(event.clientX - active.x, event.clientY - active.y) <= 8) return
      active.moved = true
      blockRelease = true
      stopTimer()
      suppress()
    },
    up(event: Pick<PressPointer, 'pointerId'>) {
      if (!active || event.pointerId !== active.pointerId) return
      stopTimer()
      if (active.held || active.moved) suppress()
      active = undefined
    },
    cancel() {
      stopTimer()
      if (active) {
        blockRelease = true
        suppress()
      }
      active = undefined
    },
    isHolding(target: AgentInfoTarget) {
      return !!active && !active.moved && same(active.target, target)
    },
    suppressClick(target: AgentInfoTarget) {
      return !!suppressed && same(suppressed, target)
    },
    clearSuppression() {
      suppressed = undefined
    },
    releasePending() {
      return blockRelease
    },
    clearRelease() {
      blockRelease = false
    },
    consumeTouchEnd() {
      const block = blockRelease
      blockRelease = false
      return block
    },
    dispose() {
      blockRelease = false
      stopTimer()
      active = undefined
      suppressed = undefined
    },
  }
}
