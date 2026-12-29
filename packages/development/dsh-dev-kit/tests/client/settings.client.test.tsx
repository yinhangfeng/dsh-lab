// @vitest-environment jsdom
import * as React from 'react'
import { cleanup, fireEvent, render, screen, waitFor, act, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import {
  DevKitSettings,
  settingsValues,
  settingsErrors,
  settingsOperations,
  SETTINGS_PATHS,
  DEFAULT_FAVORITE_COUNT,
  type SettingsValues,
  type ViewConfig,
} from '../../src/client/settings.tsx'
import { text } from '../../src/client/locale.ts'

// The coverage step runs the whole suite instrumented and in parallel; on a shared CI runner the
// heaviest files outlive the global bound. This file declares its own budget instead.
vi.setConfig({ testTimeout: 120_000 })

beforeEach(() => {
  // Group expansion lives in browser storage; a test that leaves one open must not leak it.
  localStorage.clear()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({})),
  )
  // Real Menu measures its portal; jsdom has no layout observer or media queries.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: false,
    media,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
type Config = {
  menuInHeader: boolean
  menuInSessionMenu: boolean
  showTerminalAction: boolean
  showCodeServerAction: boolean
  codeServer: { origin: string; port: number; basePath: string }
  network?: NonNullable<ViewConfig['network']>
  idleRestart: { enabled: boolean; timing?: { kind?: string; time?: string; weekdays?: number[] } }
  gwm?: { enabled?: boolean; source?: string; globalExecutable?: string }
  rpx?: { enabled?: boolean; stateDirectory?: string }
  directoryMenu?: boolean
  gitStatus?: boolean
  agentMarkers?: boolean
  quickCommands?: boolean
  sessionDocs?: boolean
  docsSkill?: boolean
  outline?: boolean
  sidebarDefault?: { enabled?: boolean; autoOpen?: boolean; tab?: string }
  sessionOrganization?: boolean
  sessionOrganizationDetails?: boolean
  sessionOrganizationAutomatic?: boolean
  sessionOrganizationAllowCreate?: boolean
  sessionOrganizationModel?: NonNullable<ViewConfig['sessionOrganizationModel']>
}
const en = text.en
const t = (key: keyof typeof en): string => en[key]
function fixture(writable = true) {
  let value: ConfigFormSnapshot<Config> = {
    status: 'ready',
    writable,
    revision: 7,
    base: {},
    user: {},
    value: {
      menuInHeader: true,
      menuInSessionMenu: false,
      showTerminalAction: true,
      showCodeServerAction: true,
      codeServer: { origin: '', port: 8080, basePath: '/' },
      idleRestart: { enabled: false },
    },
  }
  const listeners = new Set<() => void>()
  const form: ConfigForm<Config> = {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set: vi.fn(async () => true),
    unset: vi.fn(async () => true),
    mutate: vi.fn(async () => true),
  }
  return {
    form,
    listeners,
    replace(patch: Partial<ConfigFormSnapshot<Config>>) {
      value = { ...value, ...patch }
      for (const listener of listeners) listener()
    },
  }
}
const save = () => screen.getByRole('button', { name: en.save }) as HTMLButtonElement
/**
 * Every group starts collapsed, so a test opens the one it works in before reading its
 * controls; collapse behaviour itself is asserted through {@link collapsedRegion}.
 */
const region = (name: string) => {
  const section = screen.getByRole('region', { name })
  const toggle = within(section).getByRole('button', { name })
  if (toggle.getAttribute('aria-expanded') === 'false') fireEvent.click(toggle)
  return section
}
/** The group as it renders before any interaction: header and switch only. */
const collapsedRegion = (name: string) => screen.getByRole('region', { name })
const box = (container: HTMLElement, name: string) =>
  within(container).getByRole('checkbox', { name }) as HTMLInputElement
const field = (container: HTMLElement, name: string) =>
  within(container).getByRole('textbox', { name }) as HTMLInputElement
/** A finite choice renders the local `<select>`, which exposes the combobox role. */
const choice = (container: HTMLElement, name: string) =>
  within(container).getByRole('combobox', { name }) as HTMLSelectElement
/** rc.5 SettingsValueField keeps draft text intact and hints a numeric keypad. */
const numberField = (container: HTMLElement, name: string) => {
  const input = within(container).getByRole('textbox', { name }) as HTMLInputElement
  expect(input.getAttribute('inputmode')).toBe('numeric')
  return input
}
const select = (container: HTMLElement, name: string) =>
  within(container).getByRole('combobox', { name }) as HTMLSelectElement
const modelButton = (container: HTMLElement) =>
  within(container).getByRole('button', { name: en.organizationModelChoice }) as HTMLButtonElement
function openModelPicker(container: HTMLElement) {
  const button = modelButton(container)
  button.focus()
  fireEvent.click(button)
  return screen.getByRole('menu')
}
function chooseModel(container: HTMLElement, label: string) {
  const menu = openModelPicker(container)
  fireEvent.click(within(menu).getByText(label).closest('button[role="menuitem"]')!)
}
const modelChoices = Object.freeze([
  Object.freeze({ provider: '@official/scoped', model: 'fast.1', label: 'Official Fast' }),
  Object.freeze({ provider: 'other/provider', model: 'small/2', label: 'Other Small' }),
])
function organizationFixture(config: Partial<Config> = {}, writable = true) {
  const f = fixture(writable)
  f.replace({ value: { ...f.form.getSnapshot().value!, sessionOrganization: true, ...config } })
  return f
}

/** Every user-facing module owns one group with one switch at the top. */
const MODULES: Array<[string, string]> = [
  [en.moduleTaskDirectories, en.moduleTaskDirectories],
  [en.moduleCodeServer, en.moduleCodeServer],
  [en.moduleNetwork, en.moduleNetwork],
  [en.moduleQuickCommands, en.moduleQuickCommands],
  [en.moduleSessionDocs, en.moduleSessionDocs],
  [en.moduleOutline, en.moduleOutline],
  [en.moduleRepositories, en.moduleRepositories],
  [en.moduleHandoff, en.moduleHandoff],
  [en.sidebarDefaultSettings, en.sidebarDefaultSettings],
  [en.sidebarWidthSettings, en.sidebarWidthSettings],
  [en.moduleSessionOrganization, en.moduleSessionOrganization],
  [en.moduleModelFavorites, en.moduleModelFavorites],
  [en.moduleTurnNavigation, en.moduleTurnNavigation],
  [en.gwmSettings, en.gwmSettings],
  [en.moduleRpx, en.moduleRpx],
  [en.idleSettings, en.idleSettings],
]

describe('code-server surfaces', () => {
  it('keeps the right-panel tab on and the conversation View opt-in', () => {
    expect(settingsValues(undefined, undefined)).toMatchObject({ codeServerSidebarTab: true, codeServerView: false })
    expect(settingsValues({ codeServerSidebarTab: false, codeServerView: true }, undefined)).toMatchObject({
      codeServerSidebarTab: false,
      codeServerView: true,
    })
    expect(settingsOperations({ codeServerView: true })).toEqual([{ op: 'set', path: ['codeServerView'], value: true }])
    expect(settingsOperations({ codeServerSidebarTab: false })).toEqual([
      { op: 'set', path: ['codeServerSidebarTab'], value: false },
    ])
  })
})

describe('RPX settings leaf model', () => {
  it('preserves the old enabled default and displays only the explicit state directory', () => {
    expect(settingsValues(undefined, undefined)).toMatchObject({ rpxEnabled: true, rpxStateDirectory: '' })
    expect(settingsValues({ rpx: {} }, undefined)).toMatchObject({ rpxEnabled: true, rpxStateDirectory: '' })
    expect(settingsValues({ rpx: { enabled: false, stateDirectory: '/profile/rpx ' } }, undefined)).toMatchObject({
      rpxEnabled: false,
      rpxStateDirectory: '/profile/rpx ',
    })
  })
  it('maps every typed field and emits only the requested nested RPX leaves', () => {
    const paths: Record<keyof SettingsValues, string[]> = SETTINGS_PATHS
    expect(Object.keys(paths).sort()).toEqual(Object.keys(settingsValues(undefined, undefined)).sort())
    expect(settingsOperations({ rpxEnabled: false })).toEqual([{ op: 'set', path: ['rpx', 'enabled'], value: false }])
    expect(settingsOperations({ rpxStateDirectory: '/profile/rpx' })).toEqual([
      { op: 'set', path: ['rpx', 'stateDirectory'], value: '/profile/rpx' },
    ])
    expect(settingsOperations({ rpxStateDirectory: '' })).toEqual([
      { op: 'set', path: ['rpx', 'stateDirectory'], value: '' },
    ])
    expect(settingsOperations({}, new Set(['rpxStateDirectory']))).toEqual([
      { op: 'unset', path: ['rpx', 'stateDirectory'] },
    ])
    expect(settingsOperations({ rpxEnabled: false }, new Set(['rpxStateDirectory']))).toEqual([
      { op: 'set', path: ['rpx', 'enabled'], value: false },
      { op: 'unset', path: ['rpx', 'stateDirectory'] },
    ])
    expect(settingsOperations({})).toEqual([])
  })
  it.each([
    'relative',
    '~/.stacks/rpx',
    ' ',
    ' /profile/rpx',
    '/profile/rpx\0',
    '/profile/rpx\n',
    '/profile/rpx\u0085',
    '/profile/rpx\u009f',
    `/${'x'.repeat(4096)}`,
  ])('rejects invalid edited paths without validating or rewriting untouched config: %j', (rpxStateDirectory) => {
    const value = { ...settingsValues(undefined, undefined), rpxStateDirectory }
    expect(settingsErrors(value, new Set(['rpxStateDirectory']))).toEqual({
      rpxStateDirectory: 'invalidRpxStateDirectory',
    })
    expect(settingsErrors(value, new Set(['rpxEnabled']))).toEqual({})
  })
  it.each(['', '/', '/profile name/rpx ', `/${'x'.repeat(4095)}`])(
    'accepts a safe path exactly: %j',
    (rpxStateDirectory) => {
      expect(
        settingsErrors({ ...settingsValues(undefined, undefined), rpxStateDirectory }, new Set(['rpxStateDirectory'])),
      ).toEqual({})
    },
  )
})

describe('Session organization model policy in unified Settings', () => {
  it('keeps one module group, one first switch and no opt-in requests by default', () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} additionalModelChoices={modelChoices} t={t} />)
    expect(screen.getAllByRole('region')).toHaveLength(MODULES.length + 1)
    const section = region(en.moduleSessionOrganization)
    expect(within(section).getAllByRole('checkbox')[0]).toBe(box(section, en.moduleEnabled))
    expect(box(section, en.sessionOrganizationAutomatic).checked).toBe(false)
    expect(box(section, en.sessionOrganizationAllowCreate).checked).toBe(false)
    expect(box(section, en.sessionOrganizationAutomatic).disabled).toBe(true)
    expect(select(section, en.organizationModelRoute).value).toBe('session')
    expect(select(section, en.organizationModelRoute).disabled).toBe(true)
    expect(within(section).queryByRole('button', { name: en.organizationModelChoice })).toBeNull()
    for (const [name, value] of [
      [en.organizationMaxInputBytes, '32768'],
      [en.organizationMaxOutputBytes, '8192'],
      [en.organizationMaxOutputTokens, '512'],
      [en.organizationTimeoutMs, '20000'],
      [en.organizationTitleMaxLength, '48'],
    ]) {
      expect(numberField(section, name!).value).toBe(value)
      expect(numberField(section, name!).disabled).toBe(true)
    }
    expect(f.form.mutate).not.toHaveBeenCalled()
  })

  it('disables automatic-only options when automatic mode is off but keeps common cold-batch policy editable', () => {
    const f = organizationFixture({
      sessionOrganizationAllowCreate: true,
      sessionOrganizationModel: { titleMaxLength: 64, maxOutputTokens: 256 },
    })
    render(<DevKitSettings form={f.form} t={t} />)
    const section = region(en.moduleSessionOrganization)
    expect(box(section, en.sessionOrganizationAutomatic).disabled).toBe(false)
    expect(box(section, en.sessionOrganizationAllowCreate).checked).toBe(true)
    expect(box(section, en.sessionOrganizationAllowCreate).disabled).toBe(true)
    expect(numberField(section, en.organizationTitleMaxLength).value).toBe('64')
    expect(numberField(section, en.organizationTitleMaxLength).disabled).toBe(true)
    expect(numberField(section, en.organizationMaxOutputTokens).value).toBe('256')
    expect(numberField(section, en.organizationMaxOutputTokens).disabled).toBe(false)
    fireEvent.click(box(section, en.sessionOrganizationAutomatic))
    expect(box(section, en.sessionOrganizationAllowCreate).disabled).toBe(false)
    expect(numberField(section, en.organizationTitleMaxLength).disabled).toBe(false)
    expect(within(section).getByText(en.sessionOrganizationAutomaticHelp)).not.toBeNull()
  })

  it('saves automatic and create as their own leaves without changing model routing or another module', async () => {
    const f = organizationFixture()
    render(<DevKitSettings form={f.form} t={t} />)
    const section = region(en.moduleSessionOrganization)
    fireEvent.click(box(section, en.sessionOrganizationAutomatic))
    fireEvent.click(box(section, en.sessionOrganizationAllowCreate))
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [
          { op: 'set', path: ['sessionOrganizationAutomatic'], value: true },
          { op: 'set', path: ['sessionOrganizationAllowCreate'], value: true },
        ],
        7,
      ),
    )
    expect(f.form.set).not.toHaveBeenCalled()
    expect(f.form.getSnapshot().value?.idleRestart.enabled).toBe(false)
  })

  it('names why the catalog is empty and offers the only way out of a failed load', () => {
    const f = organizationFixture({ sessionOrganizationModel: { route: 'explicit' } })
    const retry = vi.fn()
    const { rerender } = render(
      <DevKitSettings form={f.form} additionalModelChoices={[]} catalogStatus="loading" t={t} />,
    )
    const section = region(en.moduleSessionOrganization)
    expect(within(section).getByRole('status').textContent).toBe(en.organizationCatalogLoading)
    // Nothing to retry while the first request is still in flight.
    expect(within(section).queryByRole('button', { name: en.organizationCatalogRetry })).toBeNull()

    rerender(
      <DevKitSettings form={f.form} additionalModelChoices={[]} catalogStatus="failed" onRetryCatalog={retry} t={t} />,
    )
    expect(within(section).getByRole('status').textContent).toBe(en.organizationCatalogUnavailable)
    // An empty catalog never blames the reader for a pair they were never offered.
    expect(within(section).queryByText(en.invalidOrganizationModel)).toBeNull()
    fireEvent.click(within(section).getByRole('button', { name: en.organizationCatalogRetry }))
    expect(retry).toHaveBeenCalledOnce()
  })

  it('uses a finite route select and paired catalog menu, with no free provider or model input', async () => {
    const f = organizationFixture()
    render(<DevKitSettings form={f.form} additionalModelChoices={modelChoices} t={t} />)
    const section = region(en.moduleSessionOrganization)
    const route = select(section, en.organizationModelRoute)
    expect([...route.options].map((option) => option.value)).toEqual(['session', 'explicit'])
    fireEvent.change(route, { target: { value: 'explicit' } })
    expect(save().disabled).toBe(true)
    expect(modelButton(section).textContent).toBe(en.organizationChooseModel)
    expect(modelButton(section).getAttribute('aria-invalid')).toBe('true')
    expect(within(section).queryByRole('combobox', { name: en.organizationModelChoice })).toBeNull()
    expect(within(section).queryByRole('textbox', { name: en.organizationModelChoice })).toBeNull()
    const menu = openModelPicker(section)
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((row) => row.textContent),
    ).toEqual(modelChoices.map((choice) => `${choice.label}${choice.provider} / ${choice.model}`))
    expect(screen.getByRole('textbox', { name: en.organizationModelSearch })).toBeTruthy()
    expect(f.form.mutate).not.toHaveBeenCalled()
    fireEvent.click(within(menu).getByText('Other Small').closest('button[role="menuitem"]')!)
    expect(modelButton(section).textContent).toBe('Other Small')
    expect(modelButton(section).getAttribute('aria-invalid')).toBe('false')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(f.form.mutate).not.toHaveBeenCalled()
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [
          { op: 'set', path: ['sessionOrganizationModel', 'route'], value: 'explicit' },
          { op: 'set', path: ['sessionOrganizationModel', 'provider'], value: 'other/provider' },
          { op: 'set', path: ['sessionOrganizationModel', 'model'], value: 'small/2' },
        ],
        7,
      ),
    )
  })

  it.each([
    ['oThEr sMaLl', 'display name'],
    ['OTHER/PROVIDER', 'provider id'],
    ['SMALL/2', 'model id'],
  ])('searching by %s (%s) changes only a selected draft pair and never saves before confirmation', async (query) => {
    const savedPolicy = {
      route: 'explicit' as const,
      provider: '@official/scoped',
      model: 'fast.1',
      maxOutputTokens: 768,
    }
    const f = organizationFixture({ sessionOrganizationModel: savedPolicy })
    render(<DevKitSettings form={f.form} additionalModelChoices={modelChoices} t={t} />)
    const section = region(en.moduleSessionOrganization)
    const button = modelButton(section)
    expect(within(section).getByLabelText(en.organizationModelChoice)).toBe(button)
    expect(button.textContent).toBe('Official Fast')
    expect(save().disabled).toBe(true)
    const menu = openModelPicker(section)
    const search = screen.getByRole('textbox', { name: en.organizationModelSearch })
    fireEvent.change(search, { target: { value: 'no matching auxiliary route' } })
    expect(within(menu).getByRole('status').textContent).toBe(en.organizationModelNoMatch)
    expect(within(menu).queryByRole('menuitem')).toBeNull()
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(save().disabled).toBe(true)
    fireEvent.change(search, { target: { value: query } })
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(1)
    expect(within(menu).getByRole('menuitem').textContent).toBe('Other Smallother/provider / small/2')
    expect(button.textContent).toBe('Official Fast')
    expect(save().disabled).toBe(true)
    expect(f.form.mutate).not.toHaveBeenCalled()
    expect(f.form.set).not.toHaveBeenCalled()
    expect(f.form.unset).not.toHaveBeenCalled()
    expect(f.form.getSnapshot().value?.sessionOrganizationModel).toEqual(savedPolicy)
    // Search is not a Config edit: only the selection captures a revision fence.
    act(() => f.replace({ revision: 8 }))
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(modelButton(section).textContent).toBe('Other Small')
    expect(modelButton(section).getAttribute('aria-invalid')).toBe('false')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(save().disabled).toBe(false)
    expect(f.form.mutate).not.toHaveBeenCalled()
    expect(f.form.getSnapshot().value?.sessionOrganizationModel).toEqual(savedPolicy)
    expect(numberField(section, en.organizationMaxOutputTokens).value).toBe('768')
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [
          { op: 'set', path: ['sessionOrganizationModel', 'provider'], value: 'other/provider' },
          { op: 'set', path: ['sessionOrganizationModel', 'model'], value: 'small/2' },
        ],
        8,
      ),
    )
    expect(f.form.set).not.toHaveBeenCalled()
    expect(f.form.unset).not.toHaveBeenCalled()
  })

  it('preserves dormant saved explicit leaves when changing only the route back to session', async () => {
    const f = organizationFixture({
      sessionOrganizationModel: {
        route: 'explicit',
        provider: '@official/scoped',
        model: 'fast.1',
        maxOutputTokens: 768,
      },
    })
    render(<DevKitSettings form={f.form} additionalModelChoices={modelChoices} t={t} />)
    const section = region(en.moduleSessionOrganization)
    fireEvent.change(select(section, en.organizationModelRoute), { target: { value: 'session' } })
    expect(within(section).queryByRole('button', { name: en.organizationModelChoice })).toBeNull()
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [{ op: 'set', path: ['sessionOrganizationModel', 'route'], value: 'session' }],
        7,
      ),
    )
    expect(f.form.getSnapshot().value?.sessionOrganizationModel).toEqual({
      route: 'explicit',
      provider: '@official/scoped',
      model: 'fast.1',
      maxOutputTokens: 768,
    })
  })

  it('keeps an unknown saved pair visible and refuses an edited policy until a known pair or session route is chosen', () => {
    const f = organizationFixture({
      sessionOrganizationModel: { route: 'explicit', provider: 'gone', model: 'missing' },
    })
    render(<DevKitSettings form={f.form} additionalModelChoices={modelChoices} t={t} />)
    const section = region(en.moduleSessionOrganization)
    const model = modelButton(section)
    expect(model.textContent).toBe(en.organizationUnknownChoice.replace('{value}', JSON.stringify(['gone', 'missing'])))
    expect(model.getAttribute('aria-invalid')).toBe('true')
    expect(model.disabled).toBe(false)
    const menu = openModelPicker(section)
    expect(within(menu).queryByText(model.textContent!)).toBeNull()
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(modelChoices.length)
    fireEvent.keyDown(screen.getByRole('textbox', { name: en.organizationModelSearch }), { key: 'Escape' })
    expect(within(section).getByText(en.invalidOrganizationModel)).not.toBeNull()
    fireEvent.change(numberField(section, en.organizationMaxOutputTokens), { target: { value: '256' } })
    expect(save().disabled).toBe(true)
    fireEvent.click(save())
    expect(f.form.mutate).not.toHaveBeenCalled()
    fireEvent.change(select(section, en.organizationModelRoute), { target: { value: 'session' } })
    expect(save().disabled).toBe(false)
  })

  it('fails closed for a missing catalog and partial saved identity while allowing the module to be turned off', async () => {
    const f = organizationFixture({ sessionOrganizationModel: { route: 'explicit', provider: 'partial' } })
    render(<DevKitSettings form={f.form} t={t} />)
    const section = region(en.moduleSessionOrganization)
    expect(modelButton(section).disabled).toBe(true)
    expect(within(section).getByText(en.organizationCatalogUnavailable)).not.toBeNull()
    fireEvent.click(box(section, en.sessionOrganizationAutomatic))
    expect(save().disabled).toBe(true)
    fireEvent.click(box(section, en.moduleEnabled))
    expect(save().disabled).toBe(false)
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [
          { op: 'set', path: ['sessionOrganization'], value: false },
          { op: 'set', path: ['sessionOrganizationAutomatic'], value: true },
        ],
        7,
      ),
    )
  })

  it('submits just the edited bounded numeric leaf against the first edit revision', async () => {
    const f = organizationFixture({
      sessionOrganizationModel: { maxInputBytes: 65536, maxOutputTokens: 1024, timeoutMs: 30000 },
    })
    render(<DevKitSettings form={f.form} t={t} />)
    const section = region(en.moduleSessionOrganization)
    fireEvent.change(numberField(section, en.organizationMaxOutputBytes), { target: { value: '4096' } })
    act(() => f.replace({ revision: 8 }))
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [{ op: 'set', path: ['sessionOrganizationModel', 'maxOutputBytes'], value: 4096 }],
        7,
      ),
    )
    expect(f.form.getSnapshot().value?.sessionOrganizationModel).toEqual({
      maxInputBytes: 65536,
      maxOutputTokens: 1024,
      timeoutMs: 30000,
    })
  })

  it.each([
    [en.organizationMaxInputBytes, '4095'],
    [en.organizationMaxOutputBytes, '32769'],
    [en.organizationMaxOutputTokens, '63'],
    [en.organizationTimeoutMs, '120001'],
    [en.organizationTitleMaxLength, '129'],
  ])('rejects an out-of-range %s without writing', (name, invalid) => {
    const f = organizationFixture({ sessionOrganizationAutomatic: true })
    render(<DevKitSettings form={f.form} t={t} />)
    fireEvent.change(numberField(region(en.moduleSessionOrganization), name), { target: { value: invalid } })
    expect(save().disabled).toBe(true)
    fireEvent.click(save())
    expect(f.form.mutate).not.toHaveBeenCalled()
  })

  it('restores a numeric option through an independent unset while preserving unrelated fields', async () => {
    const f = organizationFixture({ sessionOrganizationModel: { maxOutputTokens: 768, timeoutMs: 40000 } })
    f.replace({
      user: { sessionOrganizationModel: { maxOutputTokens: 768 } },
      base: { sessionOrganizationModel: { maxOutputTokens: 512 } },
    })
    render(<DevKitSettings form={f.form} t={t} />)
    const section = region(en.moduleSessionOrganization)
    fireEvent.click(within(section).getByRole('button', { name: en.fieldReset }))
    expect(numberField(section, en.organizationMaxOutputTokens).value).toBe('512')
    fireEvent.click(box(region(en.moduleTaskDirectories), en.menuSession))
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [
          { op: 'set', path: ['menuInSessionMenu'], value: true },
          { op: 'unset', path: ['sessionOrganizationModel', 'maxOutputTokens'] },
        ],
        7,
      ),
    )
    expect(f.form.unset).not.toHaveBeenCalled()
    expect(f.form.getSnapshot().value?.sessionOrganizationModel?.timeoutMs).toBe(40000)
  })

  it('does not fabricate ConfigForm writes for absent and read-only wrappers', () => {
    const missing = render(<DevKitSettings t={t} />)
    expect(screen.getByText(en.settingsUnavailable)).not.toBeNull()
    expect(screen.queryByRole('combobox', { name: en.organizationModelRoute })).toBeNull()
    missing.unmount()
    const f = organizationFixture(
      {
        sessionOrganizationAutomatic: true,
        sessionOrganizationModel: { route: 'explicit', provider: '@official/scoped', model: 'fast.1' },
      },
      false,
    )
    render(<DevKitSettings form={f.form} additionalModelChoices={modelChoices} t={t} />)
    const section = region(en.moduleSessionOrganization)
    expect(select(section, en.organizationModelRoute).disabled).toBe(true)
    expect(modelButton(section).disabled).toBe(true)
    expect(numberField(section, en.organizationMaxOutputTokens).disabled).toBe(true)
    fireEvent.click(save())
    expect(f.form.mutate).not.toHaveBeenCalled()
  })

  it('resets a saved explicit route without unsetting its dormant pair or request budgets', async () => {
    const f = organizationFixture({
      sessionOrganizationModel: { route: 'explicit', provider: 'gone', model: 'missing', maxOutputTokens: 768 },
    })
    f.replace({ user: { sessionOrganizationModel: { route: 'explicit' } } })
    render(<DevKitSettings form={f.form} t={t} />)
    const section = region(en.moduleSessionOrganization)
    fireEvent.click(within(section).getByRole('button', { name: en.fieldReset }))
    expect(select(section, en.organizationModelRoute).value).toBe('session')
    expect(within(section).queryByRole('button', { name: en.organizationModelChoice })).toBeNull()
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [{ op: 'unset', path: ['sessionOrganizationModel', 'route'] }],
        7,
      ),
    )
  })

  it('resets an explicit catalog pair atomically to its inherited pair, not the entire policy', async () => {
    const f = organizationFixture({
      sessionOrganizationModel: {
        route: 'explicit',
        provider: 'other/provider',
        model: 'small/2',
        maxOutputTokens: 768,
      },
    })
    f.replace({
      user: { sessionOrganizationModel: { provider: 'other/provider', model: 'small/2' } },
      base: { sessionOrganizationModel: { route: 'explicit', provider: '@official/scoped', model: 'fast.1' } },
    })
    render(<DevKitSettings form={f.form} additionalModelChoices={modelChoices} t={t} />)
    const section = region(en.moduleSessionOrganization)
    fireEvent.click(within(section).getByRole('button', { name: en.fieldReset }))
    expect(modelButton(section).textContent).toBe('Official Fast')
    expect(modelButton(section).getAttribute('aria-invalid')).toBe('false')
    expect(numberField(section, en.organizationMaxOutputTokens).value).toBe('768')
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [
          { op: 'unset', path: ['sessionOrganizationModel', 'provider'] },
          { op: 'unset', path: ['sessionOrganizationModel', 'model'] },
        ],
        7,
      ),
    )
  })

  it('retains an unknown route instead of silently selecting the session default', () => {
    const f = organizationFixture({ sessionOrganizationModel: { route: 'global' as 'session' } })
    render(<DevKitSettings form={f.form} t={t} />)
    const section = region(en.moduleSessionOrganization)
    const route = select(section, en.organizationModelRoute)
    expect(route.value).toBe('global')
    expect(route.selectedOptions[0]!.disabled).toBe(true)
    fireEvent.change(numberField(section, en.organizationMaxOutputTokens), { target: { value: '256' } })
    expect(within(section).getByText(en.invalidOrganizationRoute)).not.toBeNull()
    expect(save().disabled).toBe(true)
    fireEvent.change(route, { target: { value: 'session' } })
    expect(save().disabled).toBe(false)
  })

  it('accepts read-only catalog updates and rejects a draft pair after its advertised choice disappears', () => {
    const f = organizationFixture({ sessionOrganizationModel: { route: 'explicit' } })
    const view = render(<DevKitSettings form={f.form} additionalModelChoices={modelChoices} t={t} />)
    const section = region(en.moduleSessionOrganization)
    chooseModel(section, 'Official Fast')
    expect(save().disabled).toBe(false)
    view.rerender(<DevKitSettings form={f.form} additionalModelChoices={[]} t={t} />)
    expect(save().disabled).toBe(true)
    const retained = modelButton(region(en.moduleSessionOrganization))
    expect(retained.textContent).toBe(
      en.organizationUnknownChoice.replace('{value}', JSON.stringify(['@official/scoped', 'fast.1'])),
    )
    expect(retained.disabled).toBe(true)
    expect(retained.getAttribute('aria-invalid')).toBe('true')
    fireEvent.click(retained)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(f.form.mutate).not.toHaveBeenCalled()
  })

  it('does not read inherited or saved explicit identities while the current route is session', () => {
    const poison = vi.fn(() => {
      throw new Error('dormant inherited identity accessed')
    })
    const f = organizationFixture({
      sessionOrganizationModel: {
        route: 'session',
        get provider() {
          return poison()
        },
        get model() {
          return poison()
        },
      },
    })
    f.replace({
      base: {
        sessionOrganizationModel: {
          route: 'explicit',
          get provider() {
            return poison()
          },
          get model() {
            return poison()
          },
        },
      },
    })
    render(<DevKitSettings form={f.form} t={t} />)
    expect(
      within(region(en.moduleSessionOrganization)).queryByRole('button', { name: en.organizationModelChoice }),
    ).toBeNull()
    expect(poison).not.toHaveBeenCalled()
  })

  it('does not read or validate explicit fields in session mode, and locales stay synchronized', () => {
    const poison = vi.fn(() => {
      throw new Error('explicit identity accessed')
    })
    const values = settingsValues(
      {
        sessionOrganization: true,
        sessionOrganizationModel: {
          route: 'session',
          get provider() {
            return poison()
          },
          get model() {
            return poison()
          },
        },
      },
      undefined,
    )
    expect(values.sessionOrganizationProvider).toBe('')
    expect(values.sessionOrganizationModel).toBe('')
    expect(settingsErrors(values, new Set(['sessionOrganizationMaxOutputTokens']))).toEqual({})
    expect(poison).not.toHaveBeenCalled()
    expect(Object.keys(text.en).sort()).toEqual(Object.keys(text.zh).sort())
    expect(settingsOperations({ sessionOrganizationRoute: 'session' })).toEqual([
      { op: 'set', path: ['sessionOrganizationModel', 'route'], value: 'session' },
    ])
  })
})

