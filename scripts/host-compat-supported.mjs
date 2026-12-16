#!/usr/bin/env node
/**
 * The one place that answers "which DSH versions does this repository qualify?".
 *
 * `host-compat.json` is the committed record the detection script reads, and the
 * packaging gates compare against. Keeping a second copy of the list in the
 * verifier, its tests and the package rules meant a new Host could pass detection
 * and then fail the gates with "only the old versions are permitted" — a false
 * incompatibility. Everything imports this module instead.
 *
 * The shape is validated here rather than at each use: `Array.prototype.includes`
 * on a string silently degrades to substring matching, which would admit a Host
 * version the record never named.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** Exact DSH versions this repository claims to support, oldest first. */
export const HOST_VERSIONS = Object.freeze(readSupported())

/**
 * Read and validate the committed record.
 * @returns The supported versions.
 * @throws When the file is missing or its `supported` field is not a list of versions.
 */
function readSupported() {
  const path = fileURLToPath(new URL('../host-compat.json', import.meta.url))
  let body
  try {
    body = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(
      `host-compat.json is missing or not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const list = body?.supported
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('host-compat.json must declare "supported" as a non-empty array of exact versions')
  }
  const invalid = list.filter((entry) => typeof entry !== 'string' || entry.trim() === '')
  if (invalid.length > 0) {
    throw new Error(`host-compat.json has unsupported entries in "supported": ${JSON.stringify(invalid)}`)
  }
  return list.map((entry) => entry.trim())
}
