/** Quick commands: user-owned prompt snippets and deterministic local shell commands. */
export const COMMANDS_ROUTE = '/dev-kit/api/commands'
export const COMMANDS_SAVE_ROUTE = '/dev-kit/api/commands/save'
export const COMMANDS_DELETE_ROUTE = '/dev-kit/api/commands/delete'
export const COMMANDS_RUN_ROUTE = '/dev-kit/api/commands/run'
export const COMMANDS_SEND_ROUTE = '/dev-kit/api/commands/send'

export const COMMAND_LIMITS = Object.freeze({
  title: 80,
  body: 8_192,
  tags: 12,
  tag: 32,
  commands: 500,
  bodyBytes: 32_768,
  outputBytes: 65_536,
  hint: 500,
  runMs: 300_000,
  graceMs: 5_000,
})

export type QuickCommandKind = 'prompt' | 'shell'

export interface QuickCommand {
  id: string
  kind: QuickCommandKind
  title: string
  body: string
  tags: string[]
  /** Shell only: appended to the Agent notice after a successful run. Empty uses the default. */
  successHint?: string
  /** Shell only: appended to the Agent notice after a failed run. Empty uses the default. */
  failureHint?: string
  uses: number
  createdAt: number
  updatedAt: number
}

const ID = /^[A-Za-z0-9_-]{8,64}$/
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const int = (value: unknown, min = 0): value is number => Number.isSafeInteger(value) && (value as number) >= min
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0')
/** Optional free text: absent, or a bounded NUL-free string; empty means "use the default". */
const optionalText = (value: unknown, max: number): boolean =>
  value === undefined || (typeof value === 'string' && value.length <= max && !value.includes('\0'))

/** Validate one command from an untrusted client or a persisted record. */
export function validCommand(candidate: unknown): candidate is QuickCommand {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return false
  const value = candidate as Record<string, unknown>
  if (!text(value.id, 64) || !ID.test(value.id as string)) return false
  if (value.kind !== 'prompt' && value.kind !== 'shell') return false
  if (!text(value.title, COMMAND_LIMITS.title) || !text(value.body, COMMAND_LIMITS.body)) return false
  if (!Array.isArray(value.tags) || value.tags.length > COMMAND_LIMITS.tags) return false
  if (!value.tags.every((tag) => text(tag, COMMAND_LIMITS.tag))) return false
  if (!optionalText(value.successHint, COMMAND_LIMITS.hint) || !optionalText(value.failureHint, COMMAND_LIMITS.hint))
    return false
  if (value.kind === 'prompt' && (value.successHint !== undefined || value.failureHint !== undefined)) return false
  if (!int(value.uses) || !finite(value.createdAt) || !finite(value.updatedAt)) return false
  return value.createdAt >= 0 && value.updatedAt >= value.createdAt
}

/** Immutable normalized copy; the caller still owns identity and timestamps. */
export function normalizeCommand(candidate: QuickCommand): QuickCommand {
  return {
    id: candidate.id,
    kind: candidate.kind,
    title: candidate.title.trim(),
    body: candidate.body,
    tags: [...new Set(candidate.tags.map((tag) => tag.trim()).filter((tag) => tag.length > 0))],
    ...hints(candidate),
    uses: candidate.uses,
    createdAt: candidate.createdAt,
    updatedAt: candidate.updatedAt,
  }
}

/** Keep only the hints that carry text; an all-blank hint is the same as none. */
function hints(candidate: QuickCommand): Pick<QuickCommand, 'successHint' | 'failureHint'> {
  if (candidate.kind !== 'shell') return {}
  const keep: Pick<QuickCommand, 'successHint' | 'failureHint'> = {}
  const success = candidate.successHint?.trim()
  const failure = candidate.failureHint?.trim()
  if (success) keep.successHint = success
  if (failure) keep.failureHint = failure
  return keep
}

export type RunRejection =
  | 'invalid-request'
  | 'not-found'
  | 'not-a-command'
  | 'directory-required'
  | 'directory-not-admitted'
  | 'directory-missing'
  | 'not-a-git-repository'
  | 'busy'

export interface RunResult {
  status: 'success' | 'failure'
  commandId: string
  directory: string
  toplevel: string
  exitCode: number | null
  signal: string | null
  stdout: string
  stderr: string
  truncated: boolean
  durationMs: number
}

export interface RunRejected {
  status: 'rejected'
  reason: RunRejection
}
export type RunOutcome = RunResult | RunRejected

/** Human- and model-facing facts only; no interpretation of what the command meant. */
/** Defaults keep the original intent when a command sets no hint of its own. */
export const DEFAULT_SUCCESS_HINT = '仓库状态可能已改变（HEAD/分支可能更新），无需回复或展开分析。'
export const DEFAULT_FAILURE_HINT = '请接手处理。'

/**
 * Human- and model-facing facts only: what ran, where, and the outcome. The
 * trailing instruction is the command's own hint when it has one, so the user
 * decides how the Agent should react instead of the plugin guessing.
 */
export function resultNotice(
  result: RunResult,
  command: Pick<QuickCommand, 'body' | 'successHint' | 'failureHint'>,
): string {
  const head =
    result.status === 'success'
      ? `本地命令已完成（exit 0），目录 ${result.toplevel}：`
      : `本地命令失败（exit ${String(result.exitCode)}），目录 ${result.toplevel}：`
  const tail = result.stderr.trim() === '' ? '' : `\n${result.stderr.trim()}`
  const hint = (result.status === 'success' ? command.successHint : command.failureHint)?.trim()
  const instruction = hint || (result.status === 'success' ? DEFAULT_SUCCESS_HINT : DEFAULT_FAILURE_HINT)
  return `${head}\n$ ${command.body}${tail}\n${instruction}`
}