describe('node network settings', () => {
  const NETWORK_ID = 'a'.repeat(32)
  const JOIN_KEY = 'A'.repeat(43)
  it('maps defaults and fields from the Host config', () => {
    expect(settingsValues(undefined, undefined)).toMatchObject({
      networkEnabled: false,
      networkDisplayName: '',
      networkDescription: '',
      networkRole: 'member',
      networkGatewayUrl: '',
      networkNetworkId: '',
      networkJoinKey: '',
      networkGatewayBindHost: '0.0.0.0',
      networkGatewayPort: '39871',
      networkPendingApproval: false,
    })
    expect(
      settingsValues(
        {
          network: {
            enabled: true,
            displayName: 'Workstation Gateway',
            description: 'macOS laptop with Xcode',
            role: 'gateway',
            gatewayUrl: 'http://gateway.example:39871',
            networkId: NETWORK_ID,
            joinKey: JOIN_KEY,
            gatewayBindHost: '127.0.0.1',
            gatewayPort: 39872,
            pendingApproval: true,
          },
        },
        undefined,
      ),
    ).toMatchObject({
      networkEnabled: true,
      networkDisplayName: 'Workstation Gateway',
      networkDescription: 'macOS laptop with Xcode',
      networkRole: 'gateway',
      networkGatewayUrl: 'http://gateway.example:39871',
      networkNetworkId: NETWORK_ID,
      networkJoinKey: JOIN_KEY,
      networkGatewayBindHost: '127.0.0.1',
      networkGatewayPort: '39872',
      networkPendingApproval: true,
    })
  })
  it('serializes trimmed network scalars and canonical gateway URLs', () => {
    expect(
      settingsOperations({
        networkEnabled: true,
        networkDisplayName: ' Workstation ',
        networkDescription: ' macOS laptop ',
        networkRole: 'gateway',
        networkGatewayUrl: ' http://gateway.example:39871/ ',
        networkNetworkId: ` ${NETWORK_ID} `,
        networkJoinKey: ` ${JOIN_KEY} `,
        networkGatewayBindHost: ' 127.0.0.1 ',
        networkGatewayPort: '39872',
        networkPendingApproval: true,
      }),
    ).toEqual([
      { op: 'set', path: ['network', 'enabled'], value: true },
      { op: 'set', path: ['network', 'displayName'], value: 'Workstation' },
      { op: 'set', path: ['network', 'description'], value: 'macOS laptop' },
      { op: 'set', path: ['network', 'role'], value: 'gateway' },
      { op: 'set', path: ['network', 'gatewayUrl'], value: 'http://gateway.example:39871' },
      { op: 'set', path: ['network', 'networkId'], value: NETWORK_ID },
      { op: 'set', path: ['network', 'joinKey'], value: JOIN_KEY },
      { op: 'set', path: ['network', 'gatewayBindHost'], value: '127.0.0.1' },
      { op: 'set', path: ['network', 'gatewayPort'], value: 39872 },
      { op: 'set', path: ['network', 'pendingApproval'], value: true },
    ])
  })
  it('validates only edited network leaves and rejects invalid values', () => {
    const values = settingsValues(undefined, undefined)
    // An enabled but empty network is the unconfigured guide state, not an error.
    expect(settingsErrors({ ...values, networkEnabled: true }, new Set(['networkEnabled']))).toEqual({})
    // A member (and any enabled network) needs a gateway URL, network id and join key.
    expect(
      settingsErrors(
        { ...values, networkEnabled: true, networkRole: 'member' },
        new Set(['networkGatewayUrl', 'networkNetworkId', 'networkJoinKey', 'networkEnabled']),
      ),
    ).toEqual({
      networkGatewayUrl: 'invalidNetworkGatewayUrlMissing',
      networkNetworkId: 'invalidNetworkIdMissing',
      networkJoinKey: 'invalidJoinKeyMissing',
    })
    expect(settingsErrors({ ...values, networkRole: 'gateway' }, new Set(['networkGatewayUrl']))).toEqual({})

    const invalid = {
      ...values,
      networkEnabled: true,
      networkDisplayName: 'x'.repeat(129),
      networkGatewayUrl: 'http://gateway.example:39871/path',
      networkNetworkId: 'bad id',
      networkJoinKey: 'short',
      networkGatewayBindHost: 'localhost',
      networkGatewayPort: '70000',
    }
    const edited = new Set([
      'networkDisplayName',
      'networkGatewayUrl',
      'networkNetworkId',
      'networkJoinKey',
      'networkGatewayBindHost',
      'networkGatewayPort',
    ])
    expect(settingsErrors(invalid, edited)).toEqual({
      networkDisplayName: 'invalidNetworkDisplayName',
      networkGatewayUrl: 'invalidNetworkGatewayUrl',
      networkNetworkId: 'invalidNetworkIdFormat',
      networkJoinKey: 'invalidJoinKeyFormat',
      networkGatewayBindHost: 'invalidNetworkBindHost',
      networkGatewayPort: 'invalidNetworkPort',
    })
    // Touching another module must not reject pre-existing invalid values.
    expect(settingsErrors(invalid, new Set(['outline']))).toEqual({})
    // A complete enabled configuration passes validation.
    expect(
      settingsErrors(
        {
          ...invalid,
          networkDisplayName: 'Workstation Gateway',
          networkGatewayUrl: 'http://gateway.example:39871',
          networkNetworkId: NETWORK_ID,
          networkJoinKey: JOIN_KEY,
          networkGatewayBindHost: '0.0.0.0',
          networkGatewayPort: '39871',
        },
        edited,
      ),
    ).toEqual({})
  })
})

