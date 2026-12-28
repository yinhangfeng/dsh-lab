#!/usr/bin/env node
/**
 * Write (or check) `src/host-rows.generated.ts` from the vendored Host preset snapshots.
 *
 * Usage: node scripts/generate-host-rows.mjs [--check]
 *   --check exits non-zero when the generated file is stale, so CI catches a snapshot that was
 *   updated without regenerating.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { render } from './host-rows.mjs'

const target = join(import.meta.dirname, '..', 'src', 'host-rows.generated.ts')
const source = render()
const check = process.argv.includes('--check')
const current = (() => {
  try {
    return readFileSync(target, 'utf8')
  } catch {
    return ''
  }
})()

if (current === source) {
  console.log('host-rows.generated.ts is up to date')
  process.exit(0)
}
if (check) {
  console.error('host-rows.generated.ts is stale: run `pnpm gen:host-rows`')
  process.exit(1)
}
writeFileSync(target, source)
console.log(`wrote ${target}`)
