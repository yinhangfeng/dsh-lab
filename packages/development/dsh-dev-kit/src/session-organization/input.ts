import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'

/**
 * Origins the Host does not list as sidebar rows, so session organization leaves them alone.
 *
 * `rewind` is deliberately absent: the Host says "a `rewind` child is listed and used like an
 * ordinary Session", and its own list filter excludes only `subagent` and `side`. A rewind child
 * is what a user gets by retracting a message and continuing — excluding it would silently drop
 * their ordinary Sessions from every batch.
 */
export const NON_ORDINARY_ORIGINS = ['subagent', 'side'] as const
export type NonOrdinaryOrigin = (typeof NON_ORDINARY_ORIGINS)[number]
/** Whether a raw origin value is one this model must skip. */
export function isNonOrdinaryOrigin(value: unknown): value is NonOrdinaryOrigin {
  return typeof value === 'string' && (NON_ORDINARY_ORIGINS as readonly string[]).includes(value)
}

export const ORGANIZATION_INPUT_BYTES = 32 * 1024
export const ORGANIZATION_INPUT_SLOTS = Object.freeze({
  recent: 6,
  assistants: 2,
  sources: 8,
  blocks: 64,
  replacements: 8,
})

export interface OrganizationInputFragment {
  readonly seq: number
  readonly text: string
  readonly sourceSeqs: readonly number[]
  readonly copied: boolean
  readonly inherited: boolean
  readonly truncated: boolean
}
export interface OrganizationInputTitle {
  readonly title: string
  readonly eventSeq: number
  readonly source:
    | { readonly kind: 'user' | 'fallback' }
    | {
        readonly kind: 'provider'
        readonly provider: string
        readonly model?: { readonly provider: string; readonly model: string }
      }
}
export interface OrganizationInputState {
  readonly schemaVersion: 1
  /** Text budget; final JSON framing is independently capped by prompt preparation. */
  readonly maxInputBytes: number
  readonly inheritedEventCount: number
  readonly isSeeded: boolean
  /** A seeded header without its exact cut cannot distinguish inherited from own canonical input. */
  readonly unknownSeedPrefix: boolean
  /** Derived exact-seq exclusion fences; never numeric intervals inferred from surface endpoints. */
  readonly replacedRanges: readonly { readonly startSeq: number; readonly endSeq: number }[]
  /** Conservatively omit older input after a replacement span leaves the bounded window. */
  readonly excludedBefore: number
  readonly origin: NonOrdinaryOrigin | null
  readonly first: OrganizationInputFragment | null
  readonly recent: readonly OrganizationInputFragment[]
  readonly assistants: readonly OrganizationInputFragment[]
  /** Only independent source.kind=user text advances these; copies do not. */
  readonly humanWatermark: number | null
  readonly ownHumanWatermark: number | null
  readonly route: { readonly provider: string; readonly model: string } | null
  readonly routeSeq: number | null
  readonly agentPreset: string | null
  readonly title: OrganizationInputTitle | null
  /** Sticky notice: evicted, replaced or shortened context cannot be reconstructed here. */
  readonly truncated: boolean
}

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8')
const sequence = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).every((key) => keys.includes(key))
const identity = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && !value.includes('\0')
const wellFormed = (value: string): boolean =>
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)
const validBudget = (value: unknown): value is number => sequence(value) && value >= 128 && value <= 1024 * 1024
const fragmentBytes = (state: OrganizationInputState): number => Math.floor(state.maxInputBytes / 10)

/** Preserve code points, repairing isolated surrogates instead of returning broken UTF-16. */
export function truncateOrganizationText(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('Invalid organization text budget')
  let used = 0,
    result = '',
    consumed = 0,
    repaired = false
  for (const point of text) {
    const safe = wellFormed(point) ? point : '\uFFFD'
    const size = bytes(safe)
    if (used + size > maxBytes) break
    result += safe
    used += size
    consumed += point.length
    repaired ||= safe !== point
  }
  return { text: result, truncated: repaired || consumed < text.length }
}

