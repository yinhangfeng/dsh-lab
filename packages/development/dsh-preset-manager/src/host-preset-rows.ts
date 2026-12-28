import type { HostGeneration } from './host-generation.js'
import { HOST_PRESET_ROWS, HOST_ROW_ALLOWLIST } from './host-rows.generated.js'
import type { HostRowSpec } from './host-rows.generated.js'
import type { Toolset } from './toolsets.js'

/**
 * The rows the Host's own preset of this generation and toolset mounts, in its order.
 *
 * The data comes from the vendored snapshots in `host-presets/` through
 * `scripts/generate-host-rows.mjs`; nothing here is hand maintained. A Host release that adds,
 * drops or renames a row is one `pnpm gen:host-rows` away, and `pnpm gen:host-rows --check` fails
 * when a snapshot changed without the regenerated table landing with it.
 */
export function hostRows(generation: HostGeneration, toolset: Toolset): readonly HostRowSpec[] {
  return HOST_PRESET_ROWS[generation][toolset]
}

/** Host-owned rows a stored definition may carry, with the config keys each one allows. */
export { HOST_ROW_ALLOWLIST }
export type { HostGroupRow, HostLeafRow, HostRowSpec } from './host-rows.generated.js'
