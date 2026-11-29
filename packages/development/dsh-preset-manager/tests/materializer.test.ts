import type { GitEntry, ReadBlob, SkillRoute } from '../src/types.js'
import assert from 'node:assert/strict'
import { lstat, mkdir, readFile, readdir, symlink } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vitest'
import { parseGitTree, prepareSkills, writeMaterialized, parseSkill } from '../src/skill-materializer.js'
import { cacheFixture, skillText } from './helpers/cache-fixture.js'
const manifestPath = 'dsh/skills.json'
function fixtureEntries({
  manifest = [{ name: 'sample', source: 'skills/sample' }],
  extra = {},
}: { manifest?: SkillRoute[]; extra?: Record<string, string> } = {}) {
  return new Map<string, GitEntry>(
    Object.entries({
      [manifestPath]: JSON.stringify({ schemaVersion: 1, skills: manifest }),
      'skills/sample/SKILL.md': skillText(),
      'skills/sample/scripts/run.js': 'module.exports = 42;\n',
      'skills/sample/vendor/parser.js': 'module.exports = {};\n',
      'skills/sample/tests/test.py': 'test\n',
      'skills/sample/__pycache__/x.pyc': 'cache\n',
      ...extra,
    }).map(([relative, bytes]) => [relative, { type: 'blob', mode: '100644', bytes: Buffer.from(bytes) }]),
  )
}
const prepare = (entries: Map<string, GitEntry>, options: Omit<Parameters<typeof prepareSkills>[0], 'entries'> = {}) =>
  prepareSkills({ entries, selectedSkills: ['sample'], ...options })

test('DSH overrides, fallback and DSH-only bundles expose one unprefixed catalog name without merging', async () => {
  const entries = fixtureEntries({
    extra: {
      'dsh/skills/sample/SKILL.md': skillText('sample', 'DSH body'),
      'dsh/skills/sample/scripts/ordinary.py': 'import sys\nsys.dont_write_bytecode = True\n',
      'skills/fallback/SKILL.md': skillText('fallback'),
      'dsh/skills/only/SKILL.md': skillText('only'),
    },
  })
  entries.delete(manifestPath)
  const discovered = await prepareSkills({ entries })
  assert.equal(discovered.skills.length, 0)
  assert.deepEqual(
    discovered.available.map(({ name }) => name),
    ['fallback', 'only', 'sample'],
  )
  const prepared = await prepareSkills({ entries, selectedSkills: ['sample', 'fallback', 'only'] })
  assert.deepEqual(
    prepared.skills.map(({ name, source }) => [name, source]),
    [
      ['fallback', 'skills/fallback'],
      ['only', 'dsh/skills/only'],
      ['sample', 'dsh/skills/sample'],
    ],
  )
  assert.match(prepared.files.get('skills/sample/SKILL.md')!.bytes.toString(), /DSH body/)
  assert.equal(
    prepared.files.get('skills/sample/scripts/ordinary.py')!.bytes.toString(),
    'import sys\nsys.dont_write_bytecode = True\n',
  )
  assert.ok(!prepared.files.has('skills/sample/vendor/parser.js'))
})

test('invalid DSH overrides never fall back, including missing metadata, root links and submodules', async () => {
  for (const bad of ['missing', 'name', 'utf8', 'symlink', 'submodule', 'ancestor']) {
    const entries = fixtureEntries()
    entries.set('dsh/skills/sample/README.md', { mode: '100644', type: 'blob', bytes: Buffer.from('present') })
    if (bad === 'name')
      entries.set('dsh/skills/sample/SKILL.md', { mode: '100644', bytes: Buffer.from(skillText('other')) })
    if (bad === 'utf8') entries.set('dsh/skills/sample/SKILL.md', { mode: '100644', bytes: Buffer.from([0xff]) })
    if (bad === 'symlink' || bad === 'submodule')
      entries.set('dsh/skills/sample', {
        mode: bad === 'symlink' ? '120000' : '160000',
        type: bad === 'symlink' ? 'blob' : 'commit',
      })
    if (bad === 'ancestor') entries.set('dsh/skills', { mode: '120000', type: 'blob' })
    const discovered = await prepareSkills({ entries })
    assert.equal(discovered.available.find(({ name }) => name === 'sample')!.valid, false, bad)
    assert.equal(discovered.available.find(({ name }) => name === 'sample')!.source, 'dsh/skills/sample', bad)
    await assert.rejects(prepareSkills({ entries, selectedSkills: ['sample'] }), /Selected skills invalid/, bad)
  }
})