export function createOrganizationInput(
  header?: Pick<SessionHeader, 'isSeeded' | 'origin' | 'agentPreset'>,
  inheritedEventCount?: number,
  maxInputBytes = ORGANIZATION_INPUT_BYTES,
): OrganizationInputState {
  const cut = inheritedEventCount ?? 0
  if (!validBudget(maxInputBytes) || !sequence(cut)) throw new Error('Invalid organization input bounds')
  const unknownSeedPrefix = header?.isSeeded === true && inheritedEventCount === undefined
  return {
    schemaVersion: 1,
    maxInputBytes,
    inheritedEventCount: cut,
    isSeeded: header?.isSeeded ?? false,
    unknownSeedPrefix,
    replacedRanges: [],
    excludedBefore: 0,
    // Only the origins this model skips are recorded; a rewind child is ordinary, so it reads null.
    origin: isNonOrdinaryOrigin(header?.origin) ? header.origin : null,
    first: null,
    recent: [],
    assistants: [],
    humanWatermark: null,
    ownHumanWatermark: null,
    route: null,
    routeSeq: null,
    agentPreset: identity(header?.agentPreset) ? header.agentPreset : null,
    title: null,
    truncated: unknownSeedPrefix,
  }
}

/** Work is bounded by text bytes and fixed block slots, not the event's content-array length. */
function visibleText(
  content: readonly { readonly type: string; readonly text?: string }[],
  budget: number,
): { text: string; truncated: boolean } {
  let text = '',
    truncated = false,
    visited = 0
  for (const block of content) {
    if (visited++ >= ORGANIZATION_INPUT_SLOTS.blocks) {
      truncated = true
      break
    }
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    const prefix = text.length === 0 ? '' : '\n'
    const piece = truncateOrganizationText(prefix + block.text, Math.max(0, budget - bytes(text)))
    text += piece.text
    truncated ||= piece.truncated
    if (bytes(text) >= budget) {
      truncated ||= visited < content.length
      break
    }
  }
  return { text, truncated }
}

function humanFragments(state: OrganizationInputState): readonly OrganizationInputFragment[] {
  return state.first === null ? state.recent : [state.first, ...state.recent]
}

function titleOf(data: unknown, eventSeq: number): OrganizationInputTitle | null {
  if (!record(data) || typeof data.title !== 'string' || !record(data.source)) return null
  if (data.title.length > 512 || bytes(data.title) > 512 || data.title.trim().length === 0 || !wellFormed(data.title))
    return null
  const title = data.title
  const kind = data.source.kind
  if (kind === 'user' || kind === 'fallback') return { title, eventSeq, source: { kind } }
  if (kind !== 'provider' || !identity(data.source.provider)) return null
  const model = data.source.model
  if (model !== undefined && (!record(model) || !identity(model.provider) || !identity(model.model))) return null
  return {
    title,
    eventSeq,
    source: {
      kind,
      provider: data.source.provider,
      ...(record(model) && identity(model.provider) && identity(model.model)
        ? { model: { provider: model.provider, model: model.model } }
        : {}),
    },
  }
}

