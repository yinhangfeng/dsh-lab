import { build } from 'tsdown'
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

/** A release build ships no source maps; maps and their references from an earlier build must go. */
const release = process.env.DSH_LAB_RELEASE === '1'

/**
 * Drop `lib/**` maps written by this build's toolchain or left by a readable build.
 *
 * `tsdown` already skips maps in a release build, but `tsc -b` emits them independently, and a
 * previous readable build in the same checkout leaves its own. The trailing reference comment is
 * removed with the file so the artifact carries no dangling `sourceMappingURL`.
 */
async function stripSourceMaps(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      await stripSourceMaps(path)
      continue
    }
    if (entry.name.endsWith('.map')) {
      await rm(path)
      continue
    }
    if (!entry.name.endsWith('.js') && !entry.name.endsWith('.d.ts')) continue
    const text = await readFile(path, 'utf8')
    if (!text.includes('sourceMappingURL=')) continue
    await writeFile(path, text.replace(/^\/\/# sourceMappingURL=.*\n?/gmu, ''))
  }
}

// Every plugin owns its config; serial builds avoid cleaning/clobbering another face's outputs.
for (const domain of await readdir('packages', { withFileTypes: true })) {
  if (!domain.isDirectory()) continue
  for (const directory of await readdir(`packages/${domain.name}`, { withFileTypes: true })) {
    if (!directory.isDirectory()) continue
    const root = `packages/${domain.name}/${directory.name}`
    const manifest = JSON.parse(await readFile(`${root}/package.json`, 'utf8'))
    if (!manifest.dsh?.bundle) continue
    const configs = (await import(`${new URL(`../${root}/tsdown.config.ts`, import.meta.url)}`)).default
    for (const config of configs) await build({ ...config, config: false, cwd: resolve(root) })
    if (release) {
      await stripSourceMaps(resolve(root, 'lib'))
      // `tsc -b` is incremental: without this, a later readable build sees an up-to-date project
      // and never re-emits the declaration maps this step deleted.
      await rm(resolve(root, 'tsconfig.tsbuildinfo'), { force: true })
    }
  }
}
