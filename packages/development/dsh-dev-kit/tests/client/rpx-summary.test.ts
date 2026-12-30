// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as summaryApi from '../../src/client/tree/rpx-summary.ts'
import { indexRpxSummary, readRpxSummary, rpxConfigPath, safeRpxUrl } from '../../src/client/tree/rpx-summary.ts'

const UID = 'a'.repeat(32)
afterEach(() => vi.unstubAllGlobals())

describe('safeRpxUrl', () => {
  it.each([
    undefined,
    '',
    'javascript:alert(1)',
    'file:///repo',
    '//host/config',
    'https://u:p@example.com',
    'https://u@example.com',
    'https:example.com',
    'https://host\\path',
    'https://host\npath',
    'https://host\u007fpath',
    'https://host:99999',
    'https://host/a b',
    `https://host/${'a'.repeat(8192)}`,
  ])('rejects unsafe navigation %s', (input) => {
    expect(safeRpxUrl(input)).toBeNull()
  })
  it('preserves safe actual management targets, including IPv6 and arbitrary ports', () => {
    expect(safeRpxUrl('https://[::1]:8200/preview')).toBe('https://[::1]:8200/preview')
    expect(safeRpxUrl('http://127.0.0.1:8200')).toBe('http://127.0.0.1:8200')
  })
})

describe('configPath boundary', () => {
  it.each(['rpx.config.yaml', 'rpx.config.yml', 'rpx.config.ts'])(
    'accepts %s for yaml and legacy ts configs',
    (name) => {
      const path = '/工作 区/app & #分支'
      expect(rpxConfigPath({ path, configPath: `${path}/${name}` })).toBe(`${path}/${name}`)
      expect(rpxConfigPath({ path: '/', configPath: `/${name}` })).toBe(`/${name}`)
      expect(rpxConfigPath({ path: 'C:/work/app', configPath: `C:/work/app/${name}` })).toBe(`C:/work/app/${name}`)
    },
  )
  it.each([
    null,
    'rpx.config.ts',
    'https://host/config',
    'file:///repo/rpx.config.ts',
    '/other/rpx.config.ts',
    '/repo/child/rpx.config.ts',
    '/repo/rpx.config.js',
    '/repo/rpx.config.yaml.bak',
    '/repo/rpx.config.yml.tmp',
    '/repo/rpx.config.ts/',
    '/repo/../repo/rpx.config.ts',
    '/repo/./rpx.config.ts',
    '/repo//rpx.config.ts',
    '//repo/rpx.config.ts',
    '/repo\\rpx.config.ts',
    '/repo/rpx.config.ts\n',
    '/repo/rpx.config.ts\u0085',
  ])('refuses a config outside the exact admitted directory/filename: %s', (configPath) => {
    const view = indexRpxSummary({ directories: [{ path: '/repo', configPath }] })
    expect(view.byPath.get('/repo')?.configPath).toBeNull()
  })
  it('does not infer configPath from hasConfig or checkoutRoot', () => {
    const view = indexRpxSummary({ directories: [{ path: '/repo/app', checkoutRoot: '/repo', hasConfig: true }] })
    expect(view.byPath.get('/repo/app')).toMatchObject({ configPath: null, checkoutRoot: '/repo' })
  })
  it('keeps a verified candidate when the config file is missing, for RPX registry-only display', () => {
    const view = indexRpxSummary({
      directories: [{ path: '/repo', configPath: '/repo/rpx.config.yaml', hasConfig: false }],
    })
    expect(view.byPath.get('/repo')).toMatchObject({ configPath: '/repo/rpx.config.yaml', hasConfig: false })
  })
})

