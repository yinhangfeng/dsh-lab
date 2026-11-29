import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { REQUIRED_DOCS, main, verifyAgentHarness } from '../verify-agent-harness.mjs'

const scratch: string[] = []
async function fixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-agent-harness-test-'))
  scratch.push(root)
  for (const path of REQUIRED_DOCS) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), '# Guide\n\n## Steps\n\n[steps](<#steps>)\n')
  }
  const names = ['dsh-lab-plugin-task', 'dsh-lab-release-check']
  for (const name of names) {
    await mkdir(join(root, '.agents/skills', name), { recursive: true })
    await writeFile(
      join(root, '.agents/skills', name, 'SKILL.md'),
      `---\nname: "${name}"\ndescription: "Task: use when appropriate"\n---\n# Task\n[guide](<../../../docs/README.md#steps>)\n`,
    )
  }
  await mkdir(join(root, '.agents/evals'), { recursive: true })
  await writeFile(
    join(root, '.agents/evals/cases.json'),
    JSON.stringify({
      version: 1,
      cases: [0, 1, 2].map((i) => ({
        id: `case-${i}`,
        skill: names[i % 2],
        prompt: 'Handle task',
        expected: ['Preserve scope'],
        split: i < 2 ? 'train' : 'heldout',
      })),
    }),
  )
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ scripts: { 'verify:agent-harness': 'node scripts/verify-agent-harness.mjs' } }),
  )
  return root
}

afterEach(async () => {
  for (const root of scratch.splice(0)) {
    if (
      !isAbsolute(root) ||
      dirname(root) !== (await realpath(tmpdir())) ||
      !root.startsWith(join(await realpath(tmpdir()), 'dsh-agent-harness-test-'))
    )
      throw new Error('Unsafe harness fixture cleanup')
    await rm(root, { recursive: true })
  }
})

describe('Agent Harness mechanical checks', () => {
  it('accepts bounded documents, frontmatter, local links and split cases without modifying inputs', async () => {
    const root = await fixture(),
      path = join(root, 'AGENTS.md'),
      before = await readFile(path)
    const result = await verifyAgentHarness(root)
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.boundary).toContain('Agent behavior are not verified')
    expect(await readFile(path)).toEqual(before)
  })
  it('rejects missing files, wrong anchors and escaped destinations', async () => {
    const root = await fixture()
    await writeFile(
      join(root, 'AGENTS.md'),
      '[missing](docs/no.md)\n[anchor](docs/README.md#no)\n[out](../outside.md)\n',
    )
    const result = await verifyAgentHarness(root)
    expect(result.ok).toBe(false)
    expect(result.errors.some((s: string) => s.includes('missing or unsafe link'))).toBe(true)
    expect(result.errors.some((s: string) => s.includes('missing anchor'))).toBe(true)
    expect(result.errors.some((s: string) => s.includes('escapes repository'))).toBe(true)
  })
  it('rejects symbolic-link targets without reading their contents', async () => {
    const root = await fixture()
    await symlink(join(root, 'docs/README.md'), join(root, 'linked.md'))
    await writeFile(join(root, 'AGENTS.md'), '[linked](linked.md)\n')
    expect((await verifyAgentHarness(root)).errors).toContain('AGENTS.md: missing or unsafe link: linked.md')
  })
  it.each([
    'name: dsh-lab-plugin-task\nname: duplicate\ndescription: test',
    'name: bad_name\ndescription: test',
    'name: dsh-lab-plugin-task\ndescription: ""',
    'name: dsh-lab-plugin-task\ndescription: test\ndisable-model-invocation: perhaps',
  ])('rejects malformed, duplicate or incompatible skill metadata (%s)', async (metadata) => {
    const root = await fixture()
    await writeFile(join(root, '.agents/skills/dsh-lab-plugin-task/SKILL.md'), `---\n${metadata}\n---\n# Steps\n`)
    expect((await verifyAgentHarness(root)).ok).toBe(false)
  })
  it('rejects obsolete instructions, but ignores code-example references', async () => {
    const root = await fixture()
    await writeFile(join(root, 'AGENTS.md'), '# Guide\n```md\n[example](missing.md)\n```\n')
    expect((await verifyAgentHarness(root)).ok).toBe(true)
    await writeFile(join(root, 'AGENTS.md'), 'Use superpowers:missing before continuing.\n')
    expect((await verifyAgentHarness(root)).errors).toContain('AGENTS.md: obsolete workflow dependency')
  })
  it.each(['unknown-skill', 'duplicate-id', 'no-heldout', 'empty-expectation'])(
    'rejects invalid case structure: %s',
    async (mode) => {
      const root = await fixture()
      const cases = [0, 1, 2].map((i) => ({
        id: `case-${i}`,
        skill: 'dsh-lab-plugin-task',
        prompt: 'x',
        expected: ['x'],
        split: i < 2 ? 'train' : 'heldout',
      }))
      if (mode === 'unknown-skill') cases[0]!.skill = 'unknown'
      if (mode === 'duplicate-id') cases[1]!.id = cases[0]!.id
      if (mode === 'no-heldout') cases[2]!.split = 'train'
      if (mode === 'empty-expectation') cases[0]!.expected = []
      await writeFile(join(root, '.agents/evals/cases.json'), JSON.stringify({ version: 1, cases }))
      expect((await verifyAgentHarness(root)).ok).toBe(false)
    },
  )
  it.each([{ bytes: [0xff] }, { bytes: [0xe2, 0x82] }])(
    'rejects malformed or truncated UTF-8 bytes: %j',
    async ({ bytes }) => {
      const root = await fixture()
      await writeFile(join(root, 'AGENTS.md'), Buffer.from(bytes))
      const result = await verifyAgentHarness(root)
      expect(result.ok).toBe(false)
      expect(result.errors.some((s: string) => s.startsWith('AGENTS.md: cannot read'))).toBe(true)
    },
  )
  it('rejects unsupported CLI arguments', async () => {
    await expect(main(['--write'])).rejects.toThrow('Usage:')
    await expect(main(['a', 'b'])).rejects.toThrow('Usage:')
  })
})
