import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The vendored shell is a copy of the official sidebar at one exact version. A DSH
 * upgrade silently changes that package underneath us, so this test fails first and
 * points at the sync procedure instead of letting the copy drift unnoticed.
 *
 * When it fails, run the procedure — do not update this constant to make it pass:
 * packages/development/dsh-dev-kit/docs/sidebar-shell-sync.md
 */
const BASELINE = '0.3.0-rc.1'
const PACKAGE = '@deepseek-ai/dsh-client-ui-sidebar'
const SYNC_DOC = 'packages/development/dsh-dev-kit/docs/sidebar-shell-sync.md'

const requireFromPackage = createRequire(join(import.meta.dirname, '../../package.json'))

function installedVersion(): string {
  const root = dirname(requireFromPackage.resolve(`${PACKAGE}/package.json`))
  return (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version
}

describe('vendored sidebar shell baseline', () => {
  it(`is adapted from ${PACKAGE}@${BASELINE}`, () => {
    expect(
      installedVersion(),
      `The installed ${PACKAGE} moved. Port the upstream delta onto src/client/sidebar-shell/, ` +
        `then update BASELINE, engines.dsh and the peer versions together. Procedure: ${SYNC_DOC}`,
    ).toBe(BASELINE)
  })

  it('declares the same baseline in the manifest it ships', () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8')) as {
      engines?: { dsh?: string }
      devDependencies?: Record<string, string>
    }
    // `engines.dsh` is a range once a second Host line is supported, so it has to admit the
    // baseline rather than equal it. The vendored copy still tracks one exact upstream version.
    // Exact item match, not a substring: `0.3.0-rc.10` must not satisfy a `0.3.0-rc.1` baseline.
    const declared = (manifest.engines?.dsh ?? '').split('||').map((range) => range.trim())
    expect(declared).toContain(BASELINE)
    expect(manifest.devDependencies?.[PACKAGE]).toBe(BASELINE)
  })
})