/** Pure projection transition. Never reads Session/history or schedules work. */
export function reduceOrganizationInput(state: OrganizationInputState, event: SessionEvent): OrganizationInputState {
  const evt = event as SessionEvent & { readonly type: string }
  // Adjacent public packages augment SessionEventMap; inspect extension payloads defensively.
  if ((evt.type as string) === 'session/title') {
    if (state.title !== null && event.seq <= state.title.eventSeq) return state
    const title = titleOf(event.data, event.seq)
    return title === null ? state : { ...state, title }
  }
  if ((evt.type as string) === 'agent-preset/selected') {
    const data: unknown = event.data
    if (!record(data) || !identity(data.agentPreset) || data.agentPreset === state.agentPreset) return state
    return { ...state, agentPreset: data.agentPreset }
  }
  if (event.type === 'request/header') {
    if (state.routeSeq !== null && event.seq <= state.routeSeq) return state
    const { provider, model } = event.data.header.config
    return { ...state, route: identity(provider) && identity(model) ? { provider, model } : null, routeSeq: event.seq }
  }
  let next = state
  const surface = event.surfaceOp
  if (surface !== undefined && surface !== 'append') {
    // Core ranges are positions in state.nodes, not numeric seq intervals: 10 -> 5 can be valid.
    // Every shadowed node is cited, but citations may include extras. Use that bounded superset
    // conservatively; without it the omitted surface order is unknown, so retire the old prefix.
    const cited = event.sourceEventSeqs
    const exact = surface.startSeq === surface.endSeq
    const boundedSources =
      cited !== undefined &&
      cited.length > 0 &&
      cited.length <= ORGANIZATION_INPUT_SLOTS.sources &&
      cited.every((seq) => sequence(seq) && seq < event.seq) &&
      cited.includes(surface.startSeq) &&
      cited.includes(surface.endSeq)
    const excludedSeqs = exact ? [surface.startSeq] : boundedSources ? [...new Set(cited)] : null
    const allExcluded = [
      ...new Set([...state.replacedRanges.map((range) => range.startSeq), ...(excludedSeqs ?? [])]),
    ].sort((a, b) => a - b)
    const dropped = allExcluded.slice(0, Math.max(0, allExcluded.length - ORGANIZATION_INPUT_SLOTS.replacements))
    const excludedBefore =
      excludedSeqs === null
        ? Math.max(state.excludedBefore, event.seq)
        : Math.max(state.excludedBefore, dropped.length > 0 ? dropped.at(-1)! + 1 : 0)
    const ranges = allExcluded
      .slice(-ORGANIZATION_INPUT_SLOTS.replacements)
      .map((seq) => ({ startSeq: seq, endSeq: seq }))
    const survives = (fragment: OrganizationInputFragment): boolean =>
      fragment.seq >= excludedBefore && !allExcluded.includes(fragment.seq)
    const humans = humanFragments(state).filter(survives),
      assistants = state.assistants.filter(survives)
    next = {
      ...state,
      first: humans[0] ?? null,
      recent: humans.slice(1),
      assistants,
      replacedRanges: ranges.slice(-ORGANIZATION_INPUT_SLOTS.replacements),
      excludedBefore,
      truncated: true,
    }
  }
  if (event.type !== 'user/message' && event.type !== 'assistant/message') return next
  const human = event.type === 'user/message'
  const message = human ? event.data : event.data.message
  if (human && message.source.kind !== 'user') return next
  const text = visibleText(message.content, fragmentBytes(state))
  if (text.text.trim().length === 0) return text.truncated ? { ...next, truncated: true } : next
  const cited = event.sourceEventSeqs
  let sourceSeqs: readonly number[] = [event.seq],
    copied = false,
    provenanceTruncated = false
  if (human && cited !== undefined) {
    // source.kind=user remains genuine human input even when provenance is unknown.
    // Only a fully known, unshortened exact copy is proven redundant; never infer humanity from references.
    const known = humanFragments(state)
    if (cited.length === 0 || cited.length > ORGANIZATION_INPUT_SLOTS.sources) provenanceTruncated = true
    else {
      const refs = [...new Set(cited)]
      const originals = refs.map((seq) => known.find((fragment) => fragment.seq === seq))
      const complete = originals.every(
        (fragment): fragment is OrganizationInputFragment => fragment !== undefined && !fragment.truncated,
      )
      if (complete && !text.truncated && originals.map((fragment) => fragment.text).join('\n') === text.text) {
        if (surface === undefined || surface === 'append') return next
        copied = true
        sourceSeqs = [...new Set(originals.flatMap((fragment) => fragment.sourceSeqs))].sort((a, b) => a - b)
        if (sourceSeqs.length > ORGANIZATION_INPUT_SLOTS.sources) {
          sourceSeqs = [event.seq]
          copied = false
          provenanceTruncated = true
        }
      } else provenanceTruncated = !complete
    }
  }
  if (!copied && human && state.humanWatermark !== null && event.seq <= state.humanWatermark) return next
  const fragment: OrganizationInputFragment = {
    seq: event.seq,
    text: text.text,
    sourceSeqs: [...sourceSeqs],
    copied,
    inherited: event.seq < state.inheritedEventCount,
    truncated: text.truncated || provenanceTruncated,
  }
  if (!human) {
    if (next.assistants.some((item) => item.seq === event.seq)) return next
    return {
      ...next,
      assistants: [...next.assistants, fragment].slice(-ORGANIZATION_INPUT_SLOTS.assistants),
      truncated: next.truncated || text.truncated || next.assistants.length >= ORGANIZATION_INPUT_SLOTS.assistants,
    }
  }
  const all = [...humanFragments(next), fragment].sort((a, b) => a.seq - b.seq)
  return {
    ...next,
    first: all[0] ?? null,
    recent: all.slice(1).slice(-ORGANIZATION_INPUT_SLOTS.recent),
    humanWatermark: copied ? state.humanWatermark : event.seq,
    ownHumanWatermark: state.unknownSeedPrefix
      ? null
      : copied || fragment.inherited
        ? state.ownHumanWatermark
        : event.seq,
    truncated: next.truncated || fragment.truncated || all.length > ORGANIZATION_INPUT_SLOTS.recent + 1,
  }
}

