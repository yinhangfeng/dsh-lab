/**
 * Preview entry, replacing `apps/web/src/preview.ts` in the harness checkout.
 *
 * Beyond the stock Worker handshake it seeds the client module table with the
 * libraries this page bundles itself. Host client packages import their UI
 * primitives through the module table (`require("<pkg>/client")`), and a
 * plugin that lives in the VFS image — Dev Kit — expects the same table to
 * serve them. Without the seed the plugin aborts the whole boot with
 * "missed the module table".
 */
import DshWorker from '@deepseek-ai/dsh-experimental-webworker-runtime/worker?worker'
import {
  chooseWorkerHostSource,
  connectWorkerHost,
  IMAGE_FILE_NAME,
} from '@deepseek-ai/dsh-experimental-webworker-runtime/client'
import * as uiPrimitives from '@deepseek-ai/dsh-client-ui-primitives'
import * as uiSlots from '@deepseek-ai/dsh-client-ui-slots'

interface ModuleLoaderFacade {
  mode: string
  load(registration: { id: string; factory: () => unknown }): void
}

/** Libraries the page bundles itself but a VFS plugin may still `require`. */
const PAGE_MODULES: Record<string, () => unknown> = {
  '@deepseek-ai/dsh-client-ui-primitives': () => uiPrimitives,
  '@deepseek-ai/dsh-client-ui-slots': () => uiSlots,
}

let seeded = false
const seedPageModules = (loader: ModuleLoaderFacade | undefined): void => {
  // `queue` mode only appends; the module system drains the queue once it is
  // built, so the registrations must land before that `create` call.
  if (seeded || loader === undefined || loader.mode !== 'queue') return
  seeded = true
  for (const [id, factory] of Object.entries(PAGE_MODULES)) loader.load({ id, factory })
}

const installed = (globalThis as { __ModuleLoader__?: ModuleLoaderFacade }).__ModuleLoader__
if (installed !== undefined) seedPageModules(installed)
else {
  // The bootstrap facade is installed by an injected head script that runs
  // after this module loads; catch the assignment instead of racing it.
  Object.defineProperty(globalThis, '__ModuleLoader__', {
    configurable: true,
    get() {
      return undefined
    },
    set(value: ModuleLoaderFacade) {
      Object.defineProperty(globalThis, '__ModuleLoader__', { configurable: true, writable: true, value })
      seedPageModules(value)
    },
  })
}

const image = `preview/${IMAGE_FILE_NAME}`
const source = await chooseWorkerHostSource({ image })
await connectWorkerHost(new DshWorker({ name: 'dsh-host' }), { image, overlays: source.overlays })
