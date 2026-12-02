// @vitest-environment jsdom
/**
 * The phone seat: when it appears, when it greys out, and what a tap does.
 *
 * jsdom has no layout and no scrolling, so the conversation is a stubbed fixture and the
 * assertions are about the DOM the control produces and the scroll call it makes. The
 * feel of the stack on a real phone is recorded as NOT RUN.
 */
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { CONTENT_SETTLE_MS, JUMP_FLASH_MS, QuestionJumpSeat, __pure } from '../../src/client/index.ts'
import type { ViewConfig } from '../../src/client/settings.tsx'
import { NARROW_VIEWPORT_QUERY } from '../../src/client/viewport.ts'

const en = __pure.text.en
const t = (key: keyof typeof en) => en[key]

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** A matchMedia stand-in reporting the narrow layout. */
function stubMedia(narrow: boolean): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return query === NARROW_VIEWPORT_QUERY ? narrow : false
    },
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }))
}

/** A settings form reporting one DevKit value. */
function formWith(value: ViewConfig): ConfigForm<ViewConfig> {
  // One stable snapshot: a fresh object per read makes useSyncExternalStore re-render forever.
  const snapshot: ConfigFormSnapshot<ViewConfig> = {
    status: 'ready',
    writable: true,
    revision: 1,
    base: {},
    user: {},
    value,
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    set: vi.fn(async () => true),
    unset: vi.fn(async () => true),
    mutate: vi.fn(async () => true),
  }
}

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
  tops: number[]
  scrollTop?: number
  scrollHeight?: number
  clientHeight?: number
  composer?: { top: number; right: number; height: number }
  scrollerRight?: number
  clearance?: string
}

interface Chat {
  container: HTMLElement
  rows: HTMLElement[]
}

/** A conversation the control can read: a flow seat inside a scrollport, plus a composer. */
function chat(options: ChatOptions, keepBody = false): Chat {
  if (!keepBody) document.body.innerHTML = ''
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
  container.getBoundingClientRect = () => rect(0, height, options.scrollerRight ?? 0)
  Object.defineProperty(container, 'clientHeight', { value: height, configurable: true })
  Object.defineProperty(container, 'scrollHeight', { value: options.scrollHeight ?? height, configurable: true })
  Object.defineProperty(container, 'scrollTop', { value: options.scrollTop ?? 0, configurable: true, writable: true })
  container.scrollTo = vi.fn() as unknown as typeof container.scrollTo
  if (options.clearance !== undefined) container.style.setProperty('--dsh-composer-side-clearance', options.clearance)
  if (options.composer !== undefined) {
    const seat = document.createElement('div')
    seat.dataset.composerSeat = ''
    seat.getBoundingClientRect = () => rect(options.composer!.top, options.composer!.height, options.composer!.right)
    container.append(seat)
  }
  document.body.append(root)
  return { container, rows }
}

/** Mount the seat with the sampling loop running synchronously instead of per frame. */
function mount(form?: ConfigForm<ViewConfig>): ReturnType<typeof render> {
  vi.stubGlobal('requestAnimationFrame', undefined)
  return render(<QuestionJumpSeat t={t} form={form} />)
}

function seat(): HTMLElement | null {
  return document.querySelector('[data-dev-kit="question-jump"]')
}

