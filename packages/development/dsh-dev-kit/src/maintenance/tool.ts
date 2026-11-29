import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { MaintenanceStatus } from './service.js'

export const MAINTENANCE_TOOL = 'dev_kit_maintenance_status'

/**
 * Model-facing read-only status. This is the cheap way to confirm the ladder classified
 * this Host correctly before a maintenance window opens; it never restarts anything.
 */
export function registerMaintenanceTool(ctx: Context, read: () => Promise<MaintenanceStatus>): void {
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: MAINTENANCE_TOOL,
          description:
            'Report Dev Kit idle-restart maintenance state: launch topology, whether the Host is idle inside the configured window, the restart action it would take, and the last restart record. Read-only.',
          parameters: {},
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: { status: { type: 'string', required: true, description: 'JSON status snapshot.' } },
            },
            render: (_args, value) => [{ type: 'text', text: value.status }],
          },
          execute: async () => ({ status: JSON.stringify(await read(), null, 2) }),
        }),
      ),
    'dev-kit: maintenance status tool',
  )
}