describe('typed DevKit unified settings source DOM', () => {
  it('gives every feature module one group with its own enable switch', () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    expect(screen.getByRole('heading', { name: en.settingsTitle })).not.toBeNull()
    expect(screen.getAllByRole('region').map((section) => section.getAttribute('data-dev-kit-settings-group'))).toEqual(
      [
        'directory-menu',
        'network',
        'session-organization',
        'quick-commands',
        'session-docs',
        'outline',
        'repositories',
        'handoff',
        'sidebar-default',
        'sidebar-width',
        'model-favorites',
        'mobile-nav',
        'question-jump',
        'gwm',
        'rpx',
        'idle-restart',
        'code-server',
      ],
    )
    for (const [group, title] of MODULES) {
      const section = region(group)
      expect(section.getAttribute('data-dev-kit-settings-group')).toBeTruthy()
      expect(within(section).getByRole('heading', { name: title })).not.toBeNull()
      // Idle restart is off by default because acting ends a live Host process;
      // the default sidebar is off because expanding it narrows the conversation;
      // the session-organization prototype is opt-in and starts no work; the
      // width memory is off because it overrides a shell layout value.
      expect(box(section, en.moduleEnabled).checked).toBe(
        group !== en.idleSettings &&
          group !== en.moduleNetwork &&
          group !== en.sidebarDefaultSettings &&
          group !== en.moduleSessionOrganization &&
          group !== en.sidebarWidthSettings,
      )
    }
    expect(save().disabled).toBe(true)
  })
  it('keeps the one save control in the page header, not in a docked footer', () => {
    const f = fixture()
    const { container } = render(<DevKitSettings form={f.form} t={t} />)
    const page = container.firstElementChild as HTMLElement
    expect(page.tagName).toBe('SECTION')
    expect(page.getAttribute('data-dev-kit')).toBe('settings-page')
    // The sticky frame is the page's first child, so the surface header cannot hide it.
    const frame = page.firstElementChild as HTMLElement
    expect(frame.getAttribute('data-dev-kit')).toBe('settings-header')
    const saveButton = save()
    expect(frame.contains(saveButton)).toBe(true)
    // Replacing the official footer still leaves exactly one save control.
    expect(screen.getAllByRole('button', { name: en.save })).toHaveLength(1)
    // Nothing staged: no pending marker, and the save is off.
    expect(screen.queryByText(en.settingsUnsaved)).toBeNull()
    expect(saveButton.disabled).toBe(true)
  })
  it('marks the header save as unsaved from the first staged edit and clears it after saving', async () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    expect(screen.queryByText(en.settingsUnsaved)).toBeNull()
    fireEvent.click(within(region(en.moduleOutline)).getByRole('checkbox', { name: en.moduleEnabled }))
    await screen.findByText(en.settingsUnsaved)
    expect(save().disabled).toBe(false)
    fireEvent.click(save())
    await screen.findByText(en.saved)
    expect(screen.queryByText(en.settingsUnsaved)).toBeNull()
    expect(save().disabled).toBe(true)
  })
  it('indexes every group in page order and opens the group it jumps to', () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    const index = screen.getByRole('navigation', { name: en.settingsIndexLabel })
    const chips = within(index).getAllByRole('button')
    expect(chips).toHaveLength(screen.getAllByRole('region').length)
    // Code-server now closes the page, so its chip closes the index.
    expect(chips.at(-1)?.textContent).toBe(en.moduleCodeServer)
    const target = within(index).getByRole('button', { name: en.moduleCodeServer })
    fireEvent.click(target)
    expect(target.getAttribute('aria-current')).toBe('true')
    // It is a table of contents, not a filter: the group opens in place.
    const section = screen.getByRole('region', { name: en.moduleCodeServer })
    expect(within(section).getByRole('button', { name: en.moduleCodeServer }).getAttribute('aria-expanded')).toBe(
      'true',
    )
  })
  it('scrolls the index so the current chip stays inside the strip', () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    const index = screen.getByRole('navigation', { name: en.settingsIndexLabel }) as HTMLElement
    const chip = within(index).getByRole('button', { name: en.moduleCodeServer }) as HTMLElement
    // jsdom has no layout: give the strip a viewport and put the chip past its right edge.
    const box = (left: number, right: number): DOMRect =>
      ({
        left,
        right,
        top: 0,
        bottom: 24,
        width: right - left,
        height: 24,
        x: left,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect
    index.getBoundingClientRect = () => box(0, 200)
    chip.getBoundingClientRect = () => box(300, 340)
    const scrollTo = vi.fn()
    index.scrollTo = scrollTo as unknown as typeof index.scrollTo
    fireEvent.click(chip)
    // The chip clears the right edge by the 8px breathing room, and the page never moves.
    expect(scrollTo).toHaveBeenCalledWith({ left: 148, behavior: 'smooth' })
  })
  it('greys the phone options out with the module and saves them on their own', async () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    const group = region(en.moduleMobileNav)
    // The module switch comes first; its two options follow it.
    const boxes = within(group).getAllByRole('checkbox') as HTMLInputElement[]
    expect(boxes).toHaveLength(3)
    for (const box of boxes) expect(box.checked).toBe(true)
    // Turning the module off greys its options out instead of dropping them.
    fireEvent.click(boxes[0]!)
    await vi.waitFor(() => {
      const after = within(region(en.moduleMobileNav)).getAllByRole('checkbox') as HTMLInputElement[]
      expect(after[1]!.disabled).toBe(true)
      expect(after[2]!.disabled).toBe(true)
    })
    fireEvent.click(boxes[0]!)
    await vi.waitFor(() => {
      const after = within(region(en.moduleMobileNav)).getAllByRole('checkbox') as HTMLInputElement[]
      expect(after[1]!.disabled).toBe(false)
    })
    // Each option saves its own leaf, and only that one.
    fireEvent.click(within(region(en.moduleMobileNav)).getAllByRole('checkbox')[1]!)
    fireEvent.click(save())
    await screen.findByText(en.saved)
    expect(f.form.mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['mobileDrawerWidth'], value: false }], 7)
  })
  it('hides the Sessions tab from the shell group and greys it out under the minimal shell', async () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    const shellBoxes = () => within(region(en.sidebarWidthSettings)).getAllByRole('checkbox') as HTMLInputElement[]
    // The width memory owns the group and starts off; both shell switches follow it.
    expect(shellBoxes()).toHaveLength(3)
    expect(shellBoxes().map((box) => box.checked)).toEqual([false, false, false])
    expect(shellBoxes()[2]!.disabled).toBe(false)
    // The minimal shell draws no strip, so there is no tab to hide there.
    fireEvent.click(shellBoxes()[1]!)
    await vi.waitFor(() => {
      expect(shellBoxes()[2]!.disabled).toBe(true)
    })
    fireEvent.click(shellBoxes()[1]!)
    await vi.waitFor(() => {
      expect(shellBoxes()[2]!.disabled).toBe(false)
    })
    // The switch saves its own leaf, and only that one.
    fireEvent.click(shellBoxes()[2]!)
    fireEvent.click(save())
    await screen.findByText(en.saved)
    expect(f.form.mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['hideSessionTab'], value: true }], 7)
  })
  it('greys the default-sidebar options out with the module and lists the registered pages', async () => {
    const f = fixture()
    const pages = [
      { kind: 'dev-kit-outline', title: 'Outline' },
      { kind: 'files', title: 'Files' },
    ]
    render(<DevKitSettings form={f.form} t={t} sidebarPages={pages} />)
    const group = region(en.sidebarDefaultSettings)
    // The switch comes first, its own option and the page picker follow.
    const boxes = within(group).getAllByRole('checkbox') as HTMLInputElement[]
    expect(boxes).toHaveLength(2)
    expect(boxes[0]!.checked).toBe(false)
    expect(boxes[1]!.checked).toBe(true)
    expect(boxes[1]!.disabled).toBe(true)
    const picker = choice(group, en.sidebarDefaultTab)
    expect(picker.disabled).toBe(true)
    expect([...picker.options].map((option) => option.value)).toEqual(['', 'dev-kit-outline', 'files'])
    expect([...picker.options].map((option) => option.textContent)).toEqual([
      en.sidebarDefaultTabGuide,
      'Outline',
      'Files',
    ])
    // Turning the module on makes both options editable.
    fireEvent.click(boxes[0]!)
    await vi.waitFor(() => {
      expect(
        (within(region(en.sidebarDefaultSettings)).getAllByRole('checkbox') as HTMLInputElement[])[1]!.disabled,
      ).toBe(false)
      expect(choice(region(en.sidebarDefaultSettings), en.sidebarDefaultTab).disabled).toBe(false)
    })
  })
  it('keeps a saved page the runtime no longer registers selectable', () => {
    const f = fixture()
    f.replace({
      value: { ...f.form.getSnapshot().value!, sidebarDefault: { enabled: true, tab: 'uninstalled' } },
    })
    render(<DevKitSettings form={f.form} t={t} sidebarPages={[{ kind: 'files', title: 'Files' }]} />)
    const picker = choice(region(en.sidebarDefaultSettings), en.sidebarDefaultTab)
    expect([...picker.options].map((option) => option.value)).toEqual(['', 'files', 'uninstalled'])
    expect(picker.options[2]!.textContent).toBe(`uninstalled${en.sidebarDefaultTabMissing}`)
    expect(picker.value).toBe('uninstalled')
  })
  it('saves each edited default-sidebar leaf on its own nested path', async () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} sidebarPages={[{ kind: 'dev-kit-outline', title: 'Outline' }]} />)
    fireEvent.click(box(region(en.sidebarDefaultSettings), en.moduleEnabled))
    fireEvent.click(save())
    await screen.findByText(en.saved)
    expect(f.form.mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['sidebarDefault', 'enabled'], value: true }], 7)
    fireEvent.change(choice(region(en.sidebarDefaultSettings), en.sidebarDefaultTab), {
      target: { value: 'dev-kit-outline' },
    })
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenLastCalledWith(
        [{ op: 'set', path: ['sidebarDefault', 'tab'], value: 'dev-kit-outline' }],
        7,
      ),
    )
  })
  it('places the RPX switch first and saves only the edited state-directory leaf', async () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    const rpx = region(en.moduleRpx)
    expect(within(rpx).getAllByRole('checkbox')).toHaveLength(1)
    expect(
      box(rpx, en.moduleEnabled).compareDocumentPosition(field(rpx, en.rpxStateDirectory)) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(field(rpx, en.rpxStateDirectory).value).toBe('')
    expect(field(rpx, en.rpxStateDirectory).placeholder).toBe('~/.stacks/rpx')
    fireEvent.change(field(rpx, en.rpxStateDirectory), { target: { value: '/profiles/isolated/rpx' } })
    act(() => f.replace({ revision: 8 }))
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [{ op: 'set', path: ['rpx', 'stateDirectory'], value: '/profiles/isolated/rpx' }],
        7,
      ),
    )
    expect(f.form.set).not.toHaveBeenCalled()
    expect(f.form.unset).not.toHaveBeenCalled()
  })
  it('disables RPX through its nested switch without rewriting the saved state directory', async () => {
    const f = fixture()
    f.replace({ value: { ...f.form.getSnapshot().value!, rpx: { stateDirectory: '/profiles/isolated/rpx' } } })
    render(<DevKitSettings form={f.form} t={t} />)
    fireEvent.click(box(region(en.moduleRpx), en.moduleEnabled))
    expect(field(region(en.moduleRpx), en.rpxStateDirectory).disabled).toBe(true)
    expect(field(region(en.moduleRpx), en.rpxStateDirectory).value).toBe('/profiles/isolated/rpx')
    expect(box(region(en.moduleRpx), en.moduleEnabled).disabled).toBe(false)
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith([{ op: 'set', path: ['rpx', 'enabled'], value: false }], 7),
    )
  })
  it('allows turning off pre-existing invalid RPX config without silently rewriting it', async () => {
    const f = fixture()
    f.replace({ value: { ...f.form.getSnapshot().value!, rpx: { stateDirectory: 'invalid-old' } } })
    render(<DevKitSettings form={f.form} t={t} />)
    fireEvent.click(box(region(en.moduleRpx), en.moduleEnabled))
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith([{ op: 'set', path: ['rpx', 'enabled'], value: false }], 7),
    )
    expect(f.form.getSnapshot().value?.rpx?.stateDirectory).toBe('invalid-old')
  })
  it('resets only the overridden RPX leaf with unset, and discard cancels it locally', async () => {
    const f = fixture()
    f.replace({
      user: { rpx: { stateDirectory: '/user/rpx' } },
      base: { rpx: { stateDirectory: '/base/rpx' } },
      value: { ...f.form.getSnapshot().value!, rpx: { stateDirectory: '/user/rpx' } },
    })
    render(<DevKitSettings form={f.form} t={t} />)
    fireEvent.click(within(region(en.moduleRpx)).getByRole('button', { name: en.fieldReset }))
    fireEvent.click(screen.getByRole('button', { name: en.cancelSettings }))
    expect(save().disabled).toBe(true)
    expect(f.form.mutate).not.toHaveBeenCalled()
    fireEvent.click(within(region(en.moduleRpx)).getByRole('button', { name: en.fieldReset }))
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith([{ op: 'unset', path: ['rpx', 'stateDirectory'] }], 7),
    )
  })
  it('treats an empty RPX text edit as a real empty leaf rather than reset-to-inherited', async () => {
    const f = fixture()
    f.replace({ value: { ...f.form.getSnapshot().value!, rpx: { stateDirectory: '/user/rpx' } } })
    render(<DevKitSettings form={f.form} t={t} />)
    fireEvent.change(field(region(en.moduleRpx), en.rpxStateDirectory), { target: { value: '' } })
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [{ op: 'set', path: ['rpx', 'stateDirectory'], value: '' }],
        7,
      ),
    )
  })
  it('drops RPX leaves returned to their accepted values instead of saving input events', async () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    fireEvent.change(field(region(en.moduleRpx), en.rpxStateDirectory), { target: { value: '/draft/rpx' } })
    fireEvent.change(field(region(en.moduleRpx), en.rpxStateDirectory), { target: { value: '' } })
    fireEvent.click(box(region(en.moduleRpx), en.moduleEnabled))
    fireEvent.click(box(region(en.moduleRpx), en.moduleEnabled))
    expect(save().disabled).toBe(true)
    fireEvent.click(save())
    expect(f.form.mutate).not.toHaveBeenCalled()
    fireEvent.change(field(region(en.moduleRpx), en.rpxStateDirectory), { target: { value: '/draft/rpx' } })
    fireEvent.click(box(region(en.moduleOutline), en.moduleEnabled))
    fireEvent.change(field(region(en.moduleRpx), en.rpxStateDirectory), { target: { value: '' } })
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith([{ op: 'set', path: ['outline'], value: false }], 7),
    )
  })
  it('shows an invalid RPX draft before save and keeps it through discard only until cancelled', () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    fireEvent.change(field(region(en.moduleRpx), en.rpxStateDirectory), { target: { value: 'relative/rpx' } })
    expect(screen.getByText(en.invalidRpxStateDirectory)).not.toBeNull()
    expect(field(region(en.moduleRpx), en.rpxStateDirectory).getAttribute('aria-invalid')).toBe('true')
    expect(save().disabled).toBe(true)
    fireEvent.click(save())
    expect(f.form.mutate).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: en.cancelSettings }))
    expect(field(region(en.moduleRpx), en.rpxStateDirectory).value).toBe('')
    expect(screen.queryByText(en.invalidRpxStateDirectory)).toBeNull()
    expect(save().disabled).toBe(true)
  })
  it.each(['refused', 'transport'] as const)('retains the RPX draft on %s save failure for retry', async (failure) => {
    const f = fixture()
    if (failure === 'refused') vi.mocked(f.form.mutate).mockResolvedValueOnce(false)
    else vi.mocked(f.form.mutate).mockRejectedValueOnce(new Error('denied'))
    render(<DevKitSettings form={f.form} t={t} />)
    fireEvent.change(field(region(en.moduleRpx), en.rpxStateDirectory), { target: { value: '/profile/rpx' } })
    fireEvent.click(save())
    await screen.findByText(en.saveFailed)
    expect(field(region(en.moduleRpx), en.rpxStateDirectory).value).toBe('/profile/rpx')
    expect(save().disabled).toBe(false)
    fireEvent.click(save())
    await screen.findByText(en.saved)
    expect(f.form.mutate).toHaveBeenNthCalledWith(
      2,
      [{ op: 'set', path: ['rpx', 'stateDirectory'], value: '/profile/rpx' }],
      7,
    )
  })
  it('does not grant RPX writes from a readonly form', () => {
    const f = fixture(false)
    f.replace({
      user: { rpx: { stateDirectory: '/user/rpx' } },
      value: { ...f.form.getSnapshot().value!, rpx: { stateDirectory: '/user/rpx' } },
    })
    render(<DevKitSettings form={f.form} t={t} />)
    expect(screen.getByText(en.settingsReadOnly)).not.toBeNull()
    expect(box(region(en.moduleRpx), en.moduleEnabled).disabled).toBe(true)
    expect(field(region(en.moduleRpx), en.rpxStateDirectory).disabled).toBe(true)
    expect(
      (within(region(en.moduleRpx)).getByRole('button', { name: en.fieldReset }) as HTMLButtonElement).disabled,
    ).toBe(true)
    fireEvent.click(save())
    expect(f.form.mutate).not.toHaveBeenCalled()
  })
  it('shows unavailable rather than fabricated RPX controls for an unreadable form', () => {
    const f = fixture()
    f.replace({ status: 'unavailable', writable: false, value: undefined })
    render(<DevKitSettings form={f.form} t={t} />)
    expect(screen.getByText(en.settingsUnavailable)).not.toBeNull()
    expect(screen.queryByRole('region', { name: en.moduleRpx })).toBeNull()
    expect(screen.queryByRole('button', { name: en.save })).toBeNull()
    expect(f.form.mutate).not.toHaveBeenCalled()
  })
  it('saves only edited leaves against the first edit revision, preserving unrelated lifecycle settings', async () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    fireEvent.click(box(region(en.moduleTaskDirectories), en.menuSession))
    act(() => f.replace({ revision: 8 }))
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [{ op: 'set', path: ['menuInSessionMenu'], value: true }],
        7,
      ),
    )
    expect(f.form.getSnapshot().value?.idleRestart.enabled).toBe(false)
    expect(f.form.set).not.toHaveBeenCalled()
    expect(f.form.unset).not.toHaveBeenCalled()
  })
  it('opts into the classification prototype through only its own saved leaf', async () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    const section = region(en.moduleSessionOrganization)
    expect(box(section, en.moduleEnabled).checked).toBe(false)
    fireEvent.click(box(section, en.moduleEnabled))
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [{ op: 'set', path: ['sessionOrganization'], value: true }],
        7,
      ),
    )
    expect(f.form.getSnapshot().value?.idleRestart.enabled).toBe(false)
    expect(f.form.set).not.toHaveBeenCalled()
    expect(f.form.unset).not.toHaveBeenCalled()
  })
  it('retains the optional second-line value while the organization module is off', () => {
    const f = fixture()
    f.replace({
      value: { ...f.form.getSnapshot().value!, sessionOrganization: false, sessionOrganizationDetails: true },
    })
    render(<DevKitSettings form={f.form} t={t} />)
    const details = box(region(en.moduleSessionOrganization), en.sessionOrganizationDetails)
    expect(details.checked).toBe(true)
    expect(details.disabled).toBe(true)
    expect(box(region(en.moduleSessionOrganization), en.moduleEnabled).disabled).toBe(false)
  })
  it('saves the second-line preference as one independent leaf', async () => {
    const f = fixture()
    f.replace({ value: { ...f.form.getSnapshot().value!, sessionOrganization: true } })
    render(<DevKitSettings form={f.form} t={t} />)
    const details = box(region(en.moduleSessionOrganization), en.sessionOrganizationDetails)
    expect(details.checked).toBe(false)
    expect(details.disabled).toBe(false)
    fireEvent.click(details)
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [{ op: 'set', path: ['sessionOrganizationDetails'], value: true }],
        7,
      ),
    )
    expect(f.form.getSnapshot().value?.idleRestart.enabled).toBe(false)
  })
  it('turns each module off through its own leaf, including the outline tab', async () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    const switches: Array<[string, string[]]> = [
      [en.moduleOutline, ['outline']],
      [en.moduleQuickCommands, ['quickCommands']],
      [en.moduleSessionDocs, ['sessionDocs']],
    ]
    for (const [group, path] of switches) {
      const revision = f.form.getSnapshot().revision
      fireEvent.click(box(region(group), en.moduleEnabled))
      fireEvent.click(save())
      await waitFor(() => expect(f.form.mutate).toHaveBeenLastCalledWith([{ op: 'set', path, value: false }], revision))
      act(() => f.replace({ revision: f.form.getSnapshot().revision! + 1 }))
    }
  })
  it('greys out a module’s own options while its switch is off and keeps their saved values', () => {
    const f = fixture()
    f.replace({
      value: {
        ...f.form.getSnapshot().value!,
        directoryMenu: false,
        showCodeServerAction: false,
        idleRestart: { enabled: false },
      },
    })
    render(<DevKitSettings form={f.form} t={t} />)
    const directories = region(en.moduleTaskDirectories)
    for (const name of [en.menuHeader, en.menuSession, en.gitStatusLabel, en.agentMarkersLabel])
      expect(box(directories, name).disabled).toBe(true)
    expect(box(directories, en.moduleEnabled).disabled).toBe(false)
    expect(field(region(en.moduleCodeServer), en.codeOrigin).disabled).toBe(true)
    const idle = region(en.idleSettings)
    for (const name of [en.idleMethod, en.idleKind])
      expect((within(idle).getByRole('combobox', { name }) as HTMLSelectElement).disabled).toBe(true)
    expect(box(idle, en.idleDryRun).disabled).toBe(true)
  })
  it('offers the favorite count as a dropdown that greys out with its switch', () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    const favorites = region(en.moduleModelFavorites)
    // A finite vocabulary is a dropdown, never free text.
    const count = within(favorites).getByRole('combobox', { name: en.modelFavoritesCount }) as HTMLSelectElement
    // The form default is the same 8 the Host schema falls back to, not the old 5.
    expect(count.value).toBe(DEFAULT_FAVORITE_COUNT)
    expect(DEFAULT_FAVORITE_COUNT).toBe('8')
    expect(count.disabled).toBe(false)
    fireEvent.click(box(favorites, en.moduleEnabled))
    expect(box(region(en.moduleModelFavorites), en.moduleEnabled).checked).toBe(false)
    // Off greys the option out but keeps the saved value.
    expect(
      (
        within(region(en.moduleModelFavorites)).getByRole('combobox', {
          name: en.modelFavoritesCount,
        }) as HTMLSelectElement
      ).disabled,
    ).toBe(true)
  })
  it('offers the finite vocabularies as dropdowns and shows only the fields the chosen kind reads', () => {
    const f = fixture()
    f.replace({
      value: {
        ...f.form.getSnapshot().value!,
        idleRestart: { enabled: true, timing: { kind: 'weekly', time: '01:30', weekdays: [1, 3] } },
      },
    })
    render(<DevKitSettings form={f.form} t={t} />)
    const idle = region(en.idleSettings)
    // A finite vocabulary is a dropdown, never free text.
    expect(within(idle).getByRole('combobox', { name: en.idleMethod })).not.toBeNull()
    expect(within(idle).getByRole('combobox', { name: en.idleKind })).not.toBeNull()
    expect((within(idle).getByRole('combobox', { name: en.idleKind }) as HTMLSelectElement).value).toBe('weekly')
    // Only the fields the chosen kind reads are rendered.
    expect(within(idle).queryByRole('textbox', { name: en.idleExpression })).toBeNull()
    expect(within(idle).getByRole('group', { name: en.idleWeekdays })).not.toBeNull()
    fireEvent.change(within(idle).getByRole('combobox', { name: en.idleKind }), { target: { value: 'cron' } })
    expect(within(region(en.idleSettings)).getByRole('textbox', { name: en.idleExpression })).not.toBeNull()
    expect(within(region(en.idleSettings)).queryByRole('group', { name: en.idleWeekdays })).toBeNull()
  })
  it('serializes the weekday toggles as the Host array and refuses an empty selection', async () => {
    const f = fixture()
    f.replace({
      value: {
        ...f.form.getSnapshot().value!,
        idleRestart: { enabled: true, timing: { kind: 'weekly', weekdays: [1, 3] } },
      },
    })
    render(<DevKitSettings form={f.form} t={t} />)
    const days = region(en.idleSettings)
    fireEvent.click(box(days, en.weekday2))
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [{ op: 'set', path: ['idleRestart', 'timing', 'weekdays'], value: [1, 2, 3] }],
        7,
      ),
    )
  })
  it('blocks an invalid free-text draft instead of writing it', () => {
    const f = fixture()
    f.replace({ value: { ...f.form.getSnapshot().value!, idleRestart: { enabled: true, timing: { kind: 'daily' } } } })
    render(<DevKitSettings form={f.form} t={t} />)
    fireEvent.change(field(region(en.idleSettings), en.idleTime), { target: { value: '2:00' } })
    expect(screen.getByText(en.invalidTime)).not.toBeNull()
    expect(save().disabled).toBe(true)
    fireEvent.click(save())
    expect(f.form.mutate).not.toHaveBeenCalled()
  })
  it('hides an action without rewriting pre-existing invalid connection config', async () => {
    const f = fixture()
    f.replace({
      value: {
        ...f.form.getSnapshot().value!,
        codeServer: { origin: 'invalid-old', port: 0, basePath: '?' },
      },
    })
    render(<DevKitSettings form={f.form} t={t} />)
    fireEvent.click(box(region(en.moduleCodeServer), en.moduleEnabled))
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [{ op: 'set', path: ['showCodeServerAction'], value: false }],
        7,
      ),
    )
  })
  it('offers the GWM source as a segmented control and saves only that leaf', async () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    const gwm = region(en.gwmSettings)
    fireEvent.click(within(gwm).getByRole('tab', { name: en.gwmGlobal }))
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [{ op: 'set', path: ['gwm', 'source'], value: 'global' }],
        7,
      ),
    )
  })
  it('reports a Host refusal and retains the draft for retry', async () => {
    const f = fixture()
    vi.mocked(f.form.mutate).mockResolvedValue(false)
    render(<DevKitSettings form={f.form} t={t} />)
    fireEvent.click(box(region(en.moduleTaskDirectories), en.showTerminal))
    fireEvent.click(save())
    await screen.findByText(en.saveFailed)
    expect(save().disabled).toBe(false)
  })
  it('does not grant writes when readonly and releases only its subscriptions', () => {
    const f = fixture(false),
      view = render(<DevKitSettings form={f.form} t={t} />)
    expect(save().disabled).toBe(true)
    expect(field(region(en.moduleCodeServer), en.codeOrigin).disabled).toBe(true)
    fireEvent.click(save())
    expect(f.form.mutate).not.toHaveBeenCalled()
    view.unmount()
    expect(f.listeners.size).toBe(0)
  })
  it('validates credential-bearing origins before sending any field mutation', () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    fireEvent.change(field(region(en.moduleCodeServer), en.codeOrigin), {
      target: { value: 'https://user:secret@host.test' },
    })
    expect(screen.getByText(en.invalidOrigin)).not.toBeNull()
    expect(save().disabled).toBe(true)
    fireEvent.click(save())
    expect(f.form.mutate).not.toHaveBeenCalled()
  })
  it('serializes only the port leaf as a number and never rewrites the whole config', async () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    fireEvent.change(field(region(en.moduleCodeServer), en.codePort), { target: { value: '9990' } })
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith(
        [{ op: 'set', path: ['codeServer', 'port'], value: 9990 }],
        7,
      ),
    )
  })
  it('discards drafts locally without mutating or closing shared services', () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    fireEvent.change(field(region(en.moduleCodeServer), en.codeBasePath), {
      target: { value: '/tools/code/' },
    })
    fireEvent.click(screen.getByRole('button', { name: en.cancelSettings }))
    expect(field(region(en.moduleCodeServer), en.codeBasePath).value).toBe('/')
    expect(save().disabled).toBe(true)
    expect(f.form.mutate).not.toHaveBeenCalled()
  })
  it('contains transport failures and ignores a late save after unmount', async () => {
    const f = fixture(),
      pending = Promise.withResolvers<boolean>()
    vi.mocked(f.form.mutate).mockReturnValue(pending.promise)
    const view = render(<DevKitSettings form={f.form} t={t} />)
    fireEvent.click(box(region(en.moduleTaskDirectories), en.menuSession))
    fireEvent.click(save())
    expect(field(region(en.moduleCodeServer), en.codeOrigin).disabled).toBe(true)
    view.unmount()
    await act(async () => {
      pending.resolve(true)
      await pending.promise
    })
    expect(f.listeners.size).toBe(0)
  })
})