describe('question jump seat', () => {
  it('draws nothing on the wide layout', () => {
    stubMedia(false)
    chat({ tops: [-900, 400], scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 })
    mount()
    expect(seat()).toBeNull()
  })

  it('draws nothing with the module switched off', () => {
    stubMedia(true)
    chat({ tops: [-900, 400], scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 })
    mount(formWith({ questionJump: false }))
    expect(seat()).toBeNull()
  })

  it('draws nothing without a conversation', () => {
    stubMedia(true)
    document.body.innerHTML = ''
    mount()
    expect(seat()).toBeNull()
  })

  it('portals above the transcript and names itself for a screen reader', () => {
    stubMedia(true)
    chat({ tops: [-900, 400], scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 })
    mount()
    // Outside the plugin's own container: the chat view paints over its slots.
    expect(seat()?.parentElement).toBe(document.body)
    const button = screen.getByRole('button', { name: en.questionJumpAria })
    expect(button.querySelector('svg')).not.toBeNull()
    expect((button as HTMLButtonElement).disabled).toBe(false)
  })

  it('stacks above the Host control, measured from the composer', () => {
    stubMedia(true)
    vi.stubGlobal('innerWidth', 390)
    vi.stubGlobal('innerHeight', 844)
    chat({
      tops: [-900, 400],
      scrollHeight: 2000,
      clientHeight: 600,
      scrollTop: 1400,
      scrollerRight: 388,
      clearance: '16px',
      composer: { top: 700, right: 383, height: 120 },
    })
    mount()
    const host = seat()
    expect(host?.style.right).toBe('39px')
    // 144px of composer above the floor, plus the Host's 34px circle, its 16px inset and the 8px gap.
    expect(host?.style.bottom).toBe('202px')
  })

  it('greys out at the first question instead of moving the column', () => {
    stubMedia(true)
    // Scrolled to the top of a long conversation: the first question is on screen and
    // there is nothing above it, so the seat stays put and goes quiet.
    chat({ tops: [0, 400, 800], scrollHeight: 2000, clientHeight: 600, scrollTop: 0 })
    mount()
    expect(seat()).not.toBeNull()
    expect((screen.getByRole('button', { name: en.questionJumpAria }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('scrolls to the question above and flashes it', () => {
    vi.useFakeTimers()
    stubMedia(true)
    const { container, rows } = chat({
      tops: [-2000, -1500, -900, -300],
      scrollHeight: 2400,
      clientHeight: 600,
      scrollTop: 1800,
    })
    mount()
    fireEvent.click(screen.getByRole('button', { name: en.questionJumpAria }))
    expect(container.scrollTo).toHaveBeenCalledWith({ top: 1800 - 300 - 0 - 24, behavior: 'instant' })
    expect(rows[3]?.classList.length).toBe(1)
    act(() => {
      vi.advanceTimersByTime(JUMP_FLASH_MS)
    })
    expect(rows[3]?.classList.length).toBe(0)
  })

  it('re-samples after content settles', async () => {
    vi.useFakeTimers()
    stubMedia(true)
    const { container } = chat({ tops: [0], scrollHeight: 2000, clientHeight: 600, scrollTop: 0 })
    mount()
    expect((screen.getByRole('button', { name: en.questionJumpAria }) as HTMLButtonElement).disabled).toBe(true)
    // A turn arrives and the reader scrolls on: the first question is now above them.
    const row = document.createElement('div')
    row.dataset.chatFlowKind = 'user'
    row.textContent = 'Q1'
    row.getBoundingClientRect = () => rect(400)
    container.append(row)
    const first = container.querySelector<HTMLElement>('[data-chat-flow-kind="user"]')
    if (first !== null) first.getBoundingClientRect = () => rect(-400)
    Object.defineProperty(container, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(container, 'scrollTop', { value: 400, configurable: true, writable: true })
    await act(async () => {})
    act(() => {
      vi.advanceTimersByTime(CONTENT_SETTLE_MS)
    })
    expect((screen.getByRole('button', { name: en.questionJumpAria }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('re-arms when a Session switch replaces the conversation', async () => {
    vi.useFakeTimers()
    stubMedia(true)
    // Session A, read from its top: the first question is on screen, nothing is above it.
    chat({ tops: [0, 400, 800], scrollHeight: 2000, clientHeight: 600, scrollTop: 0 })
    mount()
    const button = () => screen.getByRole('button', { name: en.questionJumpAria }) as HTMLButtonElement
    expect(button().disabled).toBe(true)
    // The Host remounts every session-scoped slot on a switch, so the flow seat this module
    // measured leaves and a fresh one arrives — same page, new tree, reader at the floor.
    document.querySelector('[data-slot="conversation.chat.flow"]')?.remove()
    chat({ tops: [-900, 400], scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 }, true)
    // No scroll and no quiet period: the switch alone has to re-arm the sample, otherwise the
    // control keeps the previous Session's "nothing above you" and swallows the tap.
    await act(async () => {})
    expect(button().disabled).toBe(false)
  })

  it('drops the seat when the conversation leaves with the Session', async () => {
    vi.useFakeTimers()
    stubMedia(true)
    chat({ tops: [-900, 400], scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 })
    mount()
    expect(seat()).not.toBeNull()
    document.querySelector('[data-slot="conversation.chat.flow"]')?.remove()
    await act(async () => {})
    expect(seat()).toBeNull()
  })

  it('keeps the jump when the Host still holds a paging anchor', () => {
    stubMedia(true)
    const { container } = chat({
      tops: [-2000, -1500, -900, -300],
      scrollHeight: 2400,
      clientHeight: 600,
      scrollTop: 1800,
    })
    // The Host's own contract, reproduced: while a history page's anchor is retained the
    // chat view ignores the scrollport and writes its position back, and only a reading
    // gesture releases it. A jump that skips the gesture is silently undone — the tap that
    // looks like it did nothing.
    let paging = true
    let top = 1800
    Object.defineProperty(container, 'scrollTop', {
      get: () => top,
      set: (value: number) => {
        top = paging ? 1800 : value
      },
      configurable: true,
    })
    container.addEventListener(
      'wheel',
      () => {
        paging = false
      },
      true,
    )
    container.scrollTo = ((options: ScrollToOptions) => {
      container.scrollTop = Math.round(options.top ?? 0)
    }) as typeof container.scrollTo
    mount()
    fireEvent.click(screen.getByRole('button', { name: en.questionJumpAria }))
    // 1800 + (-300) - 24: the landed question sits 24px below the scrollport top.
    expect(container.scrollTop).toBe(1476)
  })

  it('keeps sampling while an answer streams instead of waiting for quiet', async () => {
    vi.useFakeTimers()
    stubMedia(true)
    const { container } = chat({ tops: [0], scrollHeight: 2000, clientHeight: 600, scrollTop: 0 })
    mount()
    const button = () => screen.getByRole('button', { name: en.questionJumpAria }) as HTMLButtonElement
    expect(button().disabled).toBe(true)
    // The answer grows past the first screen while tokens keep arriving: the question leaves
    // the top of the scrollport and the reader stays at the floor.
    const first = container.querySelector<HTMLElement>('[data-chat-flow-kind="user"]')
    if (first !== null) first.getBoundingClientRect = () => rect(-400)
    Object.defineProperty(container, 'scrollTop', { value: 400, configurable: true, writable: true })
    // Ten tokens inside one settle window. A debounce restarts its timer on each of them and
    // would not sample until the turn ended; the throttle samples inside the window.
    for (let token = 0; token < 10; token += 1) {
      container.append(document.createElement('span'))
      await act(async () => {})
      act(() => {
        vi.advanceTimersByTime(CONTENT_SETTLE_MS / 10)
      })
    }
    expect(button().disabled).toBe(false)
  })
})
