// @vitest-environment jsdom
/**
 * Which question the phone control moves to. jsdom has no layout, so every metric the
 * rule reads is stubbed: the scrollport's geometry and each row's top edge.
 *
 * The cases are the ones a reader actually hits — reading a long answer, already sitting
 * on a question, standing at the floor, and a conversation too short to scroll.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FALLBACK_BOTTOM,
  FALLBACK_RIGHT,
  NEAR_BOTTOM_SLACK,
  READING_LINE_MAX,
  jumpToPreviousQuestion,
  nearBottom,
  pickPreviousQuestion,
  readJumpSeat,
  readingLine,
} from '../../src/client/question-jump-model.ts'

afterEach(() => {
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function rect(top: number, height = 40, right = 0): DOMRect {
  return {
    top,
    bottom: top + height,
    left: 0,
    right,
    width: right,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect
}

interface ChatOptions {
  /** Each question row's top edge, in document order. */
  tops: number[]
  scrollTop?: number
  scrollHeight?: number
  clientHeight?: number
  containerTop?: number
  /** The composer seat the seat is measured from, when the fixture has one. */
  composer?: { top: number; right: number; height: number }
  scrollerRight?: number
  /** The Host's side-clearance custom property, when the fixture sets one. */
  clearance?: string
}

interface Chat {
  root: HTMLElement
  container: HTMLElement
  rows: HTMLElement[]
}

function chat(options: ChatOptions): Chat {
  document.body.innerHTML = ''
  const root = document.createElement('div')
  root.dataset.slot = 'conversation.chat.flow'
  const container = document.createElement('div')
  container.style.overflowY = 'auto'
  root.append(container)
  const rows = options.tops.map((top, index) => {
    const row = document.createElement('div')
    row.dataset.chatFlowKind = 'user'
    row.textContent = `Q${index}`
    row.getBoundingClientRect = () => rect(top)
    container.append(row)
    return row
  })
  const height = options.clientHeight ?? 600
  container.getBoundingClientRect = () => rect(options.containerTop ?? 0, height)
  Object.defineProperty(container, 'clientHeight', { value: height, configurable: true })
  Object.defineProperty(container, 'scrollHeight', { value: options.scrollHeight ?? height, configurable: true })
  Object.defineProperty(container, 'scrollTop', {
    value: options.scrollTop ?? 0,
    configurable: true,
    writable: true,
  })
  const scrollTo = vi.fn()
  container.scrollTo = scrollTo as unknown as typeof container.scrollTo
  if (options.composer !== undefined) {
    const seat = document.createElement('div')
    seat.dataset.composerSeat = ''
    seat.getBoundingClientRect = () => rect(options.composer!.top, options.composer!.height, options.composer!.right)
    container.append(seat)
  }
  if (options.scrollerRight !== undefined) {
    const scrollerRect = rect(0, height, options.scrollerRight)
    container.getBoundingClientRect = () => scrollerRect
  }
  if (options.clearance !== undefined) {
    container.style.setProperty('--dsh-composer-side-clearance', options.clearance)
  }
  document.body.append(root)
  return { root, container, rows }
}

describe('reading line', () => {
  it('uses the smaller of the Host cap and a fifth of the scrollport', () => {
    const { container } = chat({ tops: [], clientHeight: 600, containerTop: 40 })
    // 20% of 600 is 120, so the 96px cap wins.
    expect(readingLine(container)).toBe(40 + READING_LINE_MAX)
  })

  it('shrinks with a short scrollport', () => {
    const { container } = chat({ tops: [], clientHeight: 200 })
    expect(readingLine(container)).toBe(40)
  })
})

