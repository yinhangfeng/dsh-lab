import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAINTENANCE_TOOL, registerMaintenanceTool } from '../../src/maintenance/tool.js'
import type { MaintenanceStatus } from '../../src/maintenance/service.js'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

const status: MaintenanceStatus = {
  schemaVersion: 1,
  enabled: false,
  dryRun: true,
  method: 'auto',
  configError: null,
  timing: 'daily 02:00',
  windowMinutes: 120,
  window: { open: false, occurrenceId: null, closesInMs: null },
  topology: null,
  wouldRestartVia: null,
  idle: null,
  state: { idleSince: null, lastRestartAt: null, pendingPlanId: null },
  lastCheckAt: null,
  nextCheckAt: null,
  lastDecision: null,
  lastRestart: null,
  drain: { drained: true, reasons: [] },
  wait: null,
}

describe('maintenance status tool', () => {
  it('registers one read-only tool that renders the snapshot', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    ctx.provide('tools')
    const register = vi.fn((_definition: unknown) => () => {})
    ctx.set('tools', { register })
    registerMaintenanceTool(ctx, async () => status)

    expect(register).toHaveBeenCalledTimes(1)
    const definition = register.mock.calls[0]?.[0] as unknown as {
      name: string
      parameters: unknown
      execute: (args: unknown, exec: unknown) => Promise<{ status: string }>
      output: { render: (args: unknown, value: { status: string }) => { type: string; text: string }[] }
    }
    expect(definition.name).toBe(MAINTENANCE_TOOL)
    expect(definition.parameters).toEqual({ type: 'object', properties: {} })

    const value = await definition.execute({}, {})
    expect(JSON.parse(value.status)).toEqual(status)
    expect(definition.output.render({}, value)).toEqual([{ type: 'text', text: value.status }])
  })
})
