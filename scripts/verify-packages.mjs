import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkPackage } from './package-check.mjs'

/**
 * Publishable workspace packages. `scripts/tests/package-coverage.test.ts`
 * asserts this list matches the workspace, so a new package cannot be added
 * without also passing the static gate.
 */
export const PUBLISHED_PACKAGES = ['packages/development/dsh-dev-kit/', 'packages/development/dsh-preset-manager/']

for (const relative of PUBLISHED_PACKAGES) {
  const packageDir = fileURLToPath(new URL(`../${relative}`, import.meta.url))
  await checkPackage(packageDir)
  if (relative === 'packages/development/dsh-dev-kit/') {
    const manifest = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'))
    const built = await import(pathToFileURL(join(packageDir, 'lib/index.js')).href)
    if (built.NETWORK_PLUGIN_VERSION !== manifest.version)
      throw new Error(
        `Built Dev Kit plugin version mismatch: expected ${String(manifest.version)}, got ${String(built.NETWORK_PLUGIN_VERSION)}`,
      )
  }
}
console.log(
  'Static package exports, required peers, resources, safe patch and built Dev Kit version: PASS (runtime loading is separate)',
)

/** Every non-private workspace package directory, in the same relative form as the list above. */
export async function workspacePackages(root = fileURLToPath(new URL('..', import.meta.url))) {
  const found = []
  for (const domain of await readdir(join(root, 'packages'), { withFileTypes: true })) {
    if (!domain.isDirectory()) continue
    for (const item of await readdir(join(root, 'packages', domain.name), { withFileTypes: true })) {
      if (!item.isDirectory()) continue
      const relative = `packages/${domain.name}/${item.name}/`
      const manifest = JSON.parse(await readFile(join(root, relative, 'package.json'), 'utf8'))
      if (manifest.private !== true) found.push(relative)
    }
  }
  return found.sort()
}