/**
 * Supplement a sidecar from the native provider's canonical eligible human messages.
 * Reads only index 0 and the last six slots, never scans a long message array.
 * Replacement fences exclude raw-history originals no longer on the saved surface.
 */
export function withOrganizationTitleMessages(
  state: OrganizationInputState,
  messages: readonly { readonly seq: number; readonly text: string }[],
): OrganizationInputState {
  if (messages.length === 0) return state
  const indices = new Set([0])
  for (let index = Math.max(1, messages.length - ORGANIZATION_INPUT_SLOTS.recent); index < messages.length; index++)
    indices.add(index)
  const previous = humanFragments(state)
  const selected: OrganizationInputFragment[] = []
  let truncated = state.truncated || messages.length > ORGANIZATION_INPUT_SLOTS.recent + 1
  for (const index of indices) {
    const message = messages[index]
    if (!message || !sequence(message.seq) || typeof message.text !== 'string') {
      truncated = true
      continue
    }
    if (
      message.seq < state.excludedBefore ||
      state.replacedRanges.some((range) => message.seq >= range.startSeq && message.seq <= range.endSeq)
    ) {
      truncated = true
      continue
    }
    const text = truncateOrganizationText(message.text, fragmentBytes(state))
    if (text.text.trim().length === 0) {
      truncated ||= text.truncated
      continue
    }
    const known = previous.find((fragment) => fragment.seq === message.seq)
    selected.push({
      seq: message.seq,
      text: text.text,
      sourceSeqs: [...(known?.sourceSeqs ?? [message.seq])],
      copied: known?.copied ?? false,
      inherited: message.seq < state.inheritedEventCount,
      truncated: text.truncated || (known?.truncated ?? false),
    })
    truncated ||= text.truncated
  }
  const unique = selected
    .filter((fragment, index) => selected.findIndex((item) => item.seq === fragment.seq) === index)
    .sort((a, b) => a.seq - b.seq)
  const independent = unique.filter((fragment) => !fragment.copied)
  const latest = independent.at(-1)?.seq ?? null
  const own = independent.filter((fragment) => !fragment.inherited).at(-1)?.seq ?? null
  return {
    ...state,
    first: unique[0] ?? null,
    recent: unique.slice(1),
    humanWatermark: latest === null ? state.humanWatermark : Math.max(state.humanWatermark ?? 0, latest),
    ownHumanWatermark: state.unknownSeedPrefix
      ? null
      : own === null
        ? state.ownHumanWatermark
        : Math.max(state.ownHumanWatermark ?? 0, own),
    truncated,
  }
}

/** Cold initialization belongs to the scheduling/read turn, never a per-event history scan. */
export function foldOrganizationInput(
  events: readonly SessionEvent[],
  initial = createOrganizationInput(),
): OrganizationInputState {
  return events.reduce(reduceOrganizationInput, initial)
}

function validFragment(value: unknown, state: OrganizationInputState): value is OrganizationInputFragment {
  if (!record(value) || !exactKeys(value, ['seq', 'text', 'sourceSeqs', 'copied', 'inherited', 'truncated']))
    return false
  if (
    !sequence(value.seq) ||
    typeof value.text !== 'string' ||
    value.text.length > fragmentBytes(state) ||
    value.text.trim().length === 0 ||
    !wellFormed(value.text) ||
    bytes(value.text) > fragmentBytes(state)
  )
    return false
  if (
    !Array.isArray(value.sourceSeqs) ||
    value.sourceSeqs.length < 1 ||
    value.sourceSeqs.length > ORGANIZATION_INPUT_SLOTS.sources
  )
    return false
  const fragmentSeq = value.seq,
    sources: unknown[] = value.sourceSeqs
  if (
    !sources.every((seq, index) => {
      const previous = sources[index - 1]
      return sequence(seq) && seq <= fragmentSeq && (index === 0 || (sequence(previous) && seq > previous))
    })
  )
    return false
  return (
    typeof value.copied === 'boolean' &&
    typeof value.inherited === 'boolean' &&
    value.inherited === value.seq < state.inheritedEventCount &&
    typeof value.truncated === 'boolean' &&
    (value.copied || (value.sourceSeqs.length === 1 && value.sourceSeqs[0] === value.seq))
  )
}

