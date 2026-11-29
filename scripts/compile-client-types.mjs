import { access, readdir, readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const tsc = resolve(dirname(require.resolve('typescript/package.json')), 'bin/tsc')
/** Compile public Client contracts before the local packages that consume them. */
export function clientDeclarationOrder(packages) {
  const byName = new Map(packages.map((entry) => [entry.manifest.name, entry]))
  if (byName.size !== packages.length) throw new Error('Duplicate Client package name')
  const complete = new Set()
  const visiting = new Set()
  const ordered = []
  const visit = (entry) => {
    const name = entry.manifest.name
    if (complete.has(name)) return
    if (visiting.has(name)) throw new Error(`Client declaration dependency cycle: ${name}`)
    visiting.add(name)
    const dependencies = Object.keys({
      ...entry.manifest.dependencies,
      ...entry.manifest.peerDependencies,
      ...entry.manifest.devDependencies,
    }).sort()
    for (const dependency of dependencies) {
      const provider = byName.get(dependency)
      if (provider) visit(provider)
    }
    visiting.delete(name)
    complete.add(name)
    ordered.push(entry)
  }
  for (const entry of [...packages].sort((a, b) => a.manifest.name.localeCompare(b.manifest.name))) visit(entry)
  return ordered
}

// Browser declarations form their own program: importing Host and Client Context
// augmentations together destroys the public service identities on both faces.
export async function compileClientTypes() {
  const packages = []
  for (const domain of await readdir('packages', { withFileTypes: true })) {
    if (!domain.isDirectory()) continue
    for (const item of await readdir(`packages/${domain.name}`, { withFileTypes: true })) {
      if (!item.isDirectory()) continue
      const root = `packages/${domain.name}/${item.name}`
      const manifest = JSON.parse(await readFile(`${root}/package.json`, 'utf8'))
      if (!manifest.dsh?.client) continue
      const config = `${root}/tsconfig.client.json`
      try {
        await access(config)
      } catch (error) {
        if (error.code === 'ENOENT') continue
        throw error
      }
      packages.push({ manifest, config })
    }
  }
  for (const { manifest, config } of clientDeclarationOrder(packages)) {
    const result = spawnSync(process.execPath, [tsc, '-p', config], { stdio: 'inherit', shell: false })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`Client declaration build failed: ${manifest.name}`)
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await compileClientTypes()
