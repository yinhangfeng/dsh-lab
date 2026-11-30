import { describe, expect, it } from 'vitest'
import { CodeServerConfig } from '../../src/code-server-config.ts'
import { harness } from './harness.ts'

describe('Dev Kit code-server public configuration and URL', () => {
  it('exposes a standalone helper module and typed public defaults', async () => {
    const { client, definition, imports } = await harness()
    expect(definition.id).toBe('@vuact/dsh-dev-kit/code-server')
    expect(client.apply).toBeUndefined()
    expect(client.inject).toBeUndefined()
    expect([...imports].sort()).toEqual(['@deepseek-ai/dsh-client-ui-primitives/client', 'react', 'react/jsx-runtime'])
    expect(CodeServerConfig({} as any)).toEqual({ origin: '', port: 8080, basePath: '/' })
    expect(() => CodeServerConfig({ origin: '', basePath: '/', port: 0 })).toThrow()
    expect(() => CodeServerConfig({ origin: '', basePath: '/', port: 65536 })).toThrow()
  })
  it('derives the page HTTPS/IP origin and respects explicit ports and reverse prefixes', async () => {
    const { client } = await harness(),
      pure = client.__pure
    expect(pure.codeServerUrl('https://code.example.com:3090', {}, '/workspace/a b&x=1')).toMatchObject({
      ok: true,
      url: 'https://code.example.com:8080/?folder=%2Fworkspace%2Fa%20b%26x%3D1',
    })
    expect(
      pure.codeServerUrl(
        'https://host.test:3090',
        { origin: 'https://host.test:443', port: 8080, basePath: '/proxy/code' },
        '/工作区/a',
      ),
    ).toMatchObject({ ok: true, url: 'https://host.test/proxy/code/?folder=%2F%E5%B7%A5%E4%BD%9C%E5%8C%BA%2Fa' })
    expect(pure.codeServerUrl('https://[::1]:3090', {}, '/root')).toMatchObject({
      ok: true,
      url: 'https://[::1]:8080/?folder=%2Froot',
    })
    expect(
      pure.codeServerUrl('https://host.test:3090', { origin: 'https://host.test' }, 'C:\\work\\repo'),
    ).toMatchObject({ ok: true, url: 'https://host.test/?folder=C%3A%5Cwork%5Crepo' })
  })
  it('rejects unsafe folder values without creating an alternate URL or extra query', async () => {
    const { client } = await harness(),
      pure = client.__pure
    for (const root of [
      '',
      null,
      1,
      {},
      'relative',
      '//evil.test/root',
      '/root/../other',
      '/root/./other',
      '/a?folder=/b',
      '/a#x',
      '/a\u0000b',
      '/a\nb',
      'https://evil.test',
      '/a/https://evil.test',
      '\ud800',
    ]) {
      expect(pure.codeServerUrl('https://host.test', {}, root), String(root)).toEqual({
        ok: false,
        reason: 'invalid-folder',
      })
    }
    const value = pure.codeServerUrl('https://host.test', {}, '/root/%2F@user:a&url=javascript:alert(1)')
    expect(value.ok).toBe(true)
    const url = new URL(value.url)
    expect([...url.searchParams.keys()]).toEqual(['folder'])
    expect(url.searchParams.get('folder')).toBe('/root/%2F@user:a&url=javascript:alert(1)')
  })
  it('rejects credentials, origin paths, query/hash and unexpected schemes', async () => {
    const { client } = await harness(),
      pure = client.__pure
    for (const origin of [
      'https://user:secret@host.test',
      'https://user@host.test',
      'https://@host.test',
      'https://:@host.test',
      'https://host.test/hidden',
      'https://host.test/../',
      'https://host.test?',
      'https://host.test#',
      'https://host.test?q=1',
      'https://host.test#x',
      'javascript:alert(1)',
      'file:///a',
      '//host.test',
      'host.test:8080',
      ' https://host.test',
      'https://host.test\\@evil.test',
      'https://host.test\n',
    ]) {
      expect(pure.codeServerUrl('https://host.test', { origin }, '/root'), origin).toEqual({
        ok: false,
        reason: 'invalid-config',
      })
    }
    for (const basePath of [
      '//evil.test',
      '/a//b',
      '/a/../b',
      '/a/./b',
      '/a?x',
      '/a#x',
      '/a\\b',
      '/%2e%2e/',
      '/%2fhost/',
      '/a\nb',
      '/a b',
      'relative',
      7,
    ]) {
      expect(pure.codeServerUrl('https://host.test', { basePath }, '/root'), String(basePath)).toEqual({
        ok: false,
        reason: 'invalid-config',
      })
    }
    for (const port of [0, -1, 65536, 9080.5, '9080', NaN, null])
      expect(pure.codeServerUrl('https://host.test', { port }, '/root')).toEqual({
        ok: false,
        reason: 'invalid-config',
      })
  })
  it('limits embed to exact HTTPS host; ports may differ and external mode remains distinct', async () => {
    const { client } = await harness(),
      pure = client.__pure
    expect(pure.sameSite('https://host.test:3090', 'https://host.test:8080')).toBe(true)
    expect(pure.embedReason('https://host.test:3090', 'https://host.test:8080')).toBeNull()
    expect(pure.embedReason('http://host.test:3090', 'http://host.test:8080')).toBe('https-required')
    expect(pure.embedReason('https://host.test:3090', 'http://host.test:8080')).toBe('https-required')
    expect(pure.embedReason('https://host.test', 'https://other.host.test')).toBe('cross-site')
  })
  it('does not read any credential or arbitrary config field', async () => {
    const { client } = await harness()
    const config = Object.defineProperties(
      { origin: '', port: 8080, basePath: '/' },
      {
        password: {
          enumerable: true,
          get() {
            throw new Error('Read secret')
          },
        },
        token: {
          enumerable: true,
          get() {
            throw new Error('Read secret')
          },
        },
        openIn: {
          get() {
            throw new Error('Old UI choice')
          },
        },
      },
    )
    expect(client.__pure.publicConfig(config)).toEqual({ origin: '', port: 8080, basePath: '/' })
  })
})
