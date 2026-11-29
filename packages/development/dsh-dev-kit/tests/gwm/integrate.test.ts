import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SkillProvider } from '@deepseek-ai/dsh-skill'
import { integrateGwm, resetGwmProbeCache } from '../../src/gwm/index.js'
import { gwmBinDirectory } from '../../src/gwm/shim.js'
import { GWM_ROUTE, type GwmStatus } from '../../src/gwm/types.js'

const roots: string[] = []
let originalPath: string | undefined
let originalHome: string | undefined

function makeHome(): string {
  const root = mkdtempSync(join(tmpdir(), 'dev-kit-gwm-integrate-'))
  roots.push(root)
  return root
}

beforeEach(() => {
  originalPath = process.env.PATH
  originalHome = process.env.DSH_HOME
  resetGwmProbeCache()
})

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  process.env.PATH = originalPath
  if (originalHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalHome
})

function fakeContext() {
  const disposers: Array<() => void> = []
  const routes: Array<{
    path: string
    handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>
  }> = []
  let provider: SkillProvider | undefined
  const listeners = new Map<string, (paths: string[][]) => void>()
  const ctx = {
    on: (name: string, listener: (paths: string[][]) => void) => {
      listeners.set(name, listener)
    },
    effect: (create: () => () => void) => {
      disposers.push(create())
    },
    webServer: {
      register: (definition: { path: string; handler: never }) => {
        routes.push(definition)
        return () => {}
      },
    },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    skills: {
      registerProvider: (create: (control: { signal: AbortSignal; invalidate: () => void }) => SkillProvider) => {
        provider = create({ signal: new AbortController().signal, invalidate: () => {} })
        return () => {}
      },
    },
    subprocess: {
      spawn: () => {
        throw new Error('no global gwm expected')
      },
    },
  } as unknown as Context
  return {
    ctx,
    disposers,
    routes,
    provider: () => provider,
    emit: (name: string, paths: string[][]) => listeners.get(name)?.(paths),
  }
}

async function readStatus(
  routes: Array<{ path: string; handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }>,
) {
  const route = routes.find((item) => item.path === GWM_ROUTE)
  expect(route).toBeDefined()
  const response = { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() }
  await route!.handler(
    { url: GWM_ROUTE, method: 'GET', headers: {} } as IncomingMessage,
    response as unknown as ServerResponse,
  )
  expect(response.writeHead.mock.calls[0]?.[0]).toBe(200)
  return JSON.parse(response.end.mock.calls[0]?.[0] as string) as GwmStatus
}

describe('integrateGwm', () => {
  it('installs the shim, injects PATH and exposes status plus the gated skill', async () => {
    const home = makeHome()
    process.env.DSH_HOME = home
    process.env.PATH = ''
    const { ctx, disposers, routes, provider } = fakeContext()
    await integrateGwm(ctx, { enabled: true, source: 'builtin', globalExecutable: '' })

    const binDir = gwmBinDirectory()
    expect(process.env.PATH?.split(':')[0]).toBe(binDir)
    expect(existsSync(join(binDir, 'gwm'))).toBe(true)
    expect(readFileSync(join(binDir, 'gwm'), 'utf8')).toContain('/dist/cli.js')

    const status = await readStatus(routes)
    expect(status).toMatchObject({ enabled: true, source: 'builtin', pathInjected: true })
    expect(status.builtin.available).toBe(true)
    expect(status.builtin.version).toMatch(/^\d+\.\d+\.\d+/)
    expect(status.global.available).toBe(false)

    const workspace = makeHome()
    writeFileSync(join(workspace, '.gwm-config.json'), '{}')
    const candidates = await provider()!.list({ cwd: workspace })
    expect(candidates).toHaveLength(1)

    for (const dispose of disposers.reverse()) dispose()
    expect(process.env.PATH).toBe('')
  })

  it('leaves PATH untouched when the built-in source is not selected', async () => {
    process.env.DSH_HOME = makeHome()
    process.env.PATH = '/usr/bin'
    const { ctx, routes, provider } = fakeContext()
    await integrateGwm(ctx, { enabled: true, source: 'global', globalExecutable: '' })

    expect(process.env.PATH).toBe('/usr/bin')
    const status = await readStatus(routes)
    expect(status).toMatchObject({ source: 'global', pathInjected: false })
    const workspace = makeHome()
    writeFileSync(join(workspace, '.gwm-config.json'), '{}')
    expect(await provider()!.list({ cwd: workspace })).toEqual([])
  })

  it('mounts nothing at all while the master switch is off', async () => {
    process.env.DSH_HOME = makeHome()
    process.env.PATH = '/usr/bin'
    const { ctx, routes, provider } = fakeContext()
    await integrateGwm(ctx, { enabled: false, source: 'builtin', globalExecutable: '' })
    expect(process.env.PATH).toBe('/usr/bin')
    // A disabled module is absent rather than present-but-refusing: no route, no provider.
    expect(routes.find((item) => item.path === GWM_ROUTE)).toBeUndefined()
    expect(provider()).toBeUndefined()
  })

  it('reads a volatile settings row live and re-applies the shim and PATH on change', async () => {
    process.env.DSH_HOME = makeHome()
    process.env.PATH = '/usr/bin'
    let current = { enabled: true, source: 'builtin', globalExecutable: '' }
    const { ctx, routes, emit } = fakeContext()
    // The settings form commits a `.volatile()` row into this reference.
    await integrateGwm(ctx, { get: () => current })
    const binDir = gwmBinDirectory()
    expect(process.env.PATH?.split(':')[0]).toBe(binDir)
    expect(existsSync(join(binDir, 'gwm'))).toBe(true)

    current = { ...current, enabled: false }
    emit('loader/volatile-update', [['gwm']])
    expect(existsSync(join(binDir, 'gwm'))).toBe(false)
    expect(process.env.PATH).toBe('/usr/bin')
    expect(await readStatus(routes)).toMatchObject({ enabled: false, pathInjected: false })

    current = { ...current, enabled: true }
    emit('loader/volatile-update', [['gwm']])
    expect(existsSync(join(binDir, 'gwm'))).toBe(true)
    expect(process.env.PATH?.split(':')[0]).toBe(binDir)
    expect(await readStatus(routes)).toMatchObject({ enabled: true, pathInjected: true })
  })
})
