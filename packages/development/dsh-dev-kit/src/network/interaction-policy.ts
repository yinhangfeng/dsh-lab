import { isJsonValue, jsonByteLength } from './proxy-policy.js'

export const REMOTE_QUESTION_MAX = 16
export const REMOTE_QUESTION_BYTES_MAX = 64 * 1024

export interface RemoteQuestionOption {
  label: string
  description?: string
}

export interface RemoteQuestionPayload {
  id: string
  question: string
  detail?: string
  header?: string
  options?: RemoteQuestionOption[]
  multiSelect?: boolean
  intent?: Record<string, unknown>
}

export interface RemoteQuestionAnswerItem {
  id: string
  selected: string[]
  custom?: string
}

export interface RemoteQuestionAnswerPayload {
  answers: RemoteQuestionAnswerItem[]
}

// Strip ANSI escapes and the control/override characters that can forge display lines.
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]/g
// eslint-disable-next-line no-control-regex
const UNSAFE_SINGLE_LINE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f\u200b-\u200d\ufeff]/g
// eslint-disable-next-line no-control-regex
const UNSAFE_MULTILINE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f\u200b-\u200d\ufeff]/g

function cleanSingleLine(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(ANSI_PATTERN, ' ').replace(UNSAFE_SINGLE_LINE, ' ').replace(/\s+/g, ' ').trim()
  if (cleaned === '') return undefined
  return cleaned.length <= max ? cleaned : cleaned.slice(0, max)
}

function cleanMultiline(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/\r\n?/g, '\n').replace(ANSI_PATTERN, ' ').replace(UNSAFE_MULTILINE, ' ').trim()
  if (cleaned === '') return undefined
  return cleaned.length <= max ? cleaned : cleaned.slice(0, max)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanLocalized(value: unknown, max: number): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined
  const out: Record<string, string> = {}
  let count = 0
  for (const [locale, text] of Object.entries(value)) {
    if (count >= 8) break
    if (!/^[a-z]{2}(?:-[A-Z]{2})?$/.test(locale)) continue
    const cleaned = cleanSingleLine(text, max)
    if (cleaned !== undefined) {
      out[locale] = cleaned
      count += 1
    }
  }
  return Object.keys(out).length === 0 ? undefined : out
}

function cleanIntent(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value) || typeof value.kind !== 'string') return undefined
  if (value.kind === 'approval') {
    const approve = cleanSingleLine(value.approve, 200)
    const reject = cleanSingleLine(value.reject, 200)
    if (approve === undefined || reject === undefined) return undefined
    const intent: Record<string, unknown> = { kind: 'approval', approve, reject }
    if (isRecord(value.remember)) {
      const rememberApprove = cleanSingleLine(value.remember.approve, 200)
      const rememberReject = cleanSingleLine(value.remember.reject, 200)
      if (rememberApprove !== undefined && rememberReject !== undefined) {
        intent.remember = { approve: rememberApprove, reject: rememberReject }
      }
    }
    if (isRecord(value.subject)) {
      const name = cleanSingleLine(value.subject.name, 200)
      if (name !== undefined) {
        const subject: Record<string, unknown> = { name }
        if (typeof value.subject.icon === 'string' && value.subject.icon.length <= 4096) {
          const icon = value.subject.icon.trim()
          if (/^https?:\/\//i.test(icon) || /^data:image\//i.test(icon)) subject.icon = icon
        }
        intent.subject = subject
      }
    }
    if (isRecord(value.display)) {
      const display: Record<string, unknown> = {}
      const question = cleanLocalized(value.display.question, 2000)
      if (question !== undefined) display.question = question
      const detail = cleanLocalized(value.display.detail, 4000)
      if (detail !== undefined) display.detail = detail
      const approve = cleanLocalized(value.display.approve, 200)
      if (approve !== undefined) display.approve = approve
      if (Object.keys(display).length > 0) intent.display = display
    }
    return intent
  }
  if (value.kind === 'plan-review') {
    const approve = cleanSingleLine(value.approve, 200)
    if (approve === undefined) return undefined
    const intent: Record<string, unknown> = { kind: 'plan-review', approve }
    const callId = cleanSingleLine(value.callId, 256)
    if (callId !== undefined) intent.callId = callId
    return intent
  }
  return undefined
}

