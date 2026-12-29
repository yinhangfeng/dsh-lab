// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
const { get, update } = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }))
vi.mock('../../src/client/tree/upstream/client/shell/api.ts', () => ({
  api: { settingsGet: get, settingsUpdate: update },
}))
import { useDialogPrefs } from '../../src/client/tree/dialog-prefs.ts'
afterEach(() => {
  cleanup()
  get.mockReset()
  update.mockReset()
})
it('reads sidebar settings and implements the mutable prefs contract used by open-with pin writes', async () => {
  get.mockResolvedValue({
    value: { explorerExclude: ['private/**'], pluginSettings: { editor: { openWith: { pinned: ['vscode'] } } } },
  })
  const hook = renderHook(() => useDialogPrefs())
  await waitFor(() => expect(hook.result.current.store.getPrefs().explorerExclude).toEqual(['private/**']))
  expect(hook.result.current.store.getPrefs().pluginSettings.editor).toEqual({ openWith: { pinned: ['vscode'] } })
  const listener = vi.fn(),
    store = hook.result.current.store,
    release = store.subscribe(listener)
  const old = store.getSnapshot()
  act(() => store.setPrefs({ ...store.getPrefs(), explorerExclude: ['changed'] }))
  expect(store.getSnapshot()).not.toBe(old)
  expect(store.getSnapshot().prefs).toBe(store.getPrefs())
  expect(listener).toHaveBeenCalledOnce()
  release()
})
it('ignores a late settings reply after the dialog unmounts', async () => {
  let resolve!: (view: { value: unknown }) => void
  get.mockReturnValue(
    new Promise((done) => {
      resolve = done
    }),
  )
  const hook = renderHook(() => useDialogPrefs()),
    store = hook.result.current.store,
    listener = vi.fn()
  const release = store.subscribe(listener)
  hook.unmount()
  await act(async () => resolve({ value: { explorerExclude: ['late'] } }))
  expect(listener).not.toHaveBeenCalled()
  expect(store.getPrefs().explorerExclude).not.toEqual(['late'])
  release()
})
it('serializes fresh revision-fenced pin mutations across close and reopen', async () => {
  let value = {
    explorerExclude: ['private/**'],
    pluginSettings: { editor: { pinned: [] as string[] }, other: { preserved: true } },
  }
  let revision = 1
  get.mockImplementation(async () => ({ value, revision }))
  update.mockImplementation(async (patch: typeof value, fence: number) => {
    expect(fence).toBe(revision)
    value = { ...value, ...patch }
    revision++
    return { value, revision }
  })
  const first = renderHook(() => useDialogPrefs())
  await waitFor(() => expect(first.result.current.status).toBe('ready'))
  const writeA = first.result.current.store.updatePluginSettings('editor', (blob) => ({
    ...blob,
    pinned: [...(blob.pinned as string[]), 'vscode'],
  }))
  first.unmount()
  const second = renderHook(() => useDialogPrefs())
  const writeB = second.result.current.store.updatePluginSettings('editor', (blob) => ({
    ...blob,
    pinned: [...(blob.pinned as string[]), 'cursor'],
  }))
  await act(async () => {
    await writeA
    await writeB
  })
  expect(value.pluginSettings.editor.pinned).toEqual(['vscode', 'cursor'])
  expect(value.pluginSettings.other).toEqual({ preserved: true })
  expect(value.explorerExclude).toEqual(['private/**'])
  expect(update).toHaveBeenCalledTimes(2)
})
