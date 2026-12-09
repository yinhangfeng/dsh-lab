// @vitest-environment jsdom
import * as React from 'react'
import { Context } from '@deepseek-ai/cordis'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { Settings, dicts } from '../src/client/index.ts'
import type { Candidate, ManagerView, SkillsView } from '../src/client/types.ts'

const en = dicts.en
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  cleanup()
  for (const close of cleanups.splice(0)) await close()
})
function fixture(
  denied: string[] = [],
  overrides: Partial<ManagerView> = {},
  sourceOverrides: Partial<SkillsView> = {},
) {
  const ctx = new Context(),
    calls: Array<{ namespace: string; method: string; request: unknown }> = []
  let manager: ManagerView = {
    revision: 0,
    candidates: [
      {
        id: 'dev',
        runtimeId: 'preset-repo-a-dev',
        variants: { standard: true, ptc: false, opsPtc: false },
        commit: 'a',
        valid: true,
        selected: false,
        status: 'available',
        spec: {
          id: 'dev',
          name: 'Development',
          description: 'Development description',
          prompt: 'literal <tag>',
          toolset: 'standard',
          skills: ['one'],
          plugins: [],
        },
      },
    ],
    localPresets: [],
    catalogError: null,
    ptcAvailable: true,
    opsAvailable: true,
    coldResumeLimitation: 'Running Agents keep their leases.',
    ...overrides,
  }
  const config = {
    repository: 'git@host:skills.git',
    branch: 'main',
    cacheRoot: '/cache',
    manifestPath: 'skills.json',
    presetManifestPath: 'presets.json',
    selectionMode: 'repository' as const,
    selectedSkills: ['one'],
    autoSync: false,
    checkIntervalMinutes: 30,
  }
  let skills: SkillsView = {
    config,
    effectiveConfig: config,
    pending: false,
    status: {
      state: 'ready',
      commit: 'a',
      lastAttempt: null,
      lastSuccess: null,
      error: null,
      nextCheck: null,
      operation: null,
    },
    pendingStatus: null,
    skills: [],
    available: [
      { name: 'one', description: 'first', valid: true, selected: true },
      { name: 'two', description: 'second', valid: true, selected: false },
    ],
    ...sourceOverrides,
  }
  let conflict = false
  const dispatch = async (namespace: string, method: string, request?: unknown) => {
    calls.push({ namespace, method, request })
    if (namespace === 'presetSource') {
      if (method === 'save') skills = { ...skills, config: request as SkillsView['config'], pending: true }
      return { ok: true, value: skills }
    }
    if (method === 'list') return { ok: true, value: manager }
    if (conflict) {
      conflict = false
      manager = { ...manager, revision: manager.revision + 1 }
      return { ok: false, error: { code: 'PRESET_CAS_CONFLICT', message: 'Conflict' } }
    }
    const input = request as Record<string, unknown>
    manager = { ...manager, revision: manager.revision + 1 }
    if (method === 'setRepositorySelection')
      manager = {
        ...manager,
        candidates: manager.candidates.map((item) => ({
          ...item,
          selected: (input.ids as string[]).includes(item.runtimeId),
        })),
      }
    if (method === 'setVariants')
      manager = {
        ...manager,
        candidates: manager.candidates.map((item) =>
          item.runtimeId === input.runtimeId ? { ...item, variants: input.variants as Candidate['variants'] } : item,
        ),
      }
    if (method === 'createBlank')
      manager = {
        ...manager,
        localPresets: [
          ...manager.localPresets,
          {
            id: 'local-1',
            enabled: true,
            variants: { standard: true, ptc: false, opsPtc: false },
            status: 'ready',
            spec: {
              id: 'local-1',
              name: String(input.name),
              description: String(input.description),
              prompt: String(input.prompt),
              skills: input.skills as string[],
              toolset: 'standard',
              plugins: [],
            },
          },
        ],
      }
    return { ok: true, value: manager }
  }
  ctx.provide('remote')
  ctx.set('remote', {
    presetSource: Object.fromEntries(
      ['view', 'save', 'sync', 'cancel'].map((method) => [
        method,
        (request?: unknown) => dispatch('presetSource', method, request),
      ]),
    ),
    presetManager: Object.fromEntries(
      [
        'list',
        'setRepositorySelection',
        'createBlank',
        'copyRepository',
        'updateLocal',
        'setLocalEnabled',
        'removeLocal',
        'confirmRepositoryUpdate',
        'setVariants',
      ].map((method) => [method, (request?: unknown) => dispatch('presetManager', method, request)]),
    ),
  })
  const localeSnapshot = { active: 'en' }
  ctx.provide('locale')
  ctx.set('locale', {
    subscribe: () => () => {},
    getSnapshot: () => localeSnapshot,
    bind: () => (key: keyof typeof en) => en[key],
  })
  cleanups.push(async () => {
    await ctx.fiber.dispose()
  })
  return {
    ctx,
    calls,
    useRemoteAccess: (name: string) => !denied.includes(name),
    conflictOnce() {
      conflict = true
    },
  }
}

