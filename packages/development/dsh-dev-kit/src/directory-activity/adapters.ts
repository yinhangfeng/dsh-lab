import { posix, win32, type PlatformPath } from 'node:path'
import type { Evidence, ExecutionReceipt, PathUse } from '../types.js'

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}
export function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 16_384 && !value.includes('\0')
    ? value
    : undefined
}
export function pathApi(cwd: string): PlatformPath {
  return /^[A-Za-z]:[\\/]|^\\\\/.test(cwd) ? win32 : posix
}
export function resolvePath(input: string, cwd: string | null): string | undefined {
  const api = pathApi(cwd ?? input)
  if (api.isAbsolute(input)) return api.normalize(input)
  return cwd ? api.resolve(cwd, input) : undefined
}

interface LiteralPrefix {
  words: string[]
  /** Index of the separator that ended the prefix; absent when the prefix is the command. */
  truncatedAt?: number
}

/**
 * A deliberately small literal lexer. No expansion, comments, redirections or execution.
 *
 * A command separator ends the prefix instead of discarding it. `cd repo && ls | head`
 * names a directory the Session certainly reached, and one pipe anywhere used to erase
 * the whole command: the Session that only ever wrote pipelines looked like it had never
 * entered a repository at all.
 */
function literalWords(command: string): LiteralPrefix | undefined {
  if (command.length > 65_536) return undefined
  const words: string[] = []
  let token = '',
    active = false,
    quote = ''
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote === "'") {
      if (ch === "'") quote = ''
      else token += ch
      continue
    }
    if (ch === '$' || ch === '`') return undefined
    if (quote === '"') {
      if (ch === '"') quote = ''
      else if (ch === '\\') {
        const next = command[++i]
        if (next === undefined || '$`\\"\n'.includes(next)) return undefined
        token += '\\' + next
      } else token += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      active = true
      continue
    }
    if (ch === '\\') {
      const next = command[++i]
      if (next === undefined || next === '\n') return undefined
      token += next
      active = true
      continue
    }
    if (ch === '\n' || ch === '\r') return undefined
    if (/\s/.test(ch)) {
      if (active) {
        words.push(token)
        token = ''
        active = false
      }
      continue
    }
    if (ch === '&' && command[i + 1] === '&') {
      if (active) {
        words.push(token)
        token = ''
        active = false
      }
      words.push('&&')
      i++
      continue
    }
    if (';&|<>()'.includes(ch)) {
      if (active) words.push(token)
      return { words, truncatedAt: i }
    }
    // A word this lexer cannot spell literally invalidates the whole prefix.
    if ('{}#*?[]~\n\r'.includes(ch)) return undefined
    token += ch
    active = true
  }
  if (quote) return undefined
  if (active) words.push(token)
  return { words }
}

/**
 * Whether every statement after the prefix still aborts together with it.
 *
 * A leading `cd X && …` proves X through the exit status alone: when the shell skipped
 * the rest, the failure *is* the `cd`. A `;`, a lone `&`, an `||` or a newline starts a
 * statement that runs regardless of the `cd`, so its success would no longer prove it.
 * Pipes — `|` and its `|&` shorthand — keep the status of the list they belong to, and an
 * adjacent `>&`/`&>` redirects a stream rather than starting one, so both stay transparent.
 * Only the adjacent redirect spellings are recognized: `2> &1` names a file `&1`, so the
 * spaced form stays conservatively rejected.
 */
function keepsPrefixStatus(command: string, from: number): boolean {
  let quote = ''
  for (let i = from; i < command.length; i++) {
    const ch = command[i]!
    if (quote === "'") {
      if (ch === "'") quote = ''
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = ''
      else if (ch === '\\') i++
      continue
    }
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '\n' || ch === '\r' || ch === ';') return false
    if (ch === '&') {
      if (command[i + 1] === '&') {
        i++
        continue
      }
      if (command[i - 1] === '>' || command[i + 1] === '>') continue
      return false
    }
    if (ch === '|') {
      if (command[i + 1] === '|') return false
      // `|&` is the `2>&1 |` shorthand: still one pipeline, still the list's status.
      if (command[i + 1] === '&') i++
      continue
    }
  }
  return true
}