describe('near bottom', () => {
  it('counts the floor when there is room to scroll', () => {
    const { container } = chat({ tops: [], scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 })
    expect(nearBottom(container)).toBe(true)
  })

  it('does not count the floor of a conversation that cannot scroll', () => {
    // Without this guard every short Session would pin the reader to its last question.
    const { container } = chat({ tops: [], scrollHeight: 600, clientHeight: 600, scrollTop: 0 })
    expect(nearBottom(container)).toBe(false)
  })

  it('is false away from the floor', () => {
    const { container } = chat({ tops: [], scrollHeight: 2000, clientHeight: 600, scrollTop: 900 })
    expect(nearBottom(container)).toBe(false)
  })

  it('treats the slack band as the floor', () => {
    const { container } = chat({
      tops: [],
      scrollHeight: 2000,
      clientHeight: 600,
      scrollTop: 1400 - NEAR_BOTTOM_SLACK,
    })
    expect(nearBottom(container)).toBe(true)
  })
})

describe('previous question', () => {
  it('has nowhere to go without questions', () => {
    const { container } = chat({ tops: [] })
    expect(pickPreviousQuestion([], container)).toBeNull()
  })

  it('stays put at the first question, which is already on screen', () => {
    const { container, rows } = chat({ tops: [0, 200, 400] })
    expect(pickPreviousQuestion(rows, container)).toBeNull()
  })

  it('brings back the question of the turn being read', () => {
    // Reading the tail of a long answer: its question scrolled off the top.
    const { container, rows } = chat({ tops: [-800, -600, -400], scrollTop: 900, scrollHeight: 2000 })
    expect(pickPreviousQuestion(rows, container)).toBe(rows[2])
  })

  it('steps past a question that is still on screen', () => {
    // Where a jump lands: 24px below the scrollport top, so the reader can see it.
    const { container, rows } = chat({ tops: [-500, -200, 24, 300], scrollTop: 600, scrollHeight: 2000 })
    expect(pickPreviousQuestion(rows, container)).toBe(rows[1])
  })

  it('brings back the newest question from the floor', () => {
    // Standing at the floor of a long answer: its question is far above the scrollport.
    const { container, rows } = chat({
      tops: [-2000, -1500, -900, -300],
      scrollHeight: 2400,
      clientHeight: 600,
      scrollTop: 1800,
    })
    expect(pickPreviousQuestion(rows, container)).toBe(rows[3])
  })

  it('steps past the newest question when a short answer left it on screen', () => {
    // Nothing to scroll back to: the reader can already see that question.
    const { container, rows } = chat({
      tops: [-2000, -1500, -900, 100],
      scrollHeight: 2400,
      clientHeight: 600,
      scrollTop: 1800,
    })
    expect(pickPreviousQuestion(rows, container)).toBe(rows[2])
  })

  it('walks up one question per tap', () => {
    const { container, rows } = chat({ tops: [-500, -200, 24, 300], scrollTop: 600, scrollHeight: 2000 })
    // Landed on Q2, so the next tap steps to Q1.
    expect(pickPreviousQuestion(rows, container)).toBe(rows[1])
    // Landed on Q1: it is now the question on the reading line, so the next tap steps to Q0.
    const [first, second, third, fourth] = rows as [HTMLElement, HTMLElement, HTMLElement, HTMLElement]
    first.getBoundingClientRect = () => rect(-200)
    second.getBoundingClientRect = () => rect(24)
    third.getBoundingClientRect = () => rect(300)
    fourth.getBoundingClientRect = () => rect(600)
    expect(pickPreviousQuestion(rows, container)).toBe(rows[0])
    // Landed on Q0, the first question: nothing above it, so the control goes quiet.
    first.getBoundingClientRect = () => rect(24)
    second.getBoundingClientRect = () => rect(300)
    third.getBoundingClientRect = () => rect(600)
    fourth.getBoundingClientRect = () => rect(900)
    expect(pickPreviousQuestion(rows, container)).toBeNull()
  })

  it('finds the right row among many', () => {
    // Offset so the question above the reading line has scrolled off the top: the reader
    // is inside its answer, which is the case the control exists for.
    const tops = Array.from({ length: 120 }, (_, index) => -6000 + index * 100 - 50)
    const { container, rows } = chat({ tops, scrollHeight: 12000, clientHeight: 600, scrollTop: 3000 })
    const target = pickPreviousQuestion(rows, container)
    expect(target).toBe(rows[60])
    expect(target?.textContent).toBe('Q60')
  })
})