describe('typed Preset settings source DOM', () => {
  it('requires a repository before discovery or manual sync and allows saving a real source', async () => {
    const config = {
      repository: '',
      branch: 'master',
      cacheRoot: '/cache',
      manifestPath: '',
      presetManifestPath: 'dsh/presets',
      autoSync: true,
      checkIntervalMinutes: 240,
    }
    const f = fixture(
      [],
      { candidates: [] },
      {
        config,
        effectiveConfig: config,
        available: [],
        status: {
          state: 'unavailable',
          commit: null,
          lastAttempt: null,
          lastSuccess: null,
          error: null,
          nextCheck: null,
          operation: null,
        },
      },
    )
    render(<Settings {...f} />)
    const discoverySync = (await screen.findByRole('button', { name: en.sync })) as HTMLButtonElement
    expect(discoverySync.disabled).toBe(true)
    expect(screen.getByRole('button', { name: en.create }).hasAttribute('disabled')).toBe(false)
    fireEvent.click(screen.getByRole('tab', { name: en.sourceTab }))
    const repository = (await screen.findByRole('textbox', { name: en.repository })) as HTMLInputElement
    expect(repository.value).toBe('')
    expect(repository.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getAllByText(en.repositoryRequired).length).toBeGreaterThan(0)
    const sync = screen.getByRole('button', { name: en.sync }) as HTMLButtonElement
    expect(sync.disabled).toBe(true)
    expect(f.calls.some((call) => call.method === 'sync')).toBe(false)
    fireEvent.change(repository, { target: { value: 'git@git.example.com:acme/presets.git' } })
    expect(repository.getAttribute('aria-invalid')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    fireEvent.click(screen.getByRole('button', { name: en.confirm }))
    await screen.findByText(en.saved)
    expect(f.calls.find((call) => call.method === 'save')?.request).toMatchObject({
      repository: 'git@git.example.com:acme/presets.git',
    })
    expect(f.calls.some((call) => call.method === 'sync')).toBe(false)
    expect((screen.getByRole('button', { name: en.sync }) as HTMLButtonElement).disabled).toBe(false)
  })
  it('renders read-only state without attempting denied operations and uses real tab keyboard navigation', async () => {
    const f = fixture(['presetManager/list', 'presetSource/view'])
    render(<Settings {...f} />)
    expect(screen.getAllByText(en.readOnly)).toHaveLength(2)
    fireEvent.keyDown(screen.getByRole('tab', { name: en.presetsTab }), { key: 'ArrowRight' })
    expect(screen.getByRole('tab', { name: en.sourceTab }).getAttribute('aria-selected')).toBe('true')
    expect(f.calls).toEqual([])
  })
  it('imports only the explicitly confirmed repository subset without changing capabilities', async () => {
    const f = fixture()
    render(<Settings {...f} />)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Development' }))
    fireEvent.click(screen.getByRole('button', { name: en.saveSelection }))
    expect(f.calls.filter((call) => call.method === 'setRepositorySelection')).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: en.confirm }))
    await waitFor(() =>
      expect(f.calls.find((call) => call.method === 'setRepositorySelection')?.request).toEqual({
        expectedRevision: 0,
        ids: ['preset-repo-a-dev'],
        confirmed: true,
      }),
    )
    expect(await screen.findByText(en.selectionSaved)).not.toBeNull()
  })
  it('adds the PTC toolset variant through the confirmed settings action', async () => {
    const f = fixture()
    render(<Settings {...f} />)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Development' }))
    fireEvent.click(screen.getByRole('button', { name: en.saveSelection }))
    fireEvent.click(screen.getByRole('button', { name: en.confirm }))
    await waitFor(() => expect(f.calls.some((call) => call.method === 'setRepositorySelection')).toBe(true))
    // The imported row now exposes both combinations; enabling PTC registers a second preset.
    fireEvent.click(await screen.findByRole('checkbox', { name: en.ptcVariant }))
    await waitFor(() =>
      expect(f.calls.find((call) => call.method === 'setVariants')?.request).toEqual({
        expectedRevision: 1,
        runtimeId: 'preset-repo-a-dev',
        variants: { standard: true, ptc: true, opsPtc: false },
        confirmed: true,
      }),
    )
    expect(await screen.findByText(en.variantsSaved)).not.toBeNull()
  })
  it('offers the OPS PTC combination and disables it when dsh-ops is absent', async () => {
    const f = fixture()
    render(<Settings {...f} />)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Development' }))
    fireEvent.click(screen.getByRole('button', { name: en.saveSelection }))
    fireEvent.click(screen.getByRole('button', { name: en.confirm }))
    await waitFor(() => expect(f.calls.some((call) => call.method === 'setRepositorySelection')).toBe(true))
    fireEvent.click(await screen.findByRole('checkbox', { name: en.opsVariant }))
    await waitFor(() =>
      expect(f.calls.find((call) => call.method === 'setVariants')?.request).toEqual({
        expectedRevision: 1,
        runtimeId: 'preset-repo-a-dev',
        variants: { standard: true, ptc: false, opsPtc: true },
        confirmed: true,
      }),
    )
  })
  it('disables the OPS PTC combination when the profile has no dsh-ops', async () => {
    const f = fixture([], { opsAvailable: false })
    render(<Settings {...f} />)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Development' }))
    fireEvent.click(screen.getByRole('button', { name: en.saveSelection }))
    fireEvent.click(screen.getByRole('button', { name: en.confirm }))
    await waitFor(() => expect(f.calls.some((call) => call.method === 'setRepositorySelection')).toBe(true))
    const control = (await screen.findByRole('checkbox', { name: en.opsVariant })) as HTMLInputElement
    expect(control.disabled).toBe(true)
    expect(await screen.findByText(en.opsUnavailable)).not.toBeNull()
  })
  it('creates a blank independent preset with literal prompt text', async () => {
    const f = fixture()
    render(<Settings {...f} />)
    await screen.findByRole('checkbox', { name: 'Development' })
    fireEvent.click(screen.getByRole('button', { name: en.create }))
    fireEvent.change(screen.getByRole('textbox', { name: en.name }), { target: { value: 'My work' } })
    fireEvent.change(screen.getByRole('textbox', { name: en.prompt }), {
      target: { value: '<script>literal</script>' },
    })
    fireEvent.click(screen.getByRole('button', { name: en.createPreset }))
    await waitFor(() =>
      expect(f.calls.find((call) => call.method === 'createBlank')?.request).toMatchObject({
        expectedRevision: 0,
        name: 'My work',
        prompt: '<script>literal</script>',
        skills: [],
      }),
    )
    expect(await screen.findByText(en.created)).not.toBeNull()
    expect(document.querySelector('script')).toBeNull()
  })
  it('preserves a rejected selection draft and requires explicit adoption of the latest revision', async () => {
    const f = fixture()
    render(<Settings {...f} />)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Development' }))
    f.conflictOnce()
    fireEvent.click(screen.getByRole('button', { name: en.saveSelection }))
    fireEvent.click(screen.getByRole('button', { name: en.confirm }))
    expect(await screen.findByRole('alert')).not.toBeNull()
    expect((screen.getByRole('checkbox', { name: 'Development' }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: en.rebase }))
    fireEvent.click(screen.getByRole('button', { name: en.saveSelection }))
    fireEvent.click(screen.getByRole('button', { name: en.confirm }))
    await waitFor(() =>
      expect(f.calls.filter((call) => call.method === 'setRepositorySelection').at(-1)?.request).toMatchObject({
        expectedRevision: 1,
      }),
    )
  })
  it('saves a confirmed pending source while keeping the effective source available', async () => {
    const f = fixture()
    render(<Settings {...f} />)
    await screen.findByRole('checkbox', { name: 'Development' })
    fireEvent.click(screen.getByRole('tab', { name: en.sourceTab }))
    fireEvent.change(screen.getByRole('textbox', { name: en.repository }), { target: { value: 'git@host:new.git' } })
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    expect(f.calls.some((call) => call.method === 'save')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: en.confirm }))
    await waitFor(() =>
      expect(f.calls.find((call) => call.method === 'save')?.request).toMatchObject({ repository: 'git@host:new.git' }),
    )
    expect(await screen.findByText(en.pendingHint)).not.toBeNull()
  })
})
