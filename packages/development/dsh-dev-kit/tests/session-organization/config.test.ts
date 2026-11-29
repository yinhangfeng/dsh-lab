import { describe, expect, it, vi } from 'vitest'
import z from '@deepseek-ai/schemastery'
import {
  SESSION_ORGANIZATION_MODEL_LIMITS,
  SESSION_ORGANIZATION_MODEL_ROUTES,
  SessionOrganizationModelConfigSchema,
  SessionOrganizationModelConfigError,
  resolveSessionOrganizationModelPolicy,
  validSessionOrganizationModelId,
} from '../../src/session-organization/config.js'
import { resolveOrganizationRoute } from '../../src/session-organization/execution.js'

const defaults = {
  maxInputBytes: 32768,
  maxOutputBytes: 8192,
  maxOutputTokens: 512,
  timeoutMs: 20000,
  titleMaxLength: 48,
}

describe('Session organization auxiliary model Config', () => {
  it('defaults old saved rows without enabling the module or automatic work', () => {
    const schema = z.object({
      sessionOrganization: z.boolean().default(false).volatile(),
      sessionOrganizationDetails: z.boolean().default(false).volatile(),
      sessionOrganizationAutomatic: z.boolean().default(false).volatile(),
      sessionOrganizationAllowCreate: z.boolean().default(false).volatile(),
      sessionOrganizationModel: SessionOrganizationModelConfigSchema,
    })
    const parsed = schema({ sessionOrganizationDetails: true })
    expect(parsed.sessionOrganization.get()).toBe(false)
    expect(parsed.sessionOrganizationDetails.get()).toBe(true)
    expect(parsed.sessionOrganizationAutomatic.get()).toBe(false)
    expect(parsed.sessionOrganizationAllowCreate.get()).toBe(false)
    expect(parsed.sessionOrganizationModel.route.get()).toBe('session')
    expect(parsed.sessionOrganizationModel.provider.get()).toBeUndefined()
    expect(parsed.sessionOrganizationModel.model.get()).toBeUndefined()
    expect(resolveSessionOrganizationModelPolicy(parsed.sessionOrganizationModel)).toEqual(defaults)
    expect(resolveSessionOrganizationModelPolicy(undefined)).toEqual(defaults)
  })

  it('keeps per-request input within the 32 KiB audit/admission cap, not the 128 KiB batch total', () => {
    expect(SESSION_ORGANIZATION_MODEL_LIMITS.maxInputBytes).toEqual({ min: 4096, max: 32768, default: 32768 })
    for (const maxInputBytes of [32769, 65536, 131072]) {
      expect(() => SessionOrganizationModelConfigSchema({ maxInputBytes })).toThrow()
      expect(() => resolveSessionOrganizationModelPolicy({ maxInputBytes })).toThrow(
        SessionOrganizationModelConfigError,
      )
    }
    expect(
      resolveSessionOrganizationModelPolicy({ maxInputBytes: 32768, maxOutputBytes: 32768, maxOutputTokens: 4096 })
        .maxInputBytes,
    ).toBe(32768)
  })

  it('declares fixed-path volatile leaves, never an enclosing volatile row', () => {
    expect(SessionOrganizationModelConfigSchema.meta.volatile).not.toBe(true)
    for (const child of Object.values(SessionOrganizationModelConfigSchema.dict!))
      expect(child.meta.volatile).toBe(true)
    expect(() => SessionOrganizationModelConfigSchema.volatile()({})).toThrow('without an enclosing volatile field')
  })

  it('captures each current reference once and re-reads it for the next immutable generation', () => {
    let inputBytes = 16384
    const leaves = {
      route: { get: vi.fn(() => 'explicit') },
      provider: { get: vi.fn(() => '@official/scope') },
      model: { get: vi.fn(() => 'model/version.2') },
      maxInputBytes: { get: vi.fn(() => inputBytes) },
      maxOutputBytes: { get: vi.fn(() => 4096) },
      maxOutputTokens: { get: vi.fn(() => 256) },
      timeoutMs: { get: vi.fn(() => 10000) },
      titleMaxLength: { get: vi.fn(() => 64) },
    }
    const row = { get: vi.fn(() => leaves) }
    const first = resolveSessionOrganizationModelPolicy(row)
    expect(first).toEqual({
      ...defaults,
      provider: '@official/scope',
      model: 'model/version.2',
      maxInputBytes: 16384,
      maxOutputBytes: 4096,
      maxOutputTokens: 256,
      timeoutMs: 10000,
      titleMaxLength: 64,
    })
    expect(Object.isFrozen(first)).toBe(true)
    for (const leaf of Object.values(leaves)) expect(leaf.get).toHaveBeenCalledTimes(1)
    expect(row.get).toHaveBeenCalledTimes(1)
    inputBytes = 32768
    expect(resolveSessionOrganizationModelPolicy(row).maxInputBytes).toBe(32768)
    expect(first.maxInputBytes).toBe(16384)
  })

  it('does not read deselected explicit fields, and requires the target Session’s logged route', () => {
    const poison = vi.fn(() => {
      throw new Error('dormant explicit field was read')
    })
    const source = {
      route: { get: () => 'session' },
      get provider() {
        return poison()
      },
      get model() {
        return poison()
      },
    }
    const policy = resolveSessionOrganizationModelPolicy(source)
    expect(policy).toEqual(defaults)
    expect(Object.hasOwn(policy, 'provider')).toBe(false)
    expect(Object.hasOwn(policy, 'model')).toBe(false)
    expect(Object.hasOwn(policy, 'route')).toBe(false)
    expect(poison).not.toHaveBeenCalled()
    expect(() => resolveOrganizationRoute(policy)).toThrow('no-route')
    expect(resolveOrganizationRoute(policy, { provider: 'own-session', model: 'logged-model' })).toEqual({
      provider: 'own-session',
      model: 'logged-model',
    })
  })

  it.each([
    { route: 'explicit' },
    { route: 'explicit', provider: 'provider' },
    { route: 'explicit', model: 'model' },
    { route: 'explicit', provider: '', model: 'model' },
    { route: 'explicit', provider: 'provider', model: '' },
    { route: 'explicit', provider: 'provider\0', model: 'model' },
    { route: 'explicit', provider: 'provider', model: 'x'.repeat(257) },
    { route: 'global', provider: 'provider', model: 'model' },
    { route: null },
    { route: 1 },
    null,
    false,
    [],
  ])('refuses malformed present policy without silently inheriting (%j)', (source) => {
    expect(() => resolveSessionOrganizationModelPolicy(source)).toThrow(SessionOrganizationModelConfigError)
  })

  it('accepts only the schema’s exact route vocabulary', () => {
    expect(SESSION_ORGANIZATION_MODEL_ROUTES).toEqual(['session', 'explicit'])
    for (const route of SESSION_ORGANIZATION_MODEL_ROUTES) {
      const parsed = SessionOrganizationModelConfigSchema({ route, provider: 'p', model: 'm' })
      expect(parsed.route.get()).toBe(route)
    }
    expect(() => SessionOrganizationModelConfigSchema({ route: 'global' as 'session' })).toThrow()
  })

  it.each(Object.entries(SESSION_ORGANIZATION_MODEL_LIMITS))(
    'enforces %s bounds in both runtime and schema',
    (key, limit) => {
      for (const value of [limit.min, limit.max]) {
        expect(Reflect.get(resolveSessionOrganizationModelPolicy({ [key]: { get: () => value } }), key)).toBe(value)
        const parsed = SessionOrganizationModelConfigSchema({ [key]: value })
        expect((Reflect.get(parsed, key) as { get(): number }).get()).toBe(value)
      }
      for (const value of [
        limit.min - 1,
        limit.max + 1,
        limit.min + 0.5,
        String(limit.min),
        null,
        NaN,
        Infinity,
        false,
        {},
      ]) {
        expect(() => resolveSessionOrganizationModelPolicy({ [key]: { get: () => value } })).toThrow(
          SessionOrganizationModelConfigError,
        )
      }
      for (const value of [limit.min - 1, limit.max + 1, limit.min + 0.5]) {
        expect(() => SessionOrganizationModelConfigSchema({ [key]: value })).toThrow()
      }
    },
  )

  it.each(['@provider/scoped.route', 'model/2.0', '模型', 'with spaces', 'line\nbreak', 'x'.repeat(256)])(
    'keeps exact execution identity tolerance for %j',
    (identity) => {
      expect(validSessionOrganizationModelId(identity)).toBe(true)
      const policy = resolveSessionOrganizationModelPolicy({ route: 'explicit', provider: identity, model: identity })
      expect(resolveOrganizationRoute(policy, { provider: 'not-used', model: 'not-used' })).toEqual({
        provider: identity,
        model: identity,
      })
      expect(SessionOrganizationModelConfigSchema({ provider: identity, model: identity }).provider.get()).toBe(
        identity,
      )
    },
  )

  it.each(['', 'nul\0id', 'x'.repeat(257), 1, {}, undefined])(
    'rejects the same invalid identity as execution (%j)',
    (identity) => {
      expect(validSessionOrganizationModelId(identity)).toBe(false)
      expect(() => resolveOrganizationRoute({ ...defaults, provider: identity, model: 'm' } as never)).toThrow()
      expect(() =>
        resolveSessionOrganizationModelPolicy({ route: 'explicit', provider: identity, model: 'm' }),
      ).toThrow(SessionOrganizationModelConfigError)
    },
  )
})