describe('jump seat', () => {
  it('stacks above the Host control, on the Host column', () => {
    vi.stubGlobal('innerWidth', 390)
    vi.stubGlobal('innerHeight', 844)
    const { container } = chat({
      tops: [],
      clientHeight: 600,
      scrollerRight: 388,
      clearance: '16px',
      composer: { top: 700, right: 383, height: 120 },
    })
    // The column's right edge is the composer's (383), and the Host insets its own control
    // by the clearance plus 16px: 390 - 383 + 32. The composer top is 144px above the floor,
    // and the Host's 34px circle plus the 8px gap sit above it.
    expect(readJumpSeat(container)).toEqual({ right: 7 + 16 + 16, bottom: 144 + 16 + 34 + 8 })
  })

  it('follows the embedded clearance variant', () => {
    vi.stubGlobal('innerWidth', 390)
    vi.stubGlobal('innerHeight', 844)
    const { container } = chat({
      tops: [],
      clientHeight: 600,
      scrollerRight: 388,
      clearance: '8px',
      composer: { top: 700, right: 383, height: 120 },
    })
    expect(readJumpSeat(container).right).toBe(7 + 8 + 16)
  })

  it('falls back when neither the clearance nor the composer can be read', () => {
    vi.stubGlobal('innerWidth', 390)
    vi.stubGlobal('innerHeight', 844)
    const { container } = chat({ tops: [], scrollerRight: 390 })
    expect(readJumpSeat(container)).toEqual({ right: FALLBACK_RIGHT, bottom: FALLBACK_BOTTOM })
  })
})

describe('jumping', () => {
  it('scrolls to the question and reports the row it landed on', () => {
    const { container, rows } = chat({
      tops: [-2000, -1500, -900, -300],
      scrollHeight: 2400,
      clientHeight: 600,
      scrollTop: 1800,
    })
    const flash = vi.fn()
    expect(jumpToPreviousQuestion(flash)).toBe(true)
    // The Host aligns a landed turn 24px below the scrollport top.
    expect(container.scrollTo).toHaveBeenCalledWith({ top: 1800 - 300 - 0 - 24, behavior: 'instant' })
    expect(flash).toHaveBeenCalledWith(rows[3])
  })

  it('does nothing when there is no question above', () => {
    const { container } = chat({ tops: [0, 200] })
    const flash = vi.fn()
    expect(jumpToPreviousQuestion(flash)).toBe(false)
    expect(container.scrollTo).not.toHaveBeenCalled()
    expect(flash).not.toHaveBeenCalled()
  })

  it('does nothing without a conversation on screen', () => {
    document.body.innerHTML = ''
    expect(jumpToPreviousQuestion()).toBe(false)
  })

  it('announces reading intent before it writes the position', () => {
    // The Host holds a paging anchor after a history page and ignores the scrollport until
    // a reading gesture releases it, so the jump has to state the intent first — otherwise
    // the Host writes its own position back and the tap looks like it did nothing.
    const { container } = chat({
      tops: [-2000, -1500, -900, -300],
      scrollHeight: 2400,
      clientHeight: 600,
      scrollTop: 1800,
    })
    const order: string[] = []
    container.addEventListener('wheel', () => order.push('intent'), true)
    container.scrollTo = vi.fn(() => order.push('scroll')) as unknown as typeof container.scrollTo
    expect(jumpToPreviousQuestion()).toBe(true)
    expect(order).toEqual(['intent', 'scroll'])
  })

  it('does not announce anything when there is nowhere to go', () => {
    const { container } = chat({ tops: [0, 200] })
    const intent = vi.fn()
    container.addEventListener('wheel', intent, true)
    expect(jumpToPreviousQuestion()).toBe(false)
    expect(intent).not.toHaveBeenCalled()
  })
})
