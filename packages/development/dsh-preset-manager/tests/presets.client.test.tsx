// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { Presets, dicts } from '../src/client/index.ts'
import type { ManagerView, SkillsView } from '../src/client/types.ts'

const en = dicts.en
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  cleanup()
  for (const close of cleanups.splice(0)) await close()
})

const spec = (id: string, name: string) => ({
  id,
  name,
  description: `${name} description`,
  prompt: `prompt for ${name}`,
  toolset: 'standard' as const,
  skills: ['one'],
  plugins: [],
})

function fixture() {
  const ctx = new Context(),
    calls: Array<{ method: string; request: unknown }> = []
  let manager: ManagerView = {
    revision: 0,
    candidates: [
      {
        id: 'dev',
        runtimeId: 'preset-repo-dev',
        commit: 'a',
        valid: true,
        selected: false,
        variants: { standard: true, ptc: false, opsPtc: false },
        status: 'available',
        spec: spec('dev', 'Development'),
      },
      {
        id: 'review',
        runtimeId: 'preset-repo-review',
        commit: 'a',
        valid: true,
        selected: false,
        variants: { standard: true, ptc: false, opsPtc: false },
        status: 'needs-confirmation',
        spec: spec('review', 'Review'),
      },
    ],
    localPresets: [],
    catalogError: null,
    ptcAvailable: true,
    opsAvailable: true,
    coldResumeLimitation: 'Running Agents keep their leases.',
  }
  const config = {
    repository: 'git@host:skills.git',
    branch: 'main',
    cacheRoot: '/cache',
    manifestPath: 'skills.json',
    presetManifestPath: 'presets.json',
    autoSync: false,
    checkIntervalMinutes: 30,
  }
  const skills: SkillsView = {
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
    available: [{ name: 'one', description: 'first', valid: true, selected: true }],
  }
  const dispatch = async (namespace: string, method: string, request?: unknown) => {
    calls.push({ method, request })
    if (namespace === 'presetSource') return { ok: true, value: skills }
    if (method === 'list') return { ok: true, value: manager }
    const input = request as Record<string, unknown>
    manager = { ...manager, revision: manager.revision + 1 }
    if (method === 'copyRepository') {
      const source = manager.candidates.find((item) => item.id === input.repositoryId)!.spec!
      manager = {
        ...manager,
        localPresets: [
          ...manager.localPresets,
          {
            id: 'local-copy',
            enabled: true,
            variants: { standard: true, ptc: false, opsPtc: false },
            status: 'ready',
            spec: { ...source, id: 'local-copy' },
          },
        ],
      }
    }
    if (method === 'createBlank')
      manager = {
        ...manager,
        localPresets: [
          ...manager.localPresets,
          {
            id: 'local-new',
            enabled: true,
            variants: { standard: true, ptc: false, opsPtc: false },
            status: 'ready',
            spec: {
              ...spec('local-new', String(input.name)),
              description: String(input.description),
              prompt: String(input.prompt),
              skills: input.skills as string[],
            },
          },
        ],
      }
    if (method === 'setLocalEnabled')
      manager = {
        ...manager,
        localPresets: manager.localPresets.map((item) =>
          item.id === input.id ? { ...item, enabled: Boolean(input.enabled) } : item,
        ),
      }
    if (method === 'removeLocal')
      manager = { ...manager, localPresets: manager.localPresets.filter((item) => item.id !== input.id) }
    if (method === 'setRepositorySelection')
      manager = {
        ...manager,
        candidates: manager.candidates.map((item) => ({
          ...item,
          selected: (input.ids as string[]).includes(item.runtimeId),
        })),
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
      ].map((method) => [method, (request?: unknown) => dispatch('presetManager', method, request)]),
    ),
  })
  ctx.provide('locale')
  const snapshot = { active: 'en' }
  ctx.set('locale', {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    bind: () => (key: keyof typeof en) => en[key],
  })
  cleanups.push(async () => {
    await ctx.fiber.dispose()
  })
  return { ctx, calls, useRemoteAccess: () => true }
}

const confirm = (label: string, accept = en.confirm) => {
  const dialog = screen.getByRole('dialog', { name: label })
  return within(dialog).getByRole('button', { name: accept })
}