describe('DevKit settings group disclosure', () => {
  it('starts with every group collapsed and keeps each module switch in the header', () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    expect(screen.getAllByRole('region')).toHaveLength(MODULES.length + 1)
    for (const [group] of MODULES) {
      const section = collapsedRegion(group)
      expect(section.getAttribute('data-dev-kit-group-open')).toBe('false')
      // The title row is the disclosure target, so the whole row is clickable.
      expect(within(section).getByRole('button', { name: group }).getAttribute('aria-expanded')).toBe('false')
      // A collapsed group still turns its module on or off: only the options are behind the click.
      expect(within(section).getByRole('checkbox', { name: en.moduleEnabled })).toBeTruthy()
      expect(within(section).queryByRole('textbox')).toBeNull()
      expect(within(section).queryByRole('combobox')).toBeNull()
    }
    expect(save().disabled).toBe(true)
  })

  it('opens one group at a time and restores the reader’s expansion on the next visit', () => {
    const f = fixture()
    const first = render(<DevKitSettings form={f.form} t={t} />)
    fireEvent.click(
      within(collapsedRegion(en.moduleQuickCommands)).getByRole('button', { name: en.moduleQuickCommands }),
    )
    expect(collapsedRegion(en.moduleQuickCommands).getAttribute('data-dev-kit-group-open')).toBe('true')
    // Expansion belongs to the group the reader opened, not to the page.
    expect(collapsedRegion(en.moduleOutline).getAttribute('data-dev-kit-group-open')).toBe('false')
    // Reopening the panel keeps it: expansion is a reading preference, not a draft.
    first.unmount()
    render(<DevKitSettings form={f.form} t={t} />)
    expect(collapsedRegion(en.moduleQuickCommands).getAttribute('data-dev-kit-group-open')).toBe('true')
    expect(collapsedRegion(en.moduleOutline).getAttribute('data-dev-kit-group-open')).toBe('false')
    // Closing it again is remembered too.
    fireEvent.click(
      within(collapsedRegion(en.moduleQuickCommands)).getByRole('button', { name: en.moduleQuickCommands }),
    )
    expect(collapsedRegion(en.moduleQuickCommands).getAttribute('data-dev-kit-group-open')).toBe('false')
  })

  it('reopens a group whose draft the save would refuse instead of hiding the reason', () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    fireEvent.change(field(region(en.moduleCodeServer), en.codePort), { target: { value: '0' } })
    expect(save().disabled).toBe(true)
    // Collapsing an invalid group cannot hide the field that blocks the save.
    fireEvent.click(within(collapsedRegion(en.moduleCodeServer)).getByRole('button', { name: en.moduleCodeServer }))
    expect(collapsedRegion(en.moduleCodeServer).getAttribute('data-dev-kit-group-open')).toBe('true')
    expect(within(collapsedRegion(en.moduleCodeServer)).getByRole('textbox', { name: en.codePort })).toBeTruthy()
  })

  it('keeps a staged edit through a collapse and saves it from the docked row', async () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    const section = region(en.moduleQuickCommands)
    fireEvent.click(box(section, en.moduleEnabled))
    fireEvent.click(within(section).getByRole('button', { name: en.moduleQuickCommands }))
    // The switch keeps the edit visible even with the options closed.
    expect(box(collapsedRegion(en.moduleQuickCommands), en.moduleEnabled).checked).toBe(false)
    fireEvent.click(save())
    await waitFor(() =>
      expect(f.form.mutate).toHaveBeenCalledExactlyOnceWith([{ op: 'set', path: ['quickCommands'], value: false }], 7),
    )
  })

  it('turns a module off from the collapsed header without opening it', () => {
    const f = fixture()
    render(<DevKitSettings form={f.form} t={t} />)
    const section = collapsedRegion(en.moduleOutline)
    fireEvent.click(box(section, en.moduleEnabled))
    expect(box(section, en.moduleEnabled).checked).toBe(false)
    expect(section.getAttribute('data-dev-kit-group-open')).toBe('false')
    expect(save().disabled).toBe(false)
  })
})

