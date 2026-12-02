/** Leading YAML frontmatter split from a Session document before Markdown parsing. */

/** Frontmatter source between its delimiters and the Markdown body after the closing delimiter. */
export interface FrontmatterSplit {
  source: string
  body: string
}

/**
 * The official document preview's grammar, kept byte-identical so both viewers
 * cut the same documents in the same place: only an opening `---` on the first
 * line (after an optional BOM) counts, the block ends at the first closing `---`
 * or `...` line, and `??` lets an empty block close on the next line.
 */
const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u

/**
 * Split a leading YAML frontmatter block from Markdown text without parsing its YAML.
 * @param text - Markdown source; an unterminated block is not frontmatter.
 * @returns frontmatter source and the remaining body, or `undefined` when the text has none.
 */
export function splitFrontmatter(text: string): FrontmatterSplit | undefined {
  const match = FRONTMATTER.exec(text)
  if (match === null) return undefined
  return { source: match[1] ?? '', body: text.slice(match[0].length) }
}

/** One top-level frontmatter entry; `block` marks a collection or block-scalar value. */
export interface FrontmatterField {
  key: string
  value: string
  block: boolean
}

/** A top-level `key: value` line; anything indented belongs to the key above it. */
const FIELD = /^([^\s#][^:]*?)[ \t]*:(?:[ \t]+(.*))?$/u

/** First characters of a value this reader does not flatten into one line. */
const BLOCK_VALUE = /^[-|>{[&*!?]/u

/** Strip one layer of matching quotes from a scalar. */
function unquote(value: string): string {
  const match = /^(['"])([\s\S]*)\1$/u.exec(value)
  return match === null ? value : match[2]!
}

/**
 * Read the top-level mapping of a frontmatter block.
 *
 * A deliberately small subset rather than a YAML parser: one `key: value` per
 * top-level line, with indented lines belonging to the key above. A block this
 * cannot attribute line by line returns `undefined` and the caller shows the
 * authored text verbatim — the same fallback the official preview uses when its
 * own parse fails or the document is not a mapping.
 * @param source - YAML between the frontmatter delimiters.
 * @returns the fields, `[]` for an empty block, or `undefined` when the block is not a flat mapping.
 */
export function parseFrontmatterFields(source: string): readonly FrontmatterField[] | undefined {
  if (source.trim() === '') return []
  const groups: { key: string; lines: string[] }[] = []
  for (const line of source.split(/\r?\n/u)) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) {
      groups.at(-1)?.lines.push('')
      continue
    }
    if (/^[ \t]/u.test(line)) {
      const current = groups.at(-1)
      if (current === undefined) return undefined
      current.lines.push(line.trim())
      continue
    }
    const match = FIELD.exec(line)
    if (match === null) return undefined
    groups.push({ key: match[1]!.trim(), lines: [match[2] ?? ''] })
  }
  return groups.map(({ key, lines }) => {
    const head = lines[0]!.trim()
    const rest = lines.slice(1).filter((line) => line !== '')
    const block = rest.length > 0 || BLOCK_VALUE.test(head)
    return { key, value: block ? [head, ...rest].filter((line) => line !== '').join('\n') : unquote(head), block }
  })
}