describe('Preset preset manager actions', () => {
  it('shows a repository definition in a read-only dialog and closes it again', async () => {
    const f = fixture()
    render(<Presets {...f} sourceRevision={0} syncing={false} />)
    await screen.findByText('Development')
    fireEvent.click(screen.getAllByRole('button', { name: en.view })[0]!)
    const dialog = await screen.findByRole('dialog', { name: 'Development' })
    expect((within(dialog).getByDisplayValue('prompt for Development') as HTMLTextAreaElement).readOnly).toBe(true)
    fireEvent.click(within(dialog).getByRole('button', { name: en.close }))
    expect(screen.queryByRole('dialog', { name: 'Development' })).toBeNull()
  })

  it('opens the create dialog prefilled from a repository preset and writes only on save', async () => {
    const f = fixture()
    render(<Presets {...f} sourceRevision={0} syncing={false} />)
    await screen.findByText('Development')
    fireEvent.click(screen.getAllByRole('button', { name: en.copy })[0]!)
    const dialog = await screen.findByRole('dialog', { name: en.copyPresetTitle })
    expect((within(dialog).getByRole('textbox', { name: en.name }) as HTMLInputElement).value).toBe('Development')
    expect((within(dialog).getByDisplayValue('prompt for Development') as HTMLTextAreaElement).value).toBe(
      'prompt for Development',
    )
    // Nothing exists until the user saves the dialog, so a taken name is a field to correct.
    expect(f.calls.find((call) => call.method === 'copyRepository')).toBeUndefined()
    fireEvent.change(within(dialog).getByRole('textbox', { name: en.name }), { target: { value: 'My Development' } })
    fireEvent.click(within(dialog).getByRole('button', { name: en.createPreset }))
    await waitFor(() =>
      expect(f.calls.find((call) => call.method === 'copyRepository')?.request).toMatchObject({
        repositoryId: 'dev',
        expectedRevision: 0,
        name: 'My Development',
        variants: { standard: true, ptc: false, opsPtc: false },
      }),
    )
  })

  it('creates a preset with the toolset combinations chosen in the dialog', async () => {
    const f = fixture()
    render(<Presets {...f} sourceRevision={0} syncing={false} />)
    await screen.findByText('Development')
    fireEvent.click(screen.getByRole('button', { name: en.create }))
    fireEvent.change(screen.getByRole('textbox', { name: en.name }), { target: { value: 'Mine' } })
    fireEvent.click(screen.getByRole('checkbox', { name: en.ptcVariant }))
    fireEvent.click(screen.getByRole('button', { name: en.createPreset }))
    await waitFor(() =>
      expect(f.calls.find((call) => call.method === 'createBlank')?.request).toMatchObject({
        name: 'Mine',
        variants: { standard: true, ptc: true, opsPtc: false },
      }),
    )
  })

  it('refuses a copy whose name a local preset already owns, without writing it', async () => {
    const f = fixture()
    render(<Presets {...f} sourceRevision={0} syncing={false} />)
    await screen.findByText('Development')
    // A local preset already owns the name the repository preset would copy.
    fireEvent.click(screen.getByRole('button', { name: en.create }))
    fireEvent.change(screen.getByRole('textbox', { name: en.name }), { target: { value: 'Development' } })
    fireEvent.click(screen.getByRole('button', { name: en.createPreset }))
    await waitFor(() => expect(f.calls.some((call) => call.method === 'createBlank')).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: en.close }))
    f.calls.length = 0
    fireEvent.click(screen.getAllByRole('button', { name: en.copy })[0]!)
    const dialog = await screen.findByRole('dialog', { name: en.copyPresetTitle })
    fireEvent.click(within(dialog).getByRole('button', { name: en.createPreset }))
    expect(await screen.findByText(en.duplicateName)).not.toBeNull()
    expect(f.calls.find((call) => call.method === 'copyRepository')).toBeUndefined()
  })

  it('creates a blank preset and saves it through the editor', async () => {
    const f = fixture()
    render(<Presets {...f} sourceRevision={0} syncing={false} />)
    await screen.findByText('Development')
    fireEvent.click(screen.getByRole('button', { name: en.create }))
    fireEvent.change(screen.getByRole('textbox', { name: en.name }), { target: { value: 'Mine' } })
    fireEvent.change(screen.getByRole('textbox', { name: en.prompt }), { target: { value: 'literal' } })
    fireEvent.click(screen.getByRole('button', { name: en.createPreset }))
    await waitFor(() =>
      expect(f.calls.find((call) => call.method === 'createBlank')?.request).toMatchObject({
        name: 'Mine',
        prompt: 'literal',
      }),
    )
  })

  it('requires confirmation before disabling, deleting and reviewing a capability update', async () => {
    const f = fixture()
    render(<Presets {...f} sourceRevision={0} syncing={false} />)
    await screen.findByText('Development')
    fireEvent.click(screen.getAllByRole('button', { name: en.copy })[0]!)
    const dialog = await screen.findByRole('dialog', { name: en.copyPresetTitle })
    fireEvent.click(within(dialog).getByRole('button', { name: en.createPreset }))
    await waitFor(() => expect(f.calls.some((call) => call.method === 'copyRepository')).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: en.close }))
    fireEvent.click(screen.getByRole('button', { name: en.disable }))
    confirm(en.disableConfirm).click()
    await waitFor(() =>
      expect(f.calls.find((call) => call.method === 'setLocalEnabled')?.request).toMatchObject({
        enabled: false,
        confirmed: true,
      }),
    )
    fireEvent.click(await screen.findByRole('button', { name: en.remove }))
    confirm(en.deleteConfirm, en.remove).click()
    await waitFor(() =>
      expect(f.calls.find((call) => call.method === 'removeLocal')?.request).toMatchObject({ confirmed: true }),
    )
    fireEvent.click(await screen.findByRole('button', { name: en.update }))
    confirm(en.updateConfirm).click()
    await waitFor(() =>
      expect(f.calls.find((call) => call.method === 'confirmRepositoryUpdate')?.request).toMatchObject({
        repositoryId: 'review',
        confirmed: true,
      }),
    )
  })

  it('keeps a draft when the user backs out of a confirmation', async () => {
    const f = fixture()
    render(<Presets {...f} sourceRevision={0} syncing={false} />)
    await screen.findByText('Development')
    fireEvent.click(screen.getAllByRole('checkbox')[0]!)
    fireEvent.click(screen.getByRole('button', { name: en.saveSelection }))
    const dialog = screen.getByRole('dialog', { name: en.selectionConfirm })
    fireEvent.click(within(dialog).getByRole('button', { name: en.cancelAction }))
    expect(f.calls.some((call) => call.method === 'setRepositorySelection')).toBe(false)
    expect((screen.getAllByRole('checkbox')[0] as HTMLInputElement).checked).toBe(true)
  })
})
