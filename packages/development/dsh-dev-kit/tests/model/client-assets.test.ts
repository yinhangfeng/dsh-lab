import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { registerClientAssets } from '../../src/client-assets.js'

describe('fixed client asset routes', () => {
  it('releases every HTTP registration when its owning fiber is disposed', async () => {
    const ctx = new Context(),
      releases = [vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn()]
    let index = 0
    ctx.provide('webServer')
    ctx.set('webServer', { register: () => releases[index++] } as never)
    ctx.provide('connection')
    ctx.set('connection', { admit: () => ({ rejection: 401 }) } as never)
    try {
      registerClientAssets(ctx)
      expect(index).toBe(5)
    } finally {
      await ctx.fiber.dispose()
    }
    for (const release of releases) expect(release).toHaveBeenCalledTimes(1)
  })
  it('requires cookie owner admission before reading self-owned assets', async () => {
    const routes: Array<{ path: string; handler: (request: unknown, response: unknown) => Promise<void> }> = []
    const ctx = {
      effect: (acquire: () => unknown) => acquire(),
      webServer: {
        register: (route: { path: string; handler: (request: unknown, response: unknown) => Promise<void> }) =>
          routes.push(route),
      },
      connection: { admit: () => ({ rejection: 401 }) },
    }
    registerClientAssets(ctx as never)
    expect(routes.map((route) => route.path)).toEqual([
      '/dev-kit/assets/terminal.js',
      '/dev-kit/assets/code-server.js',
      '/dev-kit/assets/outline.js',
      '/dev-kit/assets/session-docs.js',
      '/dev-kit/assets/agent-tree.js',
    ])
    const calls: unknown[] = []
    await routes[0]!.handler(
      { method: 'GET' },
      { writeHead: (...args: unknown[]) => calls.push(args), end: () => calls.push('ended') },
    )
    expect(calls).toEqual([[401], 'ended'])
  })
  it('rejects non-owner and unsupported methods', async () => {
    const routes: Array<{ handler: (request: unknown, response: unknown) => Promise<void> }> = []
    let principal = 'share'
    registerClientAssets({
      effect: (acquire: () => unknown) => acquire(),
      webServer: {
        register: (route: { handler: (request: unknown, response: unknown) => Promise<void> }) => routes.push(route),
      },
      connection: { admit: () => ({ peer: { principal: { kind: principal } } }) },
    } as never)
    const statuses: unknown[] = []
    const response = { writeHead: (status: number) => statuses.push(status), end() {} }
    await routes[0]!.handler({ method: 'GET' }, response)
    principal = 'owner'
    await routes[0]!.handler({ method: 'POST' }, response)
    expect(statuses).toEqual([403, 405])
  })
})