/** Pure persisted-state admission; no Zod/runtime service is imported. */
export function validOrganizationInput(value: unknown): value is OrganizationInputState {
  if (
    !record(value) ||
    !exactKeys(value, [
      'schemaVersion',
      'maxInputBytes',
      'inheritedEventCount',
      'isSeeded',
      'unknownSeedPrefix',
      'replacedRanges',
      'excludedBefore',
      'origin',
      'first',
      'recent',
      'assistants',
      'humanWatermark',
      'ownHumanWatermark',
      'route',
      'routeSeq',
      'agentPreset',
      'title',
      'truncated',
    ])
  )
    return false
  if (
    value.schemaVersion !== 1 ||
    !validBudget(value.maxInputBytes) ||
    !sequence(value.inheritedEventCount) ||
    typeof value.isSeeded !== 'boolean' ||
    typeof value.unknownSeedPrefix !== 'boolean' ||
    (value.unknownSeedPrefix &&
      (!value.isSeeded ||
        value.inheritedEventCount !== 0 ||
        value.ownHumanWatermark !== null ||
        value.truncated !== true)) ||
    (value.origin !== null && !isNonOrdinaryOrigin(value.origin)) ||
    typeof value.truncated !== 'boolean'
  )
    return false
  const state = value as unknown as OrganizationInputState
  if (
    !sequence(value.excludedBefore) ||
    !Array.isArray(value.replacedRanges) ||
    value.replacedRanges.length > ORGANIZATION_INPUT_SLOTS.replacements ||
    !value.replacedRanges.every(
      (range) =>
        record(range) &&
        exactKeys(range, ['startSeq', 'endSeq']) &&
        sequence(range.startSeq) &&
        sequence(range.endSeq) &&
        range.startSeq === range.endSeq,
    )
  )
    return false
  if (
    !Array.isArray(value.recent) ||
    value.recent.length > ORGANIZATION_INPUT_SLOTS.recent ||
    !Array.isArray(value.assistants) ||
    value.assistants.length > ORGANIZATION_INPUT_SLOTS.assistants
  )
    return false
  if (value.first !== null && !validFragment(value.first, state)) return false
  if (
    !value.recent.every((item) => validFragment(item, state)) ||
    !value.assistants.every((item) => validFragment(item, state))
  )
    return false
  if (value.first === null && value.recent.length > 0) return false
  const humans = humanFragments(state)
  if (
    [...humans, ...state.assistants].some(
      (item) =>
        item.seq < state.excludedBefore ||
        state.replacedRanges.some((range) => item.seq >= range.startSeq && item.seq <= range.endSeq),
    )
  )
    return false
  if (humans.some((item, index) => index > 0 && item.seq <= humans[index - 1]!.seq)) return false
  if (state.assistants.some((item, index) => index > 0 && item.seq <= state.assistants[index - 1]!.seq)) return false
  if (
    (value.humanWatermark !== null && !sequence(value.humanWatermark)) ||
    (value.ownHumanWatermark !== null &&
      (!sequence(value.ownHumanWatermark) ||
        value.ownHumanWatermark < state.inheritedEventCount ||
        value.humanWatermark === null ||
        value.ownHumanWatermark > state.humanWatermark!))
  )
    return false
  if (humans.some((item) => item.sourceSeqs.some((seq) => state.humanWatermark === null || seq > state.humanWatermark)))
    return false
  if (
    value.route !== null &&
    (!record(value.route) ||
      !exactKeys(value.route, ['provider', 'model']) ||
      !identity(value.route.provider) ||
      !identity(value.route.model))
  )
    return false
  if (value.routeSeq !== null && !sequence(value.routeSeq)) return false
  if (value.route !== null && value.routeSeq === null) return false
  if (value.agentPreset !== null && !identity(value.agentPreset)) return false
  if (value.title !== null) {
    if (
      !record(value.title) ||
      !exactKeys(value.title, ['title', 'eventSeq', 'source']) ||
      !sequence(value.title.eventSeq)
    )
      return false
    const admitted = titleOf(value.title, value.title.eventSeq)
    if (admitted === null || admitted.title !== value.title.title || admitted.title.trim().length === 0) return false
    const source = value.title.source
    if (!record(source) || !exactKeys(source, source.kind === 'provider' ? ['kind', 'provider', 'model'] : ['kind']))
      return false
    if (source.model !== undefined && (!record(source.model) || !exactKeys(source.model, ['provider', 'model'])))
      return false
  }
  return true
}
