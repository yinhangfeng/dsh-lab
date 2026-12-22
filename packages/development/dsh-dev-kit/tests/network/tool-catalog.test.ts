import { describe, expect, it } from 'vitest'
import {
  briefToolCatalog,
  buildToolDescriptor,
  catalogDigestInput,
  defineGatewayTool,
  defineRemoteTool,
  parseNodeCatalogSummary,
  parseNodeToolCatalog,
  renderNodeCapabilityContext,
  summarizeToolCatalog,
  validToolScope,
  type CatalogToolShape,
} from '../../src/network/tool-catalog.js'
import type { NodeToolCatalog, NodeToolDescriptor } from '../../src/network/types.js'

function entry(name: string, overrides: Partial<CatalogToolShape> = {}): CatalogToolShape {
  return { name, description: `${name} tool`, parameters: { type: 'object' }, ...overrides }
}

function catalog(entries: NodeToolDescriptor[], overrides: Partial<NodeToolCatalog> = {}): NodeToolCatalog {
  return {
    schemaVersion: 8,
    nodeId: 'node-a',
    scope: 'default',
    catalogVersion: 'a'.repeat(64),
    generatedAt: 42,
    entries,
    summary: summarizeToolCatalog(entries),
    ...overrides,
  }
}

describe('node tool catalog helpers', () => {
  it('validates scopes and classifies bound vs host-local tools', () => {
    expect(validToolScope('default')).toBe(true)
    expect(validToolScope('desktop')).toBe(true)
    expect(validToolScope('')).toBe(false)
    expect(validToolScope('bad\0scope')).toBe(false)
    expect(validToolScope('x'.repeat(257))).toBe(false)
    expect(validToolScope(1)).toBe(false)

    expect(buildToolDescriptor(entry('bash', { host: 'bound' }), 'default')).toEqual({
      name: 'bash',
      description: 'bash tool',
      parameters: { type: 'object' },
      source: 'host',
      scope: 'default',
      execution: 'bound',
      remoteCallable: false,
      availability: 'ready',
    })
    expect(buildToolDescriptor(entry('cua'), 'desktop')).toMatchObject({
      execution: 'fork-required',
      scope: 'desktop',
      availability: 'ready',
      remoteCallable: false,
    })
    expect(buildToolDescriptor({ name: 'bare' }, 'default')).toEqual({
      name: 'bare',
      description: '',
      parameters: { type: 'object' },
      source: 'host',
      scope: 'default',
      execution: 'fork-required',
      remoteCallable: false,
      availability: 'ready',
    })
  })

  it('summarizes descriptors and produces deterministic digest input', () => {
    const bound = buildToolDescriptor(entry('bash', { host: 'bound' }), 'default')
    const cua = { ...buildToolDescriptor(entry('cua'), 'default'), tags: ['computer-use', 'desktop'] }
    const high = {
      ...buildToolDescriptor(entry('high'), 'default'),
      tags: ['browser'],
      availability: 'needs-auth' as const,
    }
    const summary = summarizeToolCatalog([cua, high, bound])
    expect(summary).toEqual({
      total: 3,
      byExecution: { bound: 1, proxy: 0, gateway: 0, 'fork-required': 2 },
      byAvailability: { ready: 2, 'needs-auth': 1, 'needs-permission': 0, unavailable: 0 },
      tags: ['browser', 'computer-use', 'desktop'],
    })
    expect(catalogDigestInput([cua, bound, high])).toBe(catalogDigestInput([bound, high, cua]))
    expect(catalogDigestInput([bound])).not.toBe(catalogDigestInput([bound, cua]))
  })

  it('filters and truncates model-facing briefs with hints', () => {
    const entries = [
      buildToolDescriptor(entry('bash', { host: 'bound' }), 'default'),
      { ...buildToolDescriptor(entry('cua'), 'default'), tags: ['computer-use'] },
      { ...buildToolDescriptor(entry('connector'), 'default'), availability: 'needs-auth' as const },
    ]
    const full = briefToolCatalog(catalog(entries))
    expect(full.catalogTotal).toBe(3)
    expect(full.tools.map((tool) => tool.name)).toEqual(['bash', 'cua', 'connector'])
    expect(full.hint).toContain('fork_session')
    expect(full.hint).toContain('needs-auth')

    expect(briefToolCatalog(catalog(entries), { query: 'CUA' }).tools.map((tool) => tool.name)).toEqual(['cua'])
    expect(briefToolCatalog(catalog(entries), { execution: 'bound' }).tools.map((tool) => tool.name)).toEqual(['bash'])
    expect(briefToolCatalog(catalog(entries), { availability: 'needs-auth' }).tools.map((tool) => tool.name)).toEqual([
      'connector',
    ])
    expect(briefToolCatalog(catalog(entries), { query: 'missing' }).tools).toEqual([])

    const huge = Array.from({ length: 55 }, (_, index) =>
      buildToolDescriptor(entry(`tool-${String(index).padStart(2, '0')}`), 'default'),
    )
    const truncated = briefToolCatalog(catalog(huge))
    expect(truncated.catalogTotal).toBe(55)
    expect(truncated.tools).toHaveLength(50)
    expect(truncated.summary.total).toBe(50)
    expect(truncated.hint).toContain('Showing 50 of 55')
  })

  it('renders loading and ready session capability context blocks', () => {
    const loading = renderNodeCapabilityContext({
      nodeId: 'node-a',
      nodeName: 'Mac',
      transport: 'lan',
      workspaceLinked: true,
      catalogStatus: 'loading',
    })
    expect(loading).toContain('activeNode: Mac (node-a)')
    expect(loading).toContain('workspaceLinked: yes')
    expect(loading).toContain('catalog: loading')

    const descriptors: NodeToolDescriptor[] = [
      buildToolDescriptor(entry('bash', { host: 'bound' }), 'default'),
      buildToolDescriptor(entry('cua'), 'default'),
      { ...buildToolDescriptor(entry('connector'), 'default'), availability: 'needs-auth' },
      { ...buildToolDescriptor(entry('screen'), 'default'), availability: 'needs-permission' },
    ]
    const ready = renderNodeCapabilityContext({
      nodeId: 'node-a',
      nodeName: 'Mac',
      transport: 'lan',
      workspaceLinked: false,
      catalog: catalog(descriptors),
      catalogStatus: 'stale',
    })
    expect(ready).toContain('catalog: stale')
    expect(ready).toContain('callableNow: bash')
    expect(ready).toContain('needsAuth: connector')
    expect(ready).toContain('needsPermission: screen')
    expect(ready).toContain('forkRequired: cua, connector, screen')
    expect(ready).toContain('fork-required 3')
  })

  it('classifies explicit remoteCallable policies as proxy and keeps other tools fork-required', () => {
    const echo = defineRemoteTool(
      { name: 'echo', description: 'echo input', parameters: { type: 'object' } },
      { tags: [' text ', 'text', '', 'x'.repeat(65)] },
    )
    expect(echo).toMatchObject({ remoteCallable: true, approval: 'none' })
    expect(buildToolDescriptor(echo, 'default')).toEqual({
      name: 'echo',
      description: 'echo input',
      parameters: { type: 'object' },
      source: 'host',
      scope: 'default',
      execution: 'proxy',
      remoteCallable: true,
      availability: 'ready',
      approval: 'none',
      tags: ['text'],
    })
    expect(buildToolDescriptor(echo, 'desktop')).toMatchObject({
      execution: 'fork-required',
      remoteCallable: false,
      scope: 'desktop',
    })
    expect(
      buildToolDescriptor(
        { name: 'approved', remoteCallable: true, approval: 'node-local' } as CatalogToolShape,
        'default',
      ),
    ).toMatchObject({ execution: 'fork-required', remoteCallable: false, approval: 'node-local' })
    expect(
      buildToolDescriptor(
        {
          name: 'auth',
          remoteCallable: true,
          approval: 'none',
          availability: 'needs-auth',
          availabilityReason: 'login',
        },
        'default',
      ),
    ).toMatchObject({
      execution: 'proxy',
      remoteCallable: true,
      availability: 'needs-auth',
      availabilityReason: 'login',
    })
    expect(buildToolDescriptor({ name: 'gw', gateway: 'search' }, 'default')).toMatchObject({
      execution: 'gateway',
      remoteCallable: false,
    })
    expect(
      buildToolDescriptor({ name: 'bound', host: 'bound', remoteCallable: true, approval: 'none' }, 'default'),
    ).toMatchObject({ execution: 'bound', remoteCallable: false })
    expect(
      buildToolDescriptor(
        {
          name: 'origin',
          origin: { name: 'origin', remoteCallable: true, approval: 'none' },
        },
        'default',
      ),
    ).toMatchObject({ execution: 'proxy', remoteCallable: true })
    expect(
      buildToolDescriptor(
        {
          name: 'invalid',
          remoteCallable: true,
          approval: 'magic',
          availability: 'magic',
          tags: 'nope',
          availabilityReason: 5,
        } as unknown as CatalogToolShape,
        'default',
      ),
    ).toMatchObject({ execution: 'fork-required', remoteCallable: false, availability: 'ready' })

    const proxy = buildToolDescriptor(echo, 'default')
    const catalogWithProxy = catalog([proxy])
    expect(parseNodeToolCatalog(catalogWithProxy, 'node-a')).toEqual(catalogWithProxy)
    const brief = briefToolCatalog(catalogWithProxy)
    expect(brief.hint).toContain('dev_kit_node_call')
    const context = renderNodeCapabilityContext({
      nodeId: 'node-a',
      nodeName: 'Mac',
      transport: 'lan',
      workspaceLinked: true,
      catalog: catalogWithProxy,
      catalogStatus: 'ready',
    })
    expect(context).toContain('callableNow: echo')
    expect(context).toContain('proxy 1')
    expect(context).toContain('dev_kit_node_call')
  })

  it('groups explicit gateway tools into declared families and actions', () => {
    const screenshot = defineGatewayTool(
      { name: 'desktop_screenshot', description: 'capture screen', parameters: { type: 'object' } },
      { gateway: 'desktop', action: 'screenshot', tags: ['gui'] },
    )
    expect(screenshot).toMatchObject({
      gateway: 'desktop',
      gatewayAction: 'screenshot',
      approval: 'none',
      remoteCallable: true,
    })
    const click = defineGatewayTool(
      { name: 'desktop_click', description: 'click', parameters: {} },
      { gateway: 'desktop' },
    )
    expect(click).toMatchObject({ gatewayAction: 'desktop_click' })
    expect(() => defineGatewayTool({ name: 'x' }, { gateway: 'Desktop' })).toThrow('gateway family')
    expect(() => defineGatewayTool({ name: 'BadAction' }, { gateway: 'desktop' })).toThrow('gateway action')

    const screenshotDescriptor = buildToolDescriptor(screenshot, 'default')
    expect(screenshotDescriptor).toEqual({
      name: 'desktop_screenshot',
      description: 'capture screen',
      parameters: { type: 'object' },
      source: 'host',
      scope: 'default',
      execution: 'gateway',
      remoteCallable: true,
      availability: 'ready',
      approval: 'none',
      tags: ['gui'],
      gateway: 'desktop',
      gatewayAction: 'screenshot',
    })
    const clickDescriptor = buildToolDescriptor(click, 'default')
    expect(buildToolDescriptor(click, 'preset')).toMatchObject({
      execution: 'gateway',
      remoteCallable: false,
      gateway: 'desktop',
      gatewayAction: 'desktop_click',
    })
    expect(buildToolDescriptor({ name: 'raw_gateway', gateway: 'desktop' }, 'default')).toMatchObject({
      execution: 'gateway',
      remoteCallable: false,
      gateway: 'desktop',
    })
    expect(
      buildToolDescriptor({ name: 'bound_gateway', host: 'bound', gateway: 'desktop', gatewayAction: 'x' }, 'default'),
    ).toMatchObject({ execution: 'bound', remoteCallable: false })
    expect(buildToolDescriptor({ name: 'bad_gateway', gateway: 'Bad Family' }, 'default')).toMatchObject({
      execution: 'fork-required',
      remoteCallable: false,
    })

    const gatewayCatalog = catalog([screenshotDescriptor, clickDescriptor])
    expect(parseNodeToolCatalog(gatewayCatalog, 'node-a')).toEqual(gatewayCatalog)
    expect(
      parseNodeToolCatalog({ ...gatewayCatalog, entries: [{ ...screenshotDescriptor, gateway: 'Bad' }] }),
    ).toBeUndefined()
    expect(
      parseNodeToolCatalog({
        ...gatewayCatalog,
        entries: [{ ...screenshotDescriptor, execution: 'proxy', gatewayAction: 'screenshot' }],
      }),
    ).toBeUndefined()
    expect(
      parseNodeToolCatalog({ ...gatewayCatalog, entries: [{ ...screenshotDescriptor, gatewayAction: 'Bad' }] }),
    ).toBeUndefined()
    expect(catalogDigestInput([screenshotDescriptor])).not.toBe(
      catalogDigestInput([{ ...screenshotDescriptor, gatewayAction: 'click' }]),
    )

    const brief = briefToolCatalog(gatewayCatalog)
    expect(brief.tools[0]).toMatchObject({ gateway: 'desktop', gatewayAction: 'screenshot' })
    expect(brief.hint).toContain('dev_kit_node_gateway')
    const context = renderNodeCapabilityContext({
      nodeId: 'node-a',
      nodeName: 'Mac',
      transport: 'lan',
      workspaceLinked: true,
      catalog: gatewayCatalog,
      catalogStatus: 'ready',
    })
    expect(context).toContain('gateway 2')
    expect(context).toContain('gateway:desktop/screenshot')
    expect(context).toContain('gateway:desktop/desktop_click')
    expect(context).toContain('dev_kit_node_gateway')
  })

  it('parses strict catalog summaries and catalogs', () => {
    const valid = catalog([buildToolDescriptor(entry('cua'), 'default')])
    expect(
      parseNodeCatalogSummary({ version: 'v1', scope: 'default', toolCount: 1, tags: ['a'], updatedAt: 1 }),
    ).toEqual({ version: 'v1', scope: 'default', toolCount: 1, tags: ['a'], updatedAt: 1 })
    expect(parseNodeCatalogSummary(null)).toBeUndefined()
    expect(
      parseNodeCatalogSummary({ version: '', scope: 'default', toolCount: 1, tags: [], updatedAt: 1 }),
    ).toBeUndefined()
    expect(parseNodeCatalogSummary({ version: 'v', scope: '', toolCount: 1, tags: [], updatedAt: 1 })).toBeUndefined()
    expect(
      parseNodeCatalogSummary({ version: 'v', scope: 'default', toolCount: -1, tags: [], updatedAt: 1 }),
    ).toBeUndefined()
    expect(
      parseNodeCatalogSummary({ version: 'v', scope: 'default', toolCount: 1, tags: [1], updatedAt: 1 }),
    ).toBeUndefined()
    expect(
      parseNodeCatalogSummary({ version: 'v', scope: 'default', toolCount: 1, tags: [], updatedAt: NaN }),
    ).toBeUndefined()

    expect(parseNodeToolCatalog(valid, 'node-a', 8)).toEqual(valid)
    expect(parseNodeToolCatalog(valid, 'node-b')).toBeUndefined()
    expect(parseNodeToolCatalog({ ...valid, schemaVersion: 5 })).toBeUndefined()
    expect(parseNodeToolCatalog({ ...valid, scope: '' })).toBeUndefined()
    expect(parseNodeToolCatalog({ ...valid, entries: [{ ...valid.entries[0], scope: 'other' }] })).toBeUndefined()
    expect(parseNodeToolCatalog({ ...valid, entries: [{ ...valid.entries[0], execution: 'magic' }] })).toBeUndefined()
    expect(parseNodeToolCatalog({ ...valid, entries: [{ ...valid.entries[0], gateway: 'desktop' }] })).toBeUndefined()
    expect(parseNodeToolCatalog({ ...valid, entries: [{ ...valid.entries[0], execution: 'gateway' }] })).toBeUndefined()
    expect(parseNodeToolCatalog({ ...valid, summary: { ...valid.summary, total: 2 } })).toBeUndefined()
    expect(parseNodeToolCatalog({ ...valid, summary: { ...valid.summary, byExecution: {} } })).toBeUndefined()
    expect(parseNodeToolCatalog('nope')).toBeUndefined()
  })
})