test('source choice changes hashes even when runtime bytes are identical; explicit routes cannot bypass DSH', async () => {
  const entries = fixtureEntries({
    manifest: [{ name: 'sample', source: 'catalog/sample' }],
    extra: {
      'catalog/sample/SKILL.md': skillText(),
      'dsh/skills/sample/SKILL.md': skillText(),
    },
  })
  const dsh = await prepareSkills({ entries, manifestPath, selectedSkills: ['sample'] })
  assert.equal(dsh.skills[0]!.source, 'dsh/skills/sample')
  entries.delete('dsh/skills/sample/SKILL.md')
  const explicit = await prepareSkills({ entries, manifestPath, selectedSkills: ['sample'] })
  assert.equal(explicit.skills[0]!.source, 'catalog/sample')
  assert.notEqual(dsh.skills[0]!.hash, explicit.skills[0]!.hash)
  assert.notEqual(dsh.skills[0]!.sourceHash, explicit.skills[0]!.sourceHash)
  entries.delete('catalog/sample/SKILL.md')
  const invalid = await prepareSkills({ entries, manifestPath })
  assert.equal(invalid.available[0]!.valid, false)
})

test('cancellation during metadata reads propagates rather than becoming an invalid candidate', async () => {
  const entries = fixtureEntries()
  for (const entry of entries.values()) delete entry.bytes
  const controller = new AbortController()
  const reason = new Error('cancel metadata')
  await assert.rejects(
    prepareSkills({
      entries,
      signal: controller.signal,
      readBlob: async () => {
        controller.abort(reason)
        throw reason
      },
    }),
    (error) => error === reason,
  )
})

test('source Python remains byte-identical without injecting package guards', async () => {
  const entries = fixtureEntries({ extra: { 'skills/sample/scripts/ordinary.py': 'import sibling\n' } })
  assert.equal(
    (await prepare(entries)).files.get('skills/sample/scripts/ordinary.py')!.bytes.toString(),
    'import sibling\n',
  )
})

test('pure materializer preserves unchanged runtime resources and full source provenance', async () => {
  const entries = fixtureEntries()
  const original = Buffer.from(entries.get('skills/sample/SKILL.md')!.bytes!)
  const prepared = await prepare(entries)
  assert.deepEqual(entries.get('skills/sample/SKILL.md')!.bytes!, original)
  assert.match(prepared.files.get('skills/sample/SKILL.md')!.bytes!.toString(), /Original/)
  assert.ok(prepared.files.has('skills/sample/vendor/parser.js'))
  assert.ok(!prepared.files.has('skills/sample/tests/test.py'))
  assert.ok(!prepared.files.has('skills/sample/__pycache__/x.pyc'))
  assert.deepEqual(JSON.parse(prepared.files.get('skills/package.json')!.bytes.toString()), { type: 'commonjs' })
  assert.equal(prepared.skills[0]!.hash.length, 64)
  assert.ok(prepared.skills[0]!.sourceFiles.some((record) => record.path === 'tests/test.py'))
  const hash = prepared.skills[0]!.hash
  entries.get('skills/sample/vendor/parser.js')!.bytes! = Buffer.from('module.exports = { changed: true };')
  assert.notEqual((await prepare(entries)).skills[0]!.hash, hash)
})

test('optional explicit path declarations discover but never select; standard directories need no manifest', async () => {
  const entries = fixtureEntries({
    manifest: [
      { name: 'sample', source: 'skills/sample' },
      { name: 'routed', source: 'catalog/routed' },
      { name: 'workspace-execution', source: '../untrusted' },
    ],
    extra: {
      'catalog/routed/SKILL.md': skillText('routed'),
      'skills/optional/SKILL.md': skillText('optional'),
      'skills/nested/deep/SKILL.md': skillText('deep'),
    },
  })
  const repository = await prepareSkills({ entries, manifestPath })
  assert.equal(repository.skills.length, 0)
  const empty = await prepare(entries, { manifestPath, selectionMode: 'custom', selectedSkills: [] })
  assert.equal(empty.skills.length, 0)
  assert.deepEqual(
    empty.available.map((skill) => skill.name),
    ['nested', 'optional', 'routed', 'sample', 'workspace-execution'],
  )
  const optional = await prepare(entries, { selectionMode: 'custom', selectedSkills: ['optional'] })
  assert.deepEqual(
    optional.skills.map((skill) => skill.name),
    ['optional'],
  )
  await assert.rejects(
    prepare(entries, { selectionMode: 'custom', selectedSkills: ['absent'] }),
    /Selected skills invalid.*absent/,
  )
  entries.delete(manifestPath)
  assert.equal((await prepare(entries, { manifestPath, selectedSkills: [] })).skills.length, 0)
})

