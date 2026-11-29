import { expect, it, vi } from 'vitest'
import {
  rememberRegistrar,
  forgetRegistrar,
  loadedRegistrar,
  subscribeRegistrars,
} from '../../src/client/registrar-modules.ts'

it('notifies view hosts on load and unload without letting an old scope evict a replacement', () => {
  const listener = vi.fn()
  const release = subscribeRegistrars(listener)
  const first = {},
    replacement = {}
  rememberRegistrar('agentTree', first)
  expect(loadedRegistrar('agentTree')).toBe(first)
  rememberRegistrar('agentTree', replacement)
  forgetRegistrar('agentTree', first)
  expect(loadedRegistrar('agentTree')).toBe(replacement)
  expect(listener).toHaveBeenCalledTimes(2)
  forgetRegistrar('agentTree', replacement)
  expect(loadedRegistrar('agentTree')).toBeUndefined()
  expect(listener).toHaveBeenCalledTimes(3)
  release()
  rememberRegistrar('agentTree', first)
  forgetRegistrar('agentTree', first)
  expect(listener).toHaveBeenCalledTimes(3)
})