function normalizeQuestionItem(value: unknown, index: number): RemoteQuestionPayload | undefined {
  if (!isRecord(value)) return undefined
  const id = cleanSingleLine(value.id, 128)
  const question = cleanMultiline(value.question, 4096)
  if (id === undefined || question === undefined) return undefined
  const out: RemoteQuestionPayload = { id: id || `q${String(index)}`, question }
  const detail = cleanMultiline(value.detail, 8192)
  if (detail !== undefined) out.detail = detail
  const header = cleanSingleLine(value.header, 256)
  if (header !== undefined) out.header = header
  if (Array.isArray(value.options)) {
    const options: RemoteQuestionOption[] = []
    for (const option of value.options.slice(0, 16)) {
      if (!isRecord(option)) continue
      const label = cleanSingleLine(option.label, 200)
      if (label === undefined) continue
      const item: RemoteQuestionOption = { label }
      const description = cleanSingleLine(option.description, 1000)
      if (description !== undefined) item.description = description
      options.push(item)
    }
    if (options.length > 0) out.options = options
  }
  if (typeof value.multiSelect === 'boolean') out.multiSelect = value.multiSelect
  const intent = cleanIntent(value.intent)
  if (intent !== undefined) out.intent = intent
  return out
}

/** Build a bounded, UI-safe question payload from untrusted peer JSON. */
export function normalizeRemoteQuestions(value: unknown): RemoteQuestionPayload[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > REMOTE_QUESTION_MAX) return undefined
  const size = jsonByteLength(value)
  if (size === undefined || size > REMOTE_QUESTION_BYTES_MAX) return undefined
  const questions: RemoteQuestionPayload[] = []
  const seen = new Set<string>()
  for (let index = 0; index < value.length; index += 1) {
    const item = normalizeQuestionItem(value[index], index)
    if (item === undefined || seen.has(item.id)) return undefined
    seen.add(item.id)
    questions.push(item)
  }
  return questions
}

/** Validate and bound a structured answer returned by the caller Session's UI. */
export function normalizeRemoteAnswer(value: unknown): RemoteQuestionAnswerPayload | undefined {
  if (!isRecord(value) || !Array.isArray(value.answers) || value.answers.length > REMOTE_QUESTION_MAX) return undefined
  const size = jsonByteLength(value)
  if (size === undefined || size > REMOTE_QUESTION_BYTES_MAX) return undefined
  const answers: RemoteQuestionAnswerItem[] = []
  for (const item of value.answers) {
    if (!isRecord(item)) return undefined
    const id = typeof item.id === 'string' && item.id.length > 0 && item.id.length <= 128 ? item.id : undefined
    if (id === undefined || !Array.isArray(item.selected)) return undefined
    const selected: string[] = []
    for (const choice of item.selected) {
      if (typeof choice !== 'string' || choice.length > 200) return undefined
      selected.push(choice)
    }
    const answer: RemoteQuestionAnswerItem = { id, selected }
    if (item.custom !== undefined) {
      if (typeof item.custom !== 'string' || item.custom.length > 4096) return undefined
      answer.custom = item.custom
    }
    answers.push(answer)
  }
  return { answers }
}

export function answerMatchesQuestions(
  questions: readonly RemoteQuestionPayload[],
  answer: RemoteQuestionAnswerPayload,
): boolean {
  if (answer.answers.length !== questions.length) return false
  const byId = new Map(answer.answers.map((item) => [item.id, item]))
  if (byId.size !== questions.length) return false
  return questions.every((question) => {
    const item = byId.get(question.id)
    if (item === undefined) return false
    if (new Set(item.selected).size !== item.selected.length) return false
    if (question.options === undefined) return true
    const allowed = new Set(question.options.map((option) => option.label))
    if (!item.selected.every((selected) => allowed.has(selected))) return false
    if (question.multiSelect !== true && item.selected.length > 1) return false
    return true
  })
}

export function isJsonSafeQuestionPayload(value: unknown): boolean {
  return isJsonValue(value)
}