test('custom selection resource budget is independent from optional candidate metadata', async () => {
  const manifest = Buffer.from(
    JSON.stringify({ schemaVersion: 1, skills: [{ name: 'sample', source: 'skills/sample' }] }),
  )
  const sample = Buffer.from(skillText('sample'))
  const unused = Buffer.from(skillText('aaa-unused').padEnd(234, 'x'))
  const entries = new Map<string, GitEntry>([
    [manifestPath, { type: 'blob', mode: '100644', bytes: manifest }],
    ['skills/sample/SKILL.md', { type: 'blob', mode: '100644', bytes: sample }],
    ['skills/sample/scripts/run.js', { type: 'blob', mode: '100644', bytes: Buffer.from('module.exports=1;') }],
    ['skills/aaa-unused/SKILL.md', { type: 'blob', mode: '100644', bytes: unused }],
    ['skills/broken/SKILL.md', { type: 'blob', mode: '100644', bytes: Buffer.from('Invalid frontmatter') }],
  ])
  assert.ok(manifest.length + sample.length + entries.get('skills/sample/scripts/run.js')!.bytes!.length < 200)
  assert.equal(unused.length, 234)
  const selected = { selectionMode: 'custom' as const, selectedSkills: ['sample'], limits: { totalBytes: 200 } }
  const prepared = await prepare(entries, selected)
  assert.deepEqual(
    prepared.skills.map((skill) => skill.name),
    ['sample'],
  )
  assert.equal(prepared.available.find((skill) => skill.name === 'aaa-unused')!.valid, true)
  assert.equal(prepared.available.find((skill) => skill.name === 'broken')!.valid, false)
  const bounded = await prepare(entries, { ...selected, limits: { totalBytes: 200, candidateBytes: 200 } })
  const invalid = bounded.available.find((skill) => skill.name === 'aaa-unused')
  assert.equal(invalid!.valid, false)
  assert.equal(invalid!.selected, false)
  assert.match(invalid!.error!, /File size limit/)
  assert.deepEqual(
    bounded.skills.map((skill) => skill.name),
    ['sample'],
  )
})

test('candidate total budget failures do not consume selected budget or later candidate capacity', async () => {
  const entries = new Map<string, GitEntry>([
    [
      manifestPath,
      {
        type: 'blob',
        mode: '100644',
        bytes: Buffer.from(JSON.stringify({ schemaVersion: 1, skills: [{ name: 'sample', source: 'skills/sample' }] })),
      },
    ],
    ['skills/sample/SKILL.md', { type: 'blob', mode: '100644', bytes: Buffer.from(skillText()) }],
    [
      'skills/aaa-unused/SKILL.md',
      { type: 'blob', mode: '100644', bytes: Buffer.from(skillText('aaa-unused').padEnd(234, 'x')) },
    ],
    ['skills/bbb-small/SKILL.md', { type: 'blob', mode: '100644', bytes: Buffer.from(skillText('bbb-small')) }],
    ['skills/ccc-small/SKILL.md', { type: 'blob', mode: '100644', bytes: Buffer.from(skillText('ccc-small')) }],
  ])
  const prepared = await prepare(entries, {
    selectionMode: 'custom',
    selectedSkills: ['sample'],
    limits: { totalBytes: 200, candidateTotalBytes: 100 },
  })
  const byName = new Map(prepared.available.map((skill) => [skill.name, skill]))
  assert.match(byName.get('aaa-unused')!.error!, /Candidate discovery total size limit/)
  assert.equal(byName.get('bbb-small')!.valid, true)
  assert.match(byName.get('ccc-small')!.error!, /Candidate discovery total size limit/)
  assert.equal(byName.get('sample')!.valid, true)
  assert.equal(prepared.skills.length, 1)
})