export interface ShellLiteral {
  paths: string[]
  incomplete: boolean
}
export function shellLiteralPaths(command: string, cwd: string): ShellLiteral {
  const prefix = literalWords(command)
  const words = prefix?.words
  if (!prefix || !words?.length) return { paths: [], incomplete: true }
  // The exit status proves the leading `cd` only while the tail cannot outlive it.
  const proven = prefix.truncatedAt === undefined || keepsPrefixStatus(command, prefix.truncatedAt)
  let base = cwd,
    index = 0
  const paths: string[] = []
  if (words[0] === 'cd' && words[1] && words[2] === '&&' && !words[1].startsWith('-')) {
    base = resolvePath(words[1], cwd) ?? cwd
    if (proven) paths.push(base)
    index = 3
  }
  if (words[index] === 'git' && words[index + 1] === '-C' && words[index + 2] && !words[index + 2]!.startsWith('-')) {
    const candidate = resolvePath(words[index + 2]!, base)
    // A truncated command's status belongs to the pipeline tail, where a failed `git -C`
    // is invisible; only a complete command proves the literal directory was reached.
    if (candidate && !prefix.truncatedAt) paths.push(candidate)
    index += 3
  }
  // Even a static leading cd cannot reveal subsequent script/shell directory changes.
  const tail = words.slice(index)
  const incomplete =
    prefix.truncatedAt !== undefined ||
    // A connector with nothing after it is a syntax error, not a finished command: the
    // shell never runs the `cd`, so neither the paths nor the outcome are what they read.
    words.at(-1) === '&&' ||
    tail.includes('cd') ||
    tail.includes('pushd') ||
    tail.includes('popd') ||
    tail.includes('&&') ||
    /\b(bash|sh|zsh|eval|source)\b/.test(tail.join(' '))
  return { paths, incomplete }
}

export interface CallInput {
  callId: string
  rootCallId: string
  name: string
  args: unknown
  cwd: string | null
  sourceSeq: number
  time: number
}
export interface FinalOutcome {
  isError: boolean
  value?: unknown
  meta?: unknown
  errorCode?: string
  completedTime?: number
}
const DENIED = new Set([
  'ABORTED_BEFORE_DISPATCH',
  'TOOL_NOT_STARTED',
  'NOT_STARTED',
  'UNKNOWN_TOOL',
  'PERMISSION_DENIED',
  'SANDBOX_DENIED',
  'FS_SANDBOX_DENIED',
])
const FILE_TOOLS = new Set(['read', 'write', 'edit', 'read_image'])
export function tracksDirectory(name: string): boolean {
  return FILE_TOOLS.has(name) || ['bash', 'glob', 'grep', 'apply_patch'].includes(name)
}

export function validWriteTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 8_640_000_000_000_000
}
export function mergeWritten(target: PathUse, source: PathUse): void {
  if (!source.written) return
  target.written = true
  if (validWriteTime(source.writtenAt))
    target.writtenAt = Math.max(validWriteTime(target.writtenAt) ? target.writtenAt : 0, source.writtenAt)
}

/** Actual canonical before/after or tool-owned durable diff, not requested edit text. */
function changedFile(value: Record<string, unknown>): boolean {
  return (
    typeof value.after === 'string' &&
    ((typeof value.before === 'string' && value.before !== value.after) ||
      (value.operation === 'create' && value.before === null))
  )
}
function changedMeta(meta: Record<string, unknown>, path: string): boolean {
  return (
    meta.path === path &&
    (meta.operation === 'create' ||
      (Array.isArray(meta.diffs) &&
        meta.diffs.some((diff) => {
          const item = record(diff)
          return (
            item.path === path &&
            (typeof item.oldText === 'string' || item.oldText === null) &&
            (typeof item.newText === 'string' || item.newText === null) &&
            item.oldText !== item.newText
          )
        })))
  )
}

