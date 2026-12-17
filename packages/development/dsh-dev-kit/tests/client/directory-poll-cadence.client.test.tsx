// @vitest-environment jsdom
/**
 * The ambient composer strip keeps a detail reader alive for a whole conversation, so the
 * detail poll is a background cost, not an "open menu" cost. The cost per refresh is what
 * keeps that affordable — one status probe, with checkout identity on its own slow gate —
 * so these tests pin the poll cadence and the immediate poll a new consumer triggers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { __pure } from '../../src/client/index.ts'
import type { DirectoryFetch } from '../../src/client/directory-types.ts'
import { snapshot } from './snapshot-fixture.ts'

const reply = (value: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(value) })

afterEach(() => {
  vi.useRealTimers()
})

function store(fetch: DirectoryFetch) {
  return __pure.createDirectoryStore({ routeUrl: () => 'https://host/dev-kit/api/directories', fetch })
}

describe('detail poll cadence', () => {
  it('keeps the strip current on its background cadence', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn<DirectoryFetch>().mockResolvedValue(reply(snapshot()))
    const subject = store(fetch)
    const retained = subject.retain('seat')
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(fetch).toHaveBeenCalledTimes(1)
      // The strip is always visible, so it must keep reading rather than go stale.
      await vi.advanceTimersByTimeAsync(5000)
      expect(fetch).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(5000)
      expect(fetch).toHaveBeenCalledTimes(3)
    } finally {
      retained.dispose()
      subject.dispose()
    }
  })

  it('renews checkout Git status at its slow demand gate instead of on every poll', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn<DirectoryFetch>().mockResolvedValue(reply(snapshot()))
    const subject = store(fetch)
    const retained = subject.retain('seat')
    const demands = () => fetch.mock.calls.map(([url]) => new URL(url).searchParams.get('git'))
    try {
      await vi.advanceTimersByTimeAsync(0)
      // A fresh page load only reuses the Host's cached reading.
      expect(demands()).toEqual([null])
      await vi.advanceTimersByTimeAsync(25_000)
      expect(demands().every((value) => value === null)).toBe(true)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(demands().at(-1)).toBe('1')
      // An explicit refresh demands a renewal at once, without waiting for the gate.
      subject.refresh('seat')
      await vi.advanceTimersByTimeAsync(0)
      expect(demands().at(-1)).toBe('1')
    } finally {
      retained.dispose()
      subject.dispose()
    }
  })

  it('polls immediately when a second consumer arrives, so the menu opens on current data', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn<DirectoryFetch>().mockResolvedValue(reply(snapshot()))
    const subject = store(fetch)
    // The strip is already retaining; the menu opening is the second consumer.
    const strip = subject.retain('seat')
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(fetch).toHaveBeenCalledTimes(1)
      // Well inside the cadence window: only an arrival can explain a new request.
      await vi.advanceTimersByTimeAsync(1000)
      const menu = subject.retain('seat')
      try {
        await vi.advanceTimersByTimeAsync(0)
        expect(fetch).toHaveBeenCalledTimes(2)
        // The shared entry is what every subscriber reads, the strip included.
        expect(subject.getSnapshot('seat').status).toBe('ready')
      } finally {
        menu.dispose()
      }
    } finally {
      strip.dispose()
      subject.dispose()
    }
  })
})