test('selected metadata blob reuse is read and resource-counted once', async () => {
  const bytes = new Map([
    [
      manifestPath,
      Buffer.from(JSON.stringify({ schemaVersion: 1, skills: [{ name: 'sample', source: 'skills/sample' }] })),
    ],
    ['skills/sample/SKILL.md', Buffer.from(skillText())],
    ['skills/sample/scripts/run.js', Buffer.from('module.exports=1;')],
  ])
  const calls = new Map<string, number>()
  const entries = new Map<string, GitEntry>(
    [...bytes].map(([relative]) => [relative, { type: 'blob', mode: '100644' }]),
  )
  const readBlob: ReadBlob = async (entry, relative, maximum) => {
    calls.set(relative, (calls.get(relative) ?? 0) + 1)
    assert.ok(bytes.get(relative)!.length <= maximum)
    return bytes.get(relative)!
  }
  const prepared = await prepare(entries, {
    readBlob,
    selectionMode: 'custom',
    selectedSkills: ['sample'],
    limits: { totalBytes: 200 },
  })
  assert.equal(prepared.skills.length, 1)
  assert.equal(calls.get('skills/sample/SKILL.md'), 1)
  assert.deepEqual([...calls.values()], [1, 1])
  assert.equal(calls.has(manifestPath), false)
})

test('frontmatter data-only scalar and block text preserves invocation', () => {
  const parsed = parseSkill(
    Buffer.from(
      '---\nname: sample\ndescription: >-\n  Do a thing.\n  Use when needed.\ndisable-model-invocation: true\nuser-invocable: false\n---\nBody\n',
    ),
    'sample',
  )
  assert.equal(parsed.description, 'Do a thing. Use when needed.')
  assert.deepEqual(parsed.invocation, { modelInvocable: false, userInvocable: false })
  assert.throws(
    () =>
      parseSkill(
        Buffer.from(skillText('sample').replace('Local fixture skill sample.', '!!js/function evil')),
        'sample',
      ),
    /Unsupported/,
  )
})

test('Git modes reject links and submodules even in excluded branches', async () => {
  for (const mode of ['120000', '160000', '100600']) {
    const entries = fixtureEntries()
    entries.set('skills/sample/tests/unsafe', {
      mode,
      type: mode === '160000' ? 'commit' : 'blob',
      bytes: Buffer.from('unsafe'),
    })
    await assert.rejects(prepare(entries), /Git mode rejected/)
  }
  assert.throws(() => parseGitTree(Buffer.from(`100644 blob ${'a'.repeat(40)}\t../SKILL.md\0`)), /Unsafe/)
})

test('bounded resources and CommonJS conflicting scope fail; valid same-name source updates succeed', async () => {
  await assert.rejects(prepare(fixtureEntries(), { limits: { files: 1 } }), /file count/)
  await assert.rejects(prepare(fixtureEntries(), { limits: { fileBytes: 5 } }), /size limit/)
  await assert.rejects(
    prepare(fixtureEntries({ extra: { 'skills/sample/vendor/parser.js': 'x'.repeat(1000) } }), {
      limits: { totalBytes: 800 },
    }),
    /total size/,
  )
  const changed = await prepare(
    fixtureEntries({ extra: { 'dsh/skills/sample/SKILL.md': skillText('sample', 'Different') } }),
  )
  assert.match(changed.files.get('skills/sample/SKILL.md')!.bytes.toString(), /Different/)
  assert.ok(!changed.files.has('skills/sample/vendor/parser.js'))
  await assert.rejects(
    prepare(fixtureEntries({ extra: { 'skills/sample/package.json': '{"type":"module"}' } })),
    /CommonJS/,
  )
})

test('staging requires an empty ordinary directory and outputs readonly resources', async () => {
  const f = await cacheFixture()
  const prepared = await prepare(fixtureEntries())
  const staging = path.join(f.root, 'staging')
  await mkdir(staging)
  await writeMaterialized(prepared, staging)
  assert.equal((await lstat(path.join(staging, 'skills/sample/SKILL.md'))).mode & 0o777, 0o444)
  assert.match(await readFile(path.join(staging, 'skills/sample/SKILL.md'), 'utf8'), /Original/)
  await assert.rejects(writeMaterialized(prepared, staging), /must be empty/)
  const link = path.join(f.root, 'linked')
  await symlink(staging, link)
  await assert.rejects(writeMaterialized(prepared, link), /ordinary directory/)
  const malicious = { files: new Map([['../outside', { bytes: Buffer.from('x'), mode: 0o444 }]]) }
  const second = path.join(f.root, 'second')
  await mkdir(second)
  await assert.rejects(writeMaterialized(malicious, second), /Unsafe/)
  assert.deepEqual(await readdir(second), [])
})
