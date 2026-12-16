import { mkdir, readdir, readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { verifyPacked } from './verify-packed.mjs'
// A Host-compatibility run packs the same package version twice across two DSH versions, so it
// points this at a per-target directory instead of overwriting the tarball another instance has
// installed. The release pipeline leaves it unset and reads `artifacts/` as before.
const destination = resolve(process.env.DSH_PACK_DESTINATION ?? 'artifacts')
await mkdir(destination, { recursive: true })
for (const domain of await readdir('packages', { withFileTypes: true })) {
  if (!domain.isDirectory()) continue
  for (const item of await readdir(`packages/${domain.name}`, { withFileTypes: true })) {
    if (!item.isDirectory()) continue
    const directory = `packages/${domain.name}/${item.name}`
    const manifest = JSON.parse(await readFile(`${directory}/package.json`, 'utf8'))
    if (manifest.private) continue
    const result = spawnSync(
      process.execPath,
      ['node_modules/pnpm/bin/pnpm.mjs', '--dir', directory, 'pack', '--pack-destination', destination],
      { stdio: 'inherit', shell: false },
    )
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`Package pack failed: ${manifest.name}`)
    const basename = `${manifest.name.replace(/^@/, '').replace(/\//g, '-')}-${manifest.version}.tgz`
    await verifyPacked(resolve(destination, basename))
  }
}