describe('DevKit settings group disclosure in nested sub-blocks', () => {
  it('reopens the idle group for an invalid bounded number inside its limits sub-block', () => {
    const f = fixture()
    f.replace({
      value: {
        ...f.form.getSnapshot().value!,
        idleRestart: { enabled: true, timing: { kind: 'daily', time: '02:00' } },
      },
    })
    render(<DevKitSettings form={f.form} t={t} />)
    const section = region(en.idleSettings)
    fireEvent.change(numberField(section, en.idleGrace), { target: { value: '99999' } })
    expect(save().disabled).toBe(true)
    fireEvent.click(within(collapsedRegion(en.idleSettings)).getByRole('button', { name: en.idleSettings }))
    // The sub-block's field is not a direct child, so the group must still see its error.
    expect(collapsedRegion(en.idleSettings).getAttribute('data-dev-kit-group-open')).toBe('true')
    expect(within(collapsedRegion(en.idleSettings)).getByRole('textbox', { name: en.idleGrace })).toBeTruthy()
  })
})

describe('node network settings DOM', () => {
  const NETWORK_ID = 'a'.repeat(32)
  const JOIN_KEY = 'A'.repeat(43)
  const INVITE = `dsh-net://hub.example:39871/${NETWORK_ID}#${JOIN_KEY}`
  const networkConfig = (
    overrides: Partial<NonNullable<ViewConfig['network']>> = {},
  ): NonNullable<ViewConfig['network']> => ({
    enabled: false,
    displayName: '',
    description: '',
    role: 'member',
    gatewayUrl: '',
    networkId: '',
    joinKey: '',
    gatewayBindHost: '0.0.0.0',
    gatewayPort: 39871,
    pendingApproval: false,
    ...overrides,
  })
  const diagnosticsPayload = (overrides: Record<string, unknown> = {}) => ({
    schemaVersion: 10,
    generatedAt: 1,
    enabled: true,
    nodeId: 'workstation',
    displayName: 'Workstation WSL',
    description: '',
    role: 'gateway',
    networkId: NETWORK_ID,
    notes: [],
    peers: [],
    gateway: {
      running: true,
      bindHost: '0.0.0.0',
      port: 39871,
      url: 'http://192.0.2.20:39871',
      invite: `dsh-net://192.0.2.20/${NETWORK_ID}#${JOIN_KEY}`,
      lastError: null,
      members: [],
    },
    client: {
      state: 'offline',
      gatewayUrl: null,
      lastError: null,
      lastConnectedAt: null,
      reconnectAttempt: 0,
    },
    transport: {
      natType: 'open',
      localEndpoints: ['192.0.2.20:39871'],
      publicEndpoint: '192.0.2.20:39871',
      gatewayUdpPorts: [39871],
    },
    execHost: { available: true, registeredIds: [], lastError: null, retryScheduled: false },
    ...overrides,
  })
  const fetchMock = (payload: unknown) =>
    vi.fn(async (url: string, init?: RequestInit) =>
      String(url).includes('/dev-kit/api/network/diagnostics') ? Response.json(payload) : Response.json(init),
    )
  const stubDiagnostics = (payload: unknown) => {
    const mock = fetchMock(payload)
    vi.stubGlobal('fetch', mock)
    return mock
  }
  const role = (section: HTMLElement) => section.querySelector('[data-dev-kit-network-role]') as HTMLElement
  const configured = (overrides: Partial<NonNullable<ViewConfig['network']>> = {}) =>
    networkConfig({
      enabled: true,
      displayName: 'Workstation WSL',
      networkId: NETWORK_ID,
      joinKey: JOIN_KEY,
      ...overrides,
    })

  it('guides an unconfigured node: create generates network id and join key and saves those leaves', async () => {
    const disabled = fixture()
    disabled.replace({ value: { ...disabled.form.getSnapshot().value!, network: networkConfig() } })
    render(<DevKitSettings form={disabled.form} t={t} />)
    const disabledSection = region(en.moduleNetwork)
    expect(within(disabledSection).getAllByRole('checkbox')).toHaveLength(1)
    expect(disabledSection.querySelector('[data-dev-kit-network-role]')).toBeNull()
    expect(disabledSection.querySelector('[data-dev-kit-network-advanced]')).toBeNull()
    expect(disabledSection.querySelector('[data-dev-kit-network-join]')).toBeNull()
    cleanup()

    const f = fixture()
    f.replace({ value: { ...f.form.getSnapshot().value!, network: networkConfig({ enabled: true }) } })
    render(<DevKitSettings form={f.form} t={t} />)
    const section = region(en.moduleNetwork)
    expect(role(section).getAttribute('data-dev-kit-network-role')).toBe('unconfigured')
    expect(within(section).getByText(en.networkUnconfiguredTitle)).toBeTruthy()
    fireEvent.click(within(section).getByRole('button', { name: en.networkCreateAction }))
    await waitFor(() => expect(f.form.mutate).toHaveBeenCalledTimes(1))
    const mutate = vi.mocked(f.form.mutate)
    const [ops, revision] = mutate.mock.calls[0] as unknown as [
      readonly { op: string; path: string[]; value: unknown }[],
      number,
    ]
    expect(revision).toBe(7)
    const byPath = Object.fromEntries(ops.map((op) => [op.path.join('.'), op.value]))
    expect(byPath).toMatchObject({
      'network.enabled': true,
      'network.role': 'gateway',
      'network.gatewayUrl': '',
    })
    expect(String(byPath['network.networkId'])).toMatch(/^[0-9a-f]{32}$/)
    expect(String(byPath['network.joinKey'])).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('joins with a validated invite code and reports invalid invite, network id or join key', async () => {
    const f = fixture()
    f.replace({ value: { ...f.form.getSnapshot().value!, network: networkConfig({ enabled: true }) } })
    render(<DevKitSettings form={f.form} t={t} />)
    const section = region(en.moduleNetwork)
    const input = section.querySelector('[data-dev-kit-network-invite-input]') as HTMLInputElement
    const submit = within(section).getByRole('button', { name: en.networkJoinAction }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)

    fireEvent.change(input, { target: { value: 'http://hub.example:39871' } })
    fireEvent.click(submit)
    expect(await within(section).findByText(en.networkInviteInvalid)).toBeTruthy()
    expect(f.form.mutate).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: `dsh-net://0.0.0.0:39871/${NETWORK_ID}#${JOIN_KEY}` } })
    fireEvent.click(submit)
    expect(await within(section).findByText(en.networkInviteInvalid)).toBeTruthy()
    expect(f.form.mutate).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: `dsh-net://hub.example:39871/short#${JOIN_KEY}` } })
    fireEvent.click(submit)
    expect(await within(section).findByText(en.networkInviteNetworkInvalid)).toBeTruthy()
    expect(f.form.mutate).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: `dsh-net://hub.example:39871/${NETWORK_ID}#short` } })
    fireEvent.click(submit)
    expect(await within(section).findByText(en.networkInviteJoinKeyInvalid)).toBeTruthy()
    expect(f.form.mutate).not.toHaveBeenCalled()

    vi.mocked(f.form.mutate).mockResolvedValueOnce(false)
    fireEvent.change(input, { target: { value: INVITE } })
    fireEvent.click(submit)
    await waitFor(() => expect(f.form.mutate).toHaveBeenCalledTimes(1))
    await screen.findByText(en.saveFailed)
    expect(input.value).toBe(INVITE)
    vi.mocked(f.form.mutate).mockClear()

    fireEvent.click(submit)
    await waitFor(() => expect(f.form.mutate).toHaveBeenCalledTimes(1))
    const mutate = vi.mocked(f.form.mutate)
    const [ops] = mutate.mock.calls[0] as unknown as [readonly { path: string[]; value: unknown }[]]
    const byPath = Object.fromEntries(ops.map((op) => [op.path.join('.'), op.value]))
    expect(byPath).toMatchObject({
      'network.enabled': true,
      'network.role': 'member',
      'network.gatewayUrl': 'http://hub.example:39871',
      'network.networkId': NETWORK_ID,
      'network.joinKey': JOIN_KEY,
    })
    await waitFor(() => expect(input.value).toBe(''))
  })

  it('shows the Gateway role with invite code, member decisions and copy action', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const mock = stubDiagnostics(
      diagnosticsPayload({
        gateway: {
          running: true,
          bindHost: '0.0.0.0',
          port: 39871,
          url: 'http://192.0.2.20:39871',
          invite: `dsh-net://192.0.2.20/${NETWORK_ID}#${JOIN_KEY}`,
          lastError: null,
          members: [
            { nodeId: 'mac', displayName: 'MacBook', publicKeyHex: 'b'.repeat(64), state: 'pending', online: true },
            {
              nodeId: 'workstation',
              displayName: 'Workstation WSL',
              publicKeyHex: 'a'.repeat(64),
              state: 'authorized',
              online: true,
            },
            { nodeId: 'old', displayName: 'Old Node', publicKeyHex: 'c'.repeat(64), state: 'revoked', online: false },
          ],
        },
      }),
    )
    const f = fixture()
    f.replace({ value: { ...f.form.getSnapshot().value!, network: configured({ role: 'gateway' }) } })
    render(<DevKitSettings form={f.form} t={t} />)
    const section = region(en.moduleNetwork)
    expect(role(section).getAttribute('data-dev-kit-network-role')).toBe('gateway')
    const invite = section.querySelector('[data-dev-kit-network-invite]') as HTMLTextAreaElement
    await waitFor(() => expect(invite.value).toBe(`dsh-net://192.0.2.20/${NETWORK_ID}#${JOIN_KEY}`))
    expect(section.textContent).toContain('Effective advertise URL: http://192.0.2.20:39871')
    await waitFor(() => expect(section.querySelector('[data-dev-kit-network-member="mac"]')).not.toBeNull())
    expect(section.querySelector('[data-dev-kit-network-member="mac"] [data-state]')?.getAttribute('data-state')).toBe(
      'pending',
    )
    expect(
      section.querySelector('[data-dev-kit-network-member="old"] [data-online]')?.getAttribute('data-online'),
    ).toBe('false')
    // The owner's own row has no member action buttons.
    expect(
      section.querySelector('[data-dev-kit-network-member="workstation"] [data-dev-kit-network-member-action]'),
    ).toBeNull()
    fireEvent.click(section.querySelector('[data-dev-kit-network-copy-invite]')!)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`dsh-net://192.0.2.20/${NETWORK_ID}#${JOIN_KEY}`))
    await within(section).findByText(en.networkInviteCopied)

    fireEvent.click(section.querySelector('[data-dev-kit-network-member-action="approve:mac"]')!)
    await waitFor(() =>
      expect(mock.mock.calls.some(([url]) => String(url).endsWith('/dev-kit/api/network/gateway/members'))).toBe(true),
    )
    const approval = mock.mock.calls.find(([url]) => String(url).endsWith('/dev-kit/api/network/gateway/members'))!
    expect(JSON.parse(String(approval[1]?.body))).toEqual({ action: 'approve', nodeId: 'mac' })
  })

  it('shows a Gateway listener error from diagnostics', async () => {
    stubDiagnostics(
      diagnosticsPayload({
        gateway: {
          running: false,
          bindHost: '0.0.0.0',
          port: 39871,
          url: null,
          invite: null,
          lastError: 'listen EADDRINUSE',
          members: [],
        },
      }),
    )
    const f = fixture()
    f.replace({ value: { ...f.form.getSnapshot().value!, network: configured({ role: 'gateway' }) } })
    render(<DevKitSettings form={f.form} t={t} />)
    const section = region(en.moduleNetwork)
    expect(await within(section).findByText('Gateway error: listen EADDRINUSE')).toBeTruthy()
  })

  it('shows the Member role, gateway state/error, transport summary and leaves the network', async () => {
    const mock = stubDiagnostics(
      diagnosticsPayload({
        role: 'member',
        gateway: {
          running: false,
          bindHost: '0.0.0.0',
          port: 39871,
          url: null,
          invite: null,
          lastError: null,
          members: [],
        },
        client: {
          state: 'pending',
          gatewayUrl: 'http://gateway.example:39871',
          lastError: 'awaiting-approval',
          lastConnectedAt: null,
          reconnectAttempt: 2,
        },
        transport: {
          natType: 'cone',
          localEndpoints: ['192.0.2.20:39871'],
          publicEndpoint: '198.51.100.20:39871',
          gatewayUdpPorts: [39871],
        },
      }),
    )
    const f = fixture()
    f.replace({
      value: {
        ...f.form.getSnapshot().value!,
        network: configured({ role: 'member', gatewayUrl: 'http://gateway.example:39871' }),
      },
    })
    render(<DevKitSettings form={f.form} t={t} />)
    const section = region(en.moduleNetwork)
    expect(role(section).getAttribute('data-dev-kit-network-role')).toBe('member')
    expect(section.textContent).toContain('Gateway: http://gateway.example:39871')
    await waitFor(() =>
      expect(section.querySelector('[data-dev-kit-network-client-status]')?.getAttribute('data-status')).toBe(
        'pending',
      ),
    )
    expect(section.textContent).toContain('Gateway connection: waiting for approval')
    expect(section.textContent).toContain('Connection error: awaiting-approval')
    await waitFor(() => expect(section.textContent).toContain('NAT: cone · public endpoint: 198.51.100.20:39871'))

    fireEvent.click(section.querySelector('[data-dev-kit-network-leave]')!)
    const confirmDialog = await screen.findByRole('dialog', { name: en.networkLeaveConfirmTitle })
    expect(confirmDialog.textContent).toContain(en.networkLeaveConfirmBody)
    expect(f.form.mutate).not.toHaveBeenCalled()
    fireEvent.click(within(confirmDialog).getByRole('button', { name: en.cancel }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(f.form.mutate).not.toHaveBeenCalled()

    fireEvent.click(section.querySelector('[data-dev-kit-network-leave]')!)
    const confirmedDialog = await screen.findByRole('dialog', { name: en.networkLeaveConfirmTitle })
    fireEvent.click(within(confirmedDialog).getByRole('button', { name: en.networkLeaveConfirmAction }))
    await waitFor(() => expect(f.form.mutate).toHaveBeenCalledTimes(1))
    const [ops, revision] = vi.mocked(f.form.mutate).mock.calls[0] as unknown as [
      readonly { op: string; path: string[]; value: unknown }[],
      number,
    ]
    expect(revision).toBe(7)
    const byPath = Object.fromEntries(ops.map((op) => [op.path.join('.'), op.value]))
    expect(byPath).toMatchObject({
      'network.enabled': false,
      'network.gatewayUrl': '',
      'network.networkId': '',
      'network.joinKey': '',
    })
    expect(mock).toHaveBeenCalled()
  })

  it('shows an incomplete warning when enabled without full network configuration', () => {
    const f = fixture()
    f.replace({
      value: {
        ...f.form.getSnapshot().value!,
        network: networkConfig({
          enabled: true,
          role: 'member',
          gatewayUrl: 'http://gateway.example:39871',
        }),
      },
    })
    render(<DevKitSettings form={f.form} t={t} />)
    const section = region(en.moduleNetwork)
    expect(role(section).getAttribute('data-dev-kit-network-role')).toBe('incomplete')
    expect(within(section).getByText(en.networkIncompleteWarning)).toBeTruthy()
  })

  it('opens advanced settings, validates edited leaves and saves only edited values', async () => {
    const f = fixture()
    f.replace({
      value: {
        ...f.form.getSnapshot().value!,
        network: configured({ role: 'gateway' }),
      },
    })
    render(<DevKitSettings form={f.form} t={t} />)
    const section = region(en.moduleNetwork)
    expect(section.querySelector('[data-dev-kit-network-advanced-toggle]')).not.toBeNull()
    expect(section.querySelector('#dev-kit-networkGatewayBindHost')).toBeNull()
    fireEvent.click(section.querySelector('[data-dev-kit-network-advanced-toggle]')!)
    expect(field(section, en.networkDisplayName).value).toBe('Workstation WSL')
    expect(field(section, en.networkDescription).value).toBe('')
    fireEvent.change(field(section, en.networkDescription), { target: { value: 'x'.repeat(201) } })
    expect(within(section).getByText(en.invalidNetworkDescription)).toBeTruthy()
    fireEvent.change(field(section, en.networkDescription), { target: { value: ' macOS laptop with Xcode ' } })
    expect(within(section).queryByText(en.invalidNetworkDescription)).toBeNull()
    expect(select(section, en.networkRole).value).toBe('gateway')
    expect(field(section, en.networkGatewayUrl).value).toBe('')
    expect(field(section, en.networkNetworkId).value).toBe(NETWORK_ID)
    expect(field(section, en.networkJoinKey).value).toBe(JOIN_KEY)
    expect(field(section, en.networkGatewayBindHost).value).toBe('0.0.0.0')
    expect(field(section, en.networkGatewayPort).value).toBe('39871')

    fireEvent.change(field(section, en.networkDisplayName), { target: { value: 'x'.repeat(129) } })
    expect(within(section).getByText(en.invalidNetworkDisplayName)).toBeTruthy()
    fireEvent.change(field(section, en.networkDisplayName), { target: { value: ' Workstation Gateway ' } })
    fireEvent.change(field(section, en.networkGatewayUrl), { target: { value: 'http://192.0.2.20:39871/path' } })
    expect(within(section).getByText(en.invalidNetworkGatewayUrl)).toBeTruthy()
    fireEvent.change(field(section, en.networkGatewayUrl), { target: { value: ' http://192.0.2.21:39872/ ' } })
    fireEvent.change(field(section, en.networkGatewayBindHost), { target: { value: 'localhost' } })
    expect(within(section).getByText(en.invalidNetworkBindHost)).toBeTruthy()
    fireEvent.change(field(section, en.networkGatewayBindHost), { target: { value: '127.0.0.1' } })
    fireEvent.change(field(section, en.networkGatewayPort), { target: { value: '70000' } })
    expect(within(section).getByText(en.invalidNetworkPort)).toBeTruthy()
    expect(save().disabled).toBe(true)
    fireEvent.change(field(section, en.networkGatewayPort), { target: { value: '39872' } })
    expect(save().disabled).toBe(false)

    fireEvent.click(save())
    await waitFor(() => expect(f.form.mutate).toHaveBeenCalledTimes(1))
    const [ops, revision] = vi.mocked(f.form.mutate).mock.calls[0] as unknown as [
      readonly { op: string; path: string[]; value: unknown }[],
      number,
    ]
    expect(revision).toBe(7)
    expect(ops).toEqual([
      { op: 'set', path: ['network', 'displayName'], value: 'Workstation Gateway' },
      { op: 'set', path: ['network', 'description'], value: 'macOS laptop with Xcode' },
      { op: 'set', path: ['network', 'gatewayUrl'], value: 'http://192.0.2.21:39872' },
      { op: 'set', path: ['network', 'gatewayBindHost'], value: '127.0.0.1' },
      { op: 'set', path: ['network', 'gatewayPort'], value: 39872 },
    ])
  })

  it('shows peer trust states and posts trust actions', async () => {
    const peer = (nodeId: string, trustState: string, extra: Record<string, unknown> = {}) => ({
      nodeId,
      name: nodeId,
      description: '',
      autoSwitch: true,
      transport: 'lan',
      status: 'online',
      lastAttemptAt: 1,
      lastSuccessAt: 1,
      lastError: null,
      consecutiveFailures: 0,
      execRegistered: true,
      protocolVersion: 11,
      pluginVersion: '0.4.4',
      capabilities: [
        'health',
        'directory',
        'rpc.ping',
        'tools.catalog',
        'tools.proxy',
        'tools.scoped',
        'presets',
        'tools.gateway',
        'fork.import',
        'exec.stream',
        'gateway.relay',
        'gateway.punch',
        'e2ee.peer',
        'mux.stream',
      ],
      compatible: true,
      rttMs: 5,
      publicKeyFingerprint: 'aa:bb:cc:dd',
      trustState,
      ...extra,
    })
    const mock = stubDiagnostics(
      diagnosticsPayload({
        role: 'member',
        gateway: {
          running: false,
          bindHost: '0.0.0.0',
          port: 39871,
          url: null,
          invite: null,
          lastError: null,
          members: [],
        },
        peers: [
          peer('mac', 'identity-mismatch', { description: 'macOS laptop with Xcode' }),
          peer('old', 'disabled'),
          peer('win', 'trusted'),
          peer('box', 'trusted', { autoSwitch: false }),
        ],
      }),
    )
    const f = fixture()
    f.replace({
      value: { ...f.form.getSnapshot().value!, network: configured({ gatewayUrl: 'http://gateway.example:39871' }) },
    })
    render(<DevKitSettings form={f.form} t={t} />)
    const section = region(en.moduleNetwork)
    await waitFor(() => expect(section.querySelector('[data-dev-kit-network-trust-peer="mac"]')).not.toBeNull())
    expect(
      section
        .querySelector('[data-dev-kit-network-trust-peer="mac"] [data-trust-state]')
        ?.getAttribute('data-trust-state'),
    ).toBe('identity-mismatch')
    expect(
      section
        .querySelector('[data-dev-kit-network-trust-peer="old"] [data-trust-state]')
        ?.getAttribute('data-trust-state'),
    ).toBe('disabled')
    expect(section.querySelector('[data-dev-kit-network-trust-peer="mac"]')?.textContent).toContain(
      'macOS laptop with Xcode',
    )
    const autoButton = (nodeId: string) =>
      section.querySelector(
        `[data-dev-kit-network-trust-peer="${nodeId}"] [data-dev-kit-network-trust-action^="auto:"]`,
      ) as HTMLButtonElement
    expect(autoButton('win').getAttribute('data-dev-kit-network-trust-action')).toBe('auto:off:win')
    expect(autoButton('win').textContent).toBe(en.networkAutoSwitchOffAction)
    expect(autoButton('box').getAttribute('data-dev-kit-network-trust-action')).toBe('auto:on:box')
    expect(autoButton('box').textContent).toBe(en.networkAutoSwitchOnAction)
    expect(autoButton('old').disabled).toBe(true)
    expect(autoButton('mac').disabled).toBe(false)
    fireEvent.click(section.querySelector('[data-dev-kit-network-trust-action="repin:mac"]')!)
    fireEvent.click(autoButton('win'))
    await waitFor(() =>
      expect(mock.mock.calls.filter(([url]) => String(url).endsWith('/dev-kit/api/network/trust'))).toHaveLength(2),
    )
    const bodies = mock.mock.calls
      .filter(([url]) => String(url).endsWith('/dev-kit/api/network/trust'))
      .map(([, init]) => JSON.parse(String(init?.body)))
    expect(bodies).toEqual([
      { action: 'repin', nodeId: 'mac' },
      { action: 'auto:off', nodeId: 'win' },
    ])
  })
})