/** Classify supported canonical rc.1/rc.5 outcomes, never textual result or arbitrary JS. */
export function executionReceipt(call: CallInput, outcome: FinalOutcome): ExecutionReceipt {
  const args = record(call.args),
    value = record(outcome.value),
    meta = record(outcome.meta)
  const paths: PathUse[] = []
  let status: ExecutionReceipt['status'] = 'unknown',
    incompleteShell = false
  const add = (input: unknown, resolved: unknown, evidence: Evidence, written = false) => {
    const raw = string(input),
      canonical = string(resolved)
    const path = canonical ? resolvePath(canonical, call.cwd) : raw ? resolvePath(raw, call.cwd) : undefined
    if (path && raw) {
      const existing = paths.find((use) => use.path === path)
      if (existing) {
        if (written) existing.written = true
      } else paths.push({ inputPath: raw, path, evidence, ...(written ? { written: true as const } : {}) })
    }
  }
  if (outcome.isError && outcome.errorCode && DENIED.has(outcome.errorCode)) status = 'denied'
  else if (!outcome.isError && call.name === 'bash') {
    const sandbox = record(value.sandbox)
    if (sandbox.denied === true || sandbox.runnerFailed === true) status = 'denied'
    // Background handles acknowledge admission, not necessarily a started process.
    // Foreground null-exit/no-signal includes preparation timeout; never claim it ran.
    else if (
      value.kind === 'foreground' &&
      string(value.cwd) &&
      (typeof value.exitCode === 'number' || typeof value.signal === 'string')
    ) {
      status = 'confirmed'
      add(args.workdir ?? value.cwd, value.cwd, 'execution-directory')
      const command = string(args.command)
      if (command) {
        const literal = shellLiteralPaths(command, value.cwd as string)
        incompleteShell = literal.incomplete
        // Failed cd or git -C may never have reached the literal directory. Exit 0 only.
        if (value.exitCode === 0) for (const path of literal.paths) add(path, path, 'shell-literal')
        else if (literal.paths.length) incompleteShell = true
      }
    }
  } else if (!outcome.isError && FILE_TOOLS.has(call.name)) {
    const resultPath = string(value.path) ?? string(meta.path)
    if (resultPath) {
      status = 'confirmed'
      const mutation = call.name === 'write' || call.name === 'edit'
      add(
        args.file_path ?? resultPath,
        resultPath,
        'file-path',
        mutation && (changedFile(value) || changedMeta(meta, resultPath)),
      )
    }
  } else if (!outcome.isError && (call.name === 'glob' || call.name === 'grep')) {
    const canonical =
      call.name === 'glob' ? typeof value.root === 'string' && Array.isArray(value.paths) : Array.isArray(value.matches)
    // Durable search meta proves completion only with a recognized tool-owned card shape.
    const durable =
      (meta.shape === 'paths' && Array.isArray(meta.paths)) || (meta.shape === 'matches' && Array.isArray(meta.files))
    if (canonical || durable) {
      status = 'confirmed'
      add(args.path ?? '.', call.name === 'glob' ? (value.root ?? args.path ?? '.') : (args.path ?? '.'), 'file-path')
    }
  } else if (!outcome.isError && call.name === 'apply_patch') {
    // Only committed actual changes, not skipped/unknown requested operation paths.
    if (value.phase === 'commit' && Array.isArray(value.operations)) {
      for (const entry of value.operations) {
        const item = record(entry)
        if (Array.isArray(item.changes))
          for (const change of item.changes) {
            const changed = record(change)
            // A stopped patch may still report committed effects (e.g. half a move).
            // Null is absence/unknown basis, not evidence that a null→null request wrote anything.
            const mutated =
              (typeof changed.before === 'string' || changed.before === null) &&
              (typeof changed.after === 'string' || changed.after === null) &&
              changed.before !== changed.after
            const removed =
              item.status === 'completed' && (item.kind === 'delete' || item.kind === 'move') && changed.after === null
            add(
              changed.path,
              changed.path,
              'file-path',
              ['completed', 'failed'].includes(item.status as string) && (mutated || removed),
            )
          }
      }
    }
    // Durable patch meta contains applied hunks, not the call preview. Creation
    // with no stored diff remains unknown; do not infer it from requested paths.
    if (typeof meta.stopped === 'boolean' && Array.isArray(meta.diffs)) {
      for (const diff of meta.diffs) {
        const item = record(diff)
        if (typeof item.oldText === 'string' && typeof item.newText === 'string' && item.oldText !== item.newText)
          add(item.path, item.path, 'file-path', true)
      }
    }
    if (paths.length) status = 'confirmed'
  }
  const completedTime = validWriteTime(outcome.completedTime) ? outcome.completedTime : undefined
  if (completedTime !== undefined)
    for (const path of paths) {
      if (path.written) path.writtenAt = completedTime
    }
  return {
    ...(completedTime !== undefined ? { completedTime } : {}),
    callId: call.callId,
    rootCallId: call.rootCallId,
    tool: call.name,
    sourceSeq: call.sourceSeq,
    time: call.time,
    status,
    paths,
    incompleteShell,
  }
}
