#!/usr/bin/env node
/**
 * Report how far the vendored sidebar shell has drifted from the installed upstream
 * package, and optionally dump the upstream copies for diffing.
 *
 * The shell is a controlled adaptation of `@deepseek-ai/dsh-client-ui-sidebar`; a DSH
 * upgrade is a manual sync. This script only makes the delta visible — it never edits
 * the vendored copy. Procedure: packages/development/dsh-dev-kit/docs/sidebar-shell-sync.md
 */
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const upstreamPackage = '@deepseek-ai/dsh-client-ui-sidebar'
const ours = 'packages/development/dsh-dev-kit/src/client/sidebar-shell'
// The peer is a devDependency of the plugin, so it is installed beside it rather than
// at the workspace root.
const requireFromPackage = createRequire(join(root, 'packages/development/dsh-dev-kit/package.json'))

/** Vendored file → its upstream counterpart. Files with no upstream twin are DevKit-owned. */
const VENDORED = {
  'index.ts': 'src/client/index.ts',
  'SidebarRoot.tsx': 'src/client/SidebarRoot.tsx',
  'SidebarRoot.module.css': 'src/client/SidebarRoot.module.css',
  'HeaderLeadingControls.tsx': 'src/client/HeaderLeadingControls.tsx',
  'HeaderLeadingControls.module.css': 'src/client/HeaderLeadingControls.module.css',
  'PanelIcon.tsx': 'src/client/PanelIcon.tsx',
  'panel-pins.ts': 'src/client/panel-pins.ts',
  'scroll-handoff.ts': 'src/client/scroll-handoff.ts',
  'locales.ts': 'src/client/locales.ts',
}
/** DevKit-owned: no upstream counterpart to diff against. */
const OWNED = [
  'BrowserViewsFrame.tsx',
  'BrowserViewsFrame.module.css',
  'view-model.ts',
  'snapshot.ts',
  'scroller-broker.ts',
  'contract/slots.ts',
  'contract/views.ts',
]

const write = process.argv.includes('--write')
const upstreamRoot = dirname(requireFromPackage.resolve(`${upstreamPackage}/package.json`))
if (!existsSync(join(upstreamRoot, 'src'))) {
  console.error(`${upstreamPackage} has no shipped source at ${upstreamRoot}; install dependencies first`)
  process.exit(1)
}
const version = JSON.parse(await readFile(join(upstreamRoot, 'package.json'), 'utf8')).version
console.log(`upstream ${upstreamPackage}@${version}`)
console.log(`vendored ${ours}/\n`)

const dumpDir = join(root, 'artifacts/sidebar-shell-upstream')
let drifted = 0
for (const [file, source] of Object.entries(VENDORED)) {
  const local = await readFile(join(root, ours, file), 'utf8').catch(() => undefined)
  const remote = await readFile(join(upstreamRoot, source), 'utf8').catch(() => undefined)
  if (local === undefined) {
    console.log(`  missing   ${file} (expected at ${ours}/${file})`)
    drifted++
    continue
  }
  if (remote === undefined) {
    console.log(`  gone      ${file} — upstream no longer ships ${source}`)
    drifted++
    continue
  }
  if (local === remote) {
    console.log(`  identical ${file}`)
    continue
  }
  drifted++
  const delta = local.split('\n').length - remote.split('\n').length
  console.log(`  adapted   ${file}  (ours ${delta >= 0 ? '+' : ''}${delta} lines vs upstream ${source})`)
  if (write) {
    await mkdir(join(dumpDir, dirname(file)), { recursive: true })
    await copyFile(join(upstreamRoot, source), join(dumpDir, file))
  }
}

console.log(`\n${Object.keys(VENDORED).length - drifted} identical, ${drifted} adapted or missing`)
console.log(`DevKit-owned, no upstream twin: ${OWNED.join(', ')}`)
if (write) {
  console.log(`\nupstream copies written to ${relative(root, dumpDir)}/`)
  console.log(`diff -u ${relative(root, dumpDir)}/SidebarRoot.tsx ${ours}/SidebarRoot.tsx`)
} else {
  console.log('\nrun with --write to dump upstream copies for diffing')
}
console.log('\nThis report is information, not a gate. A DSH upgrade is a manual sync:')
console.log('packages/development/dsh-dev-kit/docs/sidebar-shell-sync.md')
