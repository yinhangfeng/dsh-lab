// @vitest-environment jsdom
import * as React from 'react'
import { Context } from '@deepseek-ai/cordis'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DirectoryStore, DirectoryState } from '../../src/client/directory-types.ts'
import { HeaderDirectoryMenu, __pure } from '../../src/client/index.ts'
import { snapshot } from './snapshot-fixture.ts'

const en = __pure.text.en
const t = (key: keyof typeof en) => en[key]
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
async function fixture(single = false) {
  const ctx = new Context(),
    openSession = vi.fn(),
    data = snapshot()
  if (single) data.agents = data.agents.slice(0, 1)
  ctx.provide('uiWorkspace')
  ctx.set('uiWorkspace', { openSession })
  ctx.provide('sidebarRight')
  ctx.set('sidebarRight', { mounted: { getSnapshot: () => 'seat', subscribe: () => () => {} } })
  const value: DirectoryState = { status: 'ready', snapshot: data }
  const store: DirectoryStore = {
    getSnapshot: () => value,
    subscribe: () => () => {},
    retain: () => ({ dispose() {} }),
    refresh() {},
    dispose() {},
    size: () => 1,
  }
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0))
  vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id))
  const props = { ctx, store, t, sessionId: 'seat', launcherState: __pure.createLauncherState() }
  return { ctx, data, openSession, props }
}

describe('Agent wrote-directory icon', () => {
  it('shows only the writing Agent in the matching checkout, not every Agent or dirty checkout', async () => {
    const f = await fixture()
    try {
      f.data.agents[0]!.directories[0]!.written = true
      f.data.gitStatus = {
        '/workspace/b': { state: 'dirty', checkedAt: 0 },
        '/workspace/a': { state: 'clean', checkedAt: 0 },
      }
      render(<HeaderDirectoryMenu {...f.props} />)
      fireEvent.click(screen.getByRole('button', { name: /^Task directories/ }))
      const icons = await screen.findAllByRole('img', { name: en.agentWritten })
      expect(icons).toHaveLength(1)
      const owner = icons[0]!.closest('[data-agent-id]')!
      expect(owner.getAttribute('data-agent-id')).toBe('seat')
      expect(owner.closest('[data-dev-kit="launch-row"]')?.querySelector('[data-directory-path]')?.textContent).toBe(
        'a',
      )
      expect(icons[0]!.querySelector('svg')?.getAttribute('width')).toBe('14')
      expect(icons[0]!.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
      expect(icons[0]!.querySelectorAll('svg path')).toHaveLength(2)
      expect(document.querySelector('button button,button a')).toBeNull()
      expect(owner.querySelector('button')?.getAttribute('aria-label')).toContain(en.agentWritten)
      fireEvent.click(owner.querySelector('button')!)
      expect(f.openSession).toHaveBeenCalledExactlyOnceWith('seat')
    } finally {
      cleanup()
      await f.ctx.fiber.dispose()
    }
  })
  it('keeps an icon for a single Agent which wrote a directory but has since moved cwd', async () => {
    const f = await fixture(true)
    try {
      f.data.agents[0]!.directories[1]!.written = true
      render(<HeaderDirectoryMenu {...f.props} />)
      fireEvent.click(screen.getByRole('button', { name: /^Task directories/ }))
      const icon = await screen.findByRole('img', { name: en.agentWritten })
      const owner = icon.closest('[data-agent-id]')!
      expect(owner.textContent).not.toContain('cwd')
      expect(owner.textContent).not.toContain('Main Agent')
      expect(owner.closest('[data-dev-kit="launch-row"]')?.querySelector('[data-directory-path]')?.textContent).toBe(
        'b',
      )
      expect(f.openSession).not.toHaveBeenCalled()
    } finally {
      cleanup()
      await f.ctx.fiber.dispose()
    }
  })
  it('marks workspace files only when the Agent write-root matches this task workspace', async () => {
    const f = await fixture()
    try {
      f.data.agents[0]!.writtenWorkspace = '/workspace'
      f.data.agents[1]!.writtenWorkspace = '/workspace/b'
      f.data.agents[0]!.currentCwd = '/workspace'
      f.data.agents[1]!.currentCwd = '/workspace'
      render(<HeaderDirectoryMenu {...f.props} />)
      fireEvent.click(screen.getByRole('button', { name: /^Task directories/ }))
      const workspace = (
        await screen.findByRole('menuitem', { name: /^Open folder: Return to whole workspace/ })
      ).closest('[data-dev-kit="launch-row"]')!
      expect(within(workspace as HTMLElement).getAllByRole('img', { name: en.agentWritten })).toHaveLength(1)
      expect(workspace.querySelector('[data-agent-id="child"] [data-agent-written]')).toBeNull()
    } finally {
      cleanup()
      await f.ctx.fiber.dispose()
    }
  })
  it('keeps the pen outside the directory pill, and never leaves an empty pill', async () => {
    const f = await fixture()
    try {
      // A single Agent that wrote here but whose cwd is elsewhere: the pen must stand
      // alone, because a pill wrapped around one glyph reads as a button.
      f.data.agents[0]!.directories[0]!.written = true
      f.data.agents[0]!.currentCwd = '/workspace/b'
      render(<HeaderDirectoryMenu {...f.props} />)
      fireEvent.click(screen.getByRole('button', { name: /^Task directories/ }))
      await screen.findAllByRole('menuitem', { name: /^Open folder/ })
      const row = [...document.querySelectorAll('[data-dev-kit="launch-row"]')].find(
        (candidate) => candidate.querySelector('[data-directory-path]')?.textContent === 'a',
      )!
      const pen = row.querySelector('[data-agent-written]')!
      // Not a descendant of the tag: the two marks are siblings inside the wrapper.
      expect(pen.closest('[data-tone]')).toBeNull()
      expect(pen.parentElement?.className).toMatch(/agentTagWrap/)
      // And nothing renders a pill with no text.
      for (const tag of row.querySelectorAll('[data-tone]')) expect((tag.textContent ?? '').trim()).not.toBe('')
    } finally {
      cleanup()
      await f.ctx.fiber.dispose()
    }
  })
  it('accepts old snapshots without flags and rejects false, numeric or fabricated write bits', () => {
    const data = snapshot()
    expect(__pure.validSnapshot(data, 'seat')).toBe(true)
    for (const written of [false, 'true', 1, null]) {
      const candidate = structuredClone(data)
      Object.assign(candidate.agents[0]!.directories[0]!, { written })
      expect(__pure.validSnapshot(candidate, 'seat')).toBe(false)
    }
    data.agents[0]!.directories[0]!.written = true
    expect(__pure.validSnapshot(data, 'seat')).toBe(true)
    for (const writtenWorkspace of [true, '', '/good\ninvalid']) {
      const candidate = structuredClone(data)
      Object.assign(candidate.agents[0]!, { writtenWorkspace })
      expect(__pure.validSnapshot(candidate, 'seat')).toBe(false)
    }
  })
})
