import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..')

/**
 * The Agent file tree vendors better-sidebar's explorer, and its whole
 * maintenance story rests on one invariant: the copy is exactly "upstream +
 * our recorded exact patches". A hand edit breaks that quietly — the tree still
 * compiles, it just stops tracking upstream — so the check runs here, in the
 * gate, rather than only when someone remembers to run the script.
 */
describe('vendored better-sidebar tree', () => {
  it('matches the pinned upstream version plus the recorded patches', () => {
    const result = spawnSync(process.execPath, [join(repoRoot, 'scripts/sync-better-sidebar-tree.mjs'), '--check'], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
    expect(result.stderr.trim()).toBe('')
    expect(result.status, result.stderr || result.stdout).toBe(0)
  })

  it('names the upstream commit the pinned version came from', async () => {
    const { readFile } = await import('node:fs/promises')
    const pin = JSON.parse(await readFile(join(repoRoot, 'packages/development/dsh-dev-kit/package.json'), 'utf8'))
      .devDependencies['dsh-better-sidebar']
    const script = await readFile(join(repoRoot, 'scripts/sync-better-sidebar-tree.mjs'), 'utf8')
    // The published package has no `gitHead`, so the version alone cannot be traced to a
    // commit. Bumping the pin without resolving and recording the new tag loses provenance
    // for good — fail here instead of discovering it years later.
    expect(script, `record the commit for ${String(pin)} in UPSTREAM_COMMITS`).toContain(`'${String(pin)}':`)
    const vendored = await readFile(
      join(repoRoot, 'packages/development/dsh-dev-kit/src/client/tree/upstream/client/explorer/file-tree.tsx'),
      'utf8',
    )
    expect(vendored).toMatch(
      /^\/\/ @ts-nocheck — vendored from dsh-better-sidebar \S+ \(src\/\S+\)\n\/\/ at commit [0-9a-f]{40} \(tag v/,
    )
  })

  it('keeps filter, metadata and the optional read-only picker as recorded divergences', async () => {
    const { readFile } = await import('node:fs/promises')
    const forked = await readFile(
      join(repoRoot, 'packages/development/dsh-dev-kit/src/client/tree/upstream/client/explorer/file-tree.tsx'),
      'utf8',
    )
    // Three hunks: the prop, its destructuring, and the place it is applied.
    expect(forked.match(/dsh-lab:begin filter-prop/g)).toHaveLength(1)
    expect(forked.match(/dsh-lab:filter-destructure/g)).toHaveLength(1)
    expect(forked.match(/dsh-lab:begin filter-apply/g)).toHaveLength(1)
    expect(forked).toContain('filter ? entries.filter((entry) => filter(entry.path, entry.isDir))')
    expect(forked).toContain('[data, sort, filter, directoryPicker !== undefined]')
    expect(forked).toContain('rowMeta?.(entry.path, true, chain.map(link => link.path))')
    expect(forked).toContain('picker.onSelect(target) // dsh-lab:directory-choice-deepest')
    expect(forked).toContain('if (!mountedRef.current) return // never self-heal a disposed tree')
    expect(forked).toContain('onDrop={directoryPicker ? blockPickerDrop : handleBodyDrop}')
    expect(forked).toContain('!directoryPicker && selected.size > 0')
    expect(forked).toContain('!directoryPicker && entry.compact === true')
    expect(forked).toContain('dsh-lab:picker-every-directory')
    expect(forked.match(/dsh-lab:picker-no-mutation/g)).toHaveLength(5)
    const panel = await readFile(
      join(repoRoot, 'packages/development/dsh-dev-kit/src/client/tree/upstream/client/explorer/tree-panel.tsx'),
      'utf8',
    )
    expect(panel).toContain('dsh-lab:directory-picker-pass')
    expect(panel).toContain('(!directoryPicker || dirHits.has(rel))')
    expect(panel).toContain('!directoryPicker && <>')
    expect(panel).toContain(
      "directoryPicker ? { paddingInline: 0, paddingBlockStart: 0, flexWrap: 'wrap' } : undefined",
    )
    expect(panel).toContain(
      "directoryPicker ? { flexBasis: '100%', width: '100%', boxSizing: 'border-box' } : undefined",
    )
    expect(forked).toContain('style={directoryPicker ? { paddingInline: 0 } : undefined}')
    expect(panel).toContain('style={directoryPicker ? { paddingInline: 0 } : undefined}')
  })
})
