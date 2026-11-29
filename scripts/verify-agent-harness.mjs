import { lstat, readFile, readdir } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSON_SCHEMA, load } from 'js-yaml'

export const REQUIRED_DOCS = [
  'AGENTS.md',
  'README.md',
  '.agents/README.md',
  'docs/README.md',
  'docs/AGENTS.md',
  'docs/development.md',
  'docs/testing.md',
  'docs/agent-harness.md',
  'docs/plugin-development.md',
]
const REQUIRED_SKILLS = ['dsh-lab-plugin-task', 'dsh-lab-release-check']
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function inside(root, path) {
  const rel = relative(root, path)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
}

/** Read-only mechanical checks, not skill discovery or an Agent behavior evaluation. */
export async function verifyAgentHarness(directory) {
  const root = resolve(directory),
    errors = [],
    checked = new Set(),
    skills = new Set()
  const problem = (path, message) => errors.push(`${path}: ${message}`)
  async function text(path) {
    const absolute = resolve(root, path)
    if (!inside(root, absolute)) {
      problem(path, 'path escapes repository')
      return undefined
    }
    try {
      const parts = relative(root, absolute).split(sep)
      let cursor = root
      for (const part of parts) {
        cursor = resolve(cursor, part)
        if ((await lstat(cursor)).isSymbolicLink()) {
          problem(path, 'symbolic links are not accepted')
          return undefined
        }
      }
      const stat = await lstat(absolute)
      if (!stat.isFile() || stat.size > 512 * 1024) {
        problem(path, 'expected a bounded regular file')
        return undefined
      }
      const result = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(absolute))
      if (result.includes('\u0000')) {
        problem(path, 'not a UTF-8 text document')
        return undefined
      }
      checked.add(path)
      return result
    } catch (error) {
      problem(path, `cannot read (${error.code ?? 'invalid file'})`)
      return undefined
    }
  }
  async function links(path, body) {
    // Code examples are not references; only Markdown destinations outside fences count.
    const prose = body.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*(?:\n|$)/gm, '')
    if (/superpowers:|docs\/superpowers\//i.test(prose)) problem(path, 'obsolete workflow dependency')
    const references = [...prose.matchAll(/\]\((<[^>]+>|[^\s)]+)(?:\s+"[^"]*")?\)/g)]
    for (const match of references) {
      const target = match[1].replace(/^<|>$/g, '')
      if (/^(?:https?:|mailto:)/i.test(target)) continue
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
        problem(path, `unsupported link scheme: ${target}`)
        continue
      }
      const cut = target.indexOf('#'),
        file = cut < 0 ? target : target.slice(0, cut),
        fragment = cut < 0 ? '' : target.slice(cut + 1)
      let destination
      try {
        destination = resolve(dirname(resolve(root, path)), decodeURIComponent(file || '.'))
      } catch {
        problem(path, `invalid link: ${target}`)
        continue
      }
      if (!file) destination = resolve(root, path)
      if (!inside(root, destination)) {
        problem(path, `link escapes repository: ${target}`)
        continue
      }
      try {
        const parts = relative(root, destination).split(sep)
        let cursor = root
        for (const part of parts) {
          cursor = resolve(cursor, part)
          if ((await lstat(cursor)).isSymbolicLink()) throw new Error('symlink target')
        }
        const stat = await lstat(destination)
        if (!stat.isFile() && !stat.isDirectory()) throw new Error('special target')
        if (fragment && stat.isFile() && destination.endsWith('.md') && !/^L\d+(?:-L\d+)?$/.test(fragment)) {
          const content = await readFile(destination, 'utf8')
          const explicit = [...content.matchAll(/\bid=["']([^"']+)["']/g)].map((entry) => entry[1])
          const headings = [...content.matchAll(/^#{1,6}\s+(.+)$/gm)].map((entry) =>
            entry[1]
              .toLowerCase()
              .replace(/[`*_]/g, '')
              .replace(/[^\p{L}\p{N}_\-\s]/gu, '')
              .trim()
              .replace(/\s/g, '-'),
          )
          if (![...explicit, ...headings].includes(decodeURIComponent(fragment)))
            problem(path, `missing anchor: ${target}`)
        }
      } catch {
        problem(path, `missing or unsafe link: ${target}`)
      }
    }
  }
  for (const path of REQUIRED_DOCS) {
    const body = await text(path)
    if (body !== undefined) await links(path, body)
  }
  const skillsRoot = resolve(root, '.agents/skills')
  try {
    if (
      !(await lstat(resolve(root, '.agents'))).isDirectory() ||
      (await lstat(resolve(root, '.agents'))).isSymbolicLink()
    )
      throw new Error('unsafe agent root')
    if (!(await lstat(skillsRoot)).isDirectory() || (await lstat(skillsRoot)).isSymbolicLink())
      throw new Error('unsafe skill root')
    for (const item of await readdir(skillsRoot, { withFileTypes: true })) {
      if (!item.isDirectory() || item.isSymbolicLink()) {
        problem('.agents/skills/' + item.name, 'expected a direct skill directory')
        continue
      }
      const path = `.agents/skills/${item.name}/SKILL.md`,
        body = await text(path)
      if (body === undefined) continue
      const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body)
      if (!front) {
        problem(path, 'missing YAML frontmatter')
        continue
      }
      let metadata
      try {
        metadata = load(front[1], { schema: JSON_SCHEMA })
      } catch {
        problem(path, 'invalid or duplicate YAML keys')
        continue
      }
      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
        problem(path, 'frontmatter must be an object')
        continue
      }
      if (typeof metadata.name !== 'string' || !NAME.test(metadata.name) || metadata.name !== item.name)
        problem(path, 'name must match the kebab-case directory')
      if (typeof metadata.description !== 'string' || !metadata.description.trim())
        problem(path, 'description is required')
      if (skills.has(metadata.name)) problem(path, 'duplicate skill name')
      skills.add(metadata.name)
      for (const key of ['disable-model-invocation', 'user-invocable']) {
        if (key in metadata && typeof metadata[key] !== 'boolean')
          problem(path, `${key} must be a YAML boolean in this repository`)
      }
      if (!body.slice(front[0].length).trim()) problem(path, 'skill body is required')
      await links(path, body.slice(front[0].length))
    }
  } catch (error) {
    problem('.agents/skills', `cannot inspect skills (${error.code ?? error.message})`)
  }
  for (const name of REQUIRED_SKILLS)
    if (!skills.has(name)) problem('.agents/skills', `required skill missing: ${name}`)
  const casesText = await text('.agents/evals/cases.json')
  if (casesText !== undefined) {
    try {
      const data = JSON.parse(casesText)
      if (data.version !== 1 || !Array.isArray(data.cases) || data.cases.length < 3)
        throw new Error('expected version 1 with at least three cases')
      const ids = new Set(),
        splits = new Set()
      for (const item of data.cases) {
        if (typeof item.id !== 'string' || !NAME.test(item.id) || ids.has(item.id))
          throw new Error('case IDs must be unique kebab-case')
        ids.add(item.id)
        if (item.skill !== 'none' && !skills.has(item.skill)) throw new Error(`unknown case skill: ${item.skill}`)
        if (
          typeof item.prompt !== 'string' ||
          !item.prompt.trim() ||
          !Array.isArray(item.expected) ||
          !item.expected.length ||
          item.expected.some((value) => typeof value !== 'string' || !value.trim())
        )
          throw new Error('prompt and expected observations are required')
        if (!['train', 'heldout'].includes(item.split)) throw new Error('split must be train or heldout')
        splits.add(item.split)
      }
      if (splits.size !== 2) throw new Error('both train and heldout cases are required')
    } catch (error) {
      problem('.agents/evals/cases.json', error.message)
    }
  }
  const packageText = await text('package.json')
  if (packageText !== undefined) {
    try {
      const scripts = JSON.parse(packageText).scripts
      if (scripts?.['verify:agent-harness'] !== 'node scripts/verify-agent-harness.mjs')
        problem('package.json', 'verify:agent-harness must invoke the mechanical checker')
    } catch {
      problem('package.json', 'invalid JSON')
    }
  }
  return {
    ok: errors.length === 0,
    checked: [...checked].sort(),
    skills: [...skills].sort(),
    errors,
    boundary: 'Mechanical references/frontmatter/cases only; Host discovery and Agent behavior are not verified.',
  }
}

export async function main(args = process.argv.slice(2)) {
  if (args.length > 1 || (args[0] && args[0].startsWith('-')))
    throw new Error('Usage: verify-agent-harness [repository-directory]')
  const result = await verifyAgentHarness(args[0] ?? resolve(import.meta.dirname, '..'))
  console.log(JSON.stringify(result, null, 2))
  return result.ok ? 0 : 1
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