describe('indexRpxSummary', () => {
  it('indexes only safe display fields by canonical directory path', () => {
    const view = indexRpxSummary({
      state: 'ready',
      panelUrl: 'https://box:8443',
      partial: true,
      directories: [
        {
          path: '/repo',
          configPath: '/repo/rpx.config.ts',
          checkoutRoot: '/repo',
          hasConfig: true,
          services: [
            {
              uid: UID,
              id: 'web',
              to: 'dev.localhost',
              url: 'https://dev.localhost',
              cwd: '/repo',
              kind: 'static',
              env: { TOKEN: 'secret' },
            },
          ],
        },
      ],
    })
    expect(view.state).toBe('ready')
    expect(view.panelUrl).toBe('https://box:8443')
    expect(view.partial).toBe(true)
    expect(view.byPath.get('/repo')).toEqual({
      path: '/repo',
      configPath: '/repo/rpx.config.ts',
      checkoutRoot: '/repo',
      hasConfig: true,
      services: [
        { uid: UID, id: 'web', to: 'dev.localhost', url: 'https://dev.localhost', cwd: '/repo', kind: 'static' },
      ],
    })
  })
  it('does not make unsafe console or service URLs clickable', () => {
    const view = indexRpxSummary({
      panelUrl: 'https://user:password@host',
      directories: [{ path: '/repo', services: [{ uid: UID, url: 'javascript:alert(1)' }] }],
    })
    expect(view.panelUrl).toBeNull()
    expect(view.byPath.get('/repo')?.services[0]?.url).toBeNull()
  })
  it('keeps discovery failures distinct from a successful empty registry', () => {
    const view = indexRpxSummary({
      state: 'unavailable',
      reason: 'state-dir-missing',
      directories: [{ path: '/repo', hasConfig: true, services: [] }],
    })
    expect(view.state).toBe('unavailable')
    expect(view.reason).toBe('state-dir-missing')
    expect(view.byPath.get('/repo')).toEqual({
      path: '/repo',
      configPath: null,
      checkoutRoot: null,
      hasConfig: true,
      services: [],
    })
    expect(indexRpxSummary({ state: 'disabled' }).state).toBe('disabled')
  })
  it('degrades malformed input without throwing or admitting URL/relative/control paths', () => {
    for (const input of [undefined, null, 'x', 42, { directories: 'nope' }]) {
      expect(indexRpxSummary(input).byPath.size).toBe(0)
    }
    const view = indexRpxSummary({
      directories: [
        null,
        {},
        { path: '' },
        { path: 'repo' },
        { path: 'https://host' },
        { path: '/bad\npath' },
        {
          path: '/repo',
          checkoutRoot: 'https://host',
          services: [{ id: 'no-uid' }, null, { uid: UID, id: '', to: 4, kind: 'bad' }],
        },
      ],
    })
    expect([...view.byPath.keys()]).toEqual(['/repo'])
    expect(view.byPath.get('/repo')?.checkoutRoot).toBeNull()
    expect(view.byPath.get('/repo')?.services).toEqual([{ uid: UID, id: null, to: null, url: null }])
  })
})

describe('discovery request only', () => {
  it('reads only the authenticated GET summary route with the captured AbortSignal', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue({ ok: true, json: async () => ({ schemaVersion: 1, state: 'ready', directories: [] }) })
    vi.stubGlobal('fetch', fetch)
    const signal = new AbortController().signal
    expect((await readRpxSummary('中文 & #', signal)).state).toBe('ready')
    expect(fetch).toHaveBeenCalledOnce()
    const [raw, init] = fetch.mock.calls[0]!
    const url = new URL(raw)
    expect(url.pathname).toBe('/dev-kit/api/rpx')
    expect(url.searchParams.get('sessionId')).toBe('中文 & #')
    expect(init).toEqual({ credentials: 'same-origin', cache: 'no-store', signal })
  })
  it.each([
    { ok: false },
    { ok: true, json: async () => null },
    { ok: true, json: async () => ({ schemaVersion: 2 }) },
    {
      ok: true,
      json: async () => {
        throw new Error('bad json')
      },
    },
  ])('fails closed on rejected/invalid responses', async (response) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response))
    expect(await readRpxSummary('one', new AbortController().signal)).toMatchObject({
      state: 'unavailable',
      reason: 'request-failed',
    })
  })
  it('fails closed on transport failure and removes all former state/config/action API exports', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    expect((await readRpxSummary('one', new AbortController().signal)).reason).toBe('request-failed')
    for (const removed of [
      'readRpxState',
      'indexRpxState',
      'readRpxConfig',
      'indexRpxConfig',
      'sendRpxAction',
      'sendRpxStartConfig',
      'EMPTY_RUNTIME',
      'EMPTY_CONFIG',
    ]) {
      expect(summaryApi).not.toHaveProperty(removed)
    }
  })
})
