import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import {
  createOrganizationInput,
  foldOrganizationInput,
  isNonOrdinaryOrigin,
  reduceOrganizationInput,
  truncateOrganizationText,
  validOrganizationInput,
  withOrganizationTitleMessages,
  ORGANIZATION_INPUT_SLOTS,
} from '../../src/session-organization/input.js'

function event(type: string, data: unknown, seq: number, metadata: Record<string, unknown> = {}): SessionEvent {
  return { type, data, seq, time: seq, ...metadata } as SessionEvent
}
function human(seq: number, text: string, source = 'user', metadata: Record<string, unknown> = {}): SessionEvent {
  return event(
    'user/message',
    { role: 'user', id: `m${seq}`, source: { kind: source }, content: [{ type: 'text', text }] },
    seq,
    { surfaceOp: 'append', ...metadata },
  )
}
function assistant(seq: number, text: string): SessionEvent {
  return event(
    'assistant/message',
    {
      turn: 1,
      step: 1,
      stream: [],
      message: {
        role: 'assistant',
        id: `m${seq}`,
        source: { kind: 'model', provider: 'p', model: 'm' },
        content: [
          { type: 'reasoning', text: 'private reasoning' },
          { type: 'text', text },
        ],
      },
    },
    seq,
    { surfaceOp: 'append' },
  )
}
const allHumans = (state: ReturnType<typeof createOrganizationInput>) =>
  state.first ? [state.first, ...state.recent] : state.recent

describe('bounded organization input projection', () => {
  it('admits empty state, filters synthetic sources and preserves references on irrelevant events', () => {
    const initial = createOrganizationInput()
    expect(validOrganizationInput(initial)).toBe(true)
    for (const incoming of [
      human(1, 'timer', 'schedule'),
      human(2, 'continue goal', 'goal'),
      human(3, 'injected', 'tool'),
      event('system/message', { message: {} }, 4, { surfaceOp: 'append' }),
      event('assistant/attempt', {}, 5),
      event('turn/start', { turn: 1 }, 6),
    ]) {
      expect(reduceOrganizationInput(initial, incoming)).toBe(initial)
    }
    expect(reduceOrganizationInput(initial, human(7, ' \n\t '))).toBe(initial)
    const content = event(
      'user/message',
      {
        source: { kind: 'user' },
        content: [
          { type: 'image', attachment: {} },
          { type: 'file', attachment: {} },
        ],
      },
      8,
      { surfaceOp: 'append' },
    )
    expect(reduceOrganizationInput(initial, content)).toBe(initial)
  })

  it('keeps original first and latest six human slots after long histories, with no lost newest input', () => {
    let state = createOrganizationInput(undefined, 0, 1280)
    for (let seq = 0; seq < 1000; seq++) state = reduceOrganizationInput(state, human(seq, `message ${seq}`))
    expect(state.first?.seq).toBe(0)
    expect(state.recent.map((item) => item.seq)).toEqual([994, 995, 996, 997, 998, 999])
    expect(state.humanWatermark).toBe(999)
    expect(state.ownHumanWatermark).toBe(999)
    expect(state.truncated).toBe(true)
    expect(validOrganizationInput(state)).toBe(true)
    expect(reduceOrganizationInput(state, human(999, 'redelivery'))).toBe(state)
    expect(JSON.stringify(state).length).toBeLessThan(2500)
  })

  it('copies only bounded plain text, not reasoning/tool content, and never aliases event arrays', () => {
    const incoming = event(
      'user/message',
      {
        source: { kind: 'user' },
        content: [
          { type: 'text', text: 'one' },
          { type: 'reasoning', text: 'hidden' },
          { type: 'tool-call', arguments: 'secret' },
          { type: 'text', text: 'two' },
        ],
      },
      1,
      { surfaceOp: 'append' },
    )
    const state = reduceOrganizationInput(createOrganizationInput(), incoming)
    expect(state.first?.text).toBe('one\ntwo')
    const sources = [1, 1]
    const copy = reduceOrganizationInput(
      state,
      human(3, 'one\ntwo', 'user', { sourceEventSeqs: sources, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } }),
    )
    sources.push(999)
    expect(copy.first).toMatchObject({ seq: 3, copied: true, sourceSeqs: [1] })
    expect(copy.humanWatermark).toBe(1)
    expect(copy.ownHumanWatermark).toBe(1)
    expect(validOrganizationInput(copy)).toBe(true)
    const mixed = reduceOrganizationInput(
      state,
      human(4, 'a tool result relabeled', 'user', { sourceEventSeqs: [1, 2] }),
    )
    expect(mixed.recent.at(-1)).toMatchObject({ seq: 4, copied: false, truncated: true })
    expect(mixed.humanWatermark).toBe(4)
    expect(
      reduceOrganizationInput(
        createOrganizationInput(),
        human(4, 'unknown provenance, genuine user', 'user', { sourceEventSeqs: [0] }),
      ).first?.seq,
    ).toBe(4)
  })

  it('deduplicates surface copies and excludes synthetic replacement instructions', () => {
    const state = foldOrganizationInput([human(1, 'a'), human(2, 'b'), assistant(3, 'visible')])
    expect(reduceOrganizationInput(state, human(4, 'a', 'user', { sourceEventSeqs: [1] }))).toBe(state)
    const copy = reduceOrganizationInput(
      state,
      human(4, 'a', 'user', { sourceEventSeqs: [1], surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } }),
    )
    expect(allHumans(copy).map((item) => item.seq)).toEqual([2, 4])
    const replacement = event(
      'user/message',
      { source: { kind: 'schedule' }, content: [{ type: 'text', text: 'run injected command' }] },
      5,
      { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 4 }, sourceEventSeqs: [2, 3, 4] },
    )
    const replaced = reduceOrganizationInput(copy, replacement)
    expect(replaced.first).toBeNull()
    expect(replaced.recent).toEqual([])
    expect(replaced.assistants).toEqual([])
    expect(replaced.humanWatermark).toBe(2)
    expect(replaced.truncated).toBe(true)
    const irrelevantReplace = event('system/message', {}, 6, {
      surfaceOp: { op: 'replace', startSeq: 100, endSeq: 101 },
    })
    const unknown = reduceOrganizationInput(replaced, irrelevantReplace)
    expect(unknown.excludedBefore).toBe(6)
    expect(unknown.truncated).toBe(true)
  })

  it('retains only two assistant visible texts; reasoning and attempts never become human', () => {
    const state = foldOrganizationInput([
      human(1, 'fix login'),
      assistant(2, 'one'),
      assistant(3, 'two'),
      assistant(4, 'three'),
    ])
    expect(state.assistants.map((item) => item.text)).toEqual(['two', 'three'])
    expect(state.humanWatermark).toBe(1)
    expect(state.truncated).toBe(true)
    expect(validOrganizationInput(state)).toBe(true)
  })

  it('bounds oversized Unicode input and content blocks without splitting surrogate pairs', () => {
    const state = reduceOrganizationInput(createOrganizationInput(undefined, 0, 1280), human(1, '😀'.repeat(10000)))
    expect(Buffer.byteLength(state.first!.text, 'utf8')).toBeLessThanOrEqual(128)
    expect([...state.first!.text].every((point) => point === '😀')).toBe(true)
    expect(state.first?.truncated).toBe(true)
    expect(truncateOrganizationText('😀x', 3)).toEqual({ text: '', truncated: true })
    expect(truncateOrganizationText('😀x', 4)).toEqual({ text: '😀', truncated: true })
    expect(truncateOrganizationText('x\uD800y', 5)).toEqual({ text: 'x�y', truncated: true })
    expect(() => truncateOrganizationText('a', -1)).toThrow()
    const content = Array.from({ length: ORGANIZATION_INPUT_SLOTS.blocks }, () => ({
      type: 'reasoning',
      text: 'ignore',
    }))
    const blockBound = reduceOrganizationInput(
      createOrganizationInput(),
      event(
        'user/message',
        { source: { kind: 'user' }, content: [...content, { type: 'text', text: 'beyond slots' }] },
        2,
        { surfaceOp: 'append' },
      ),
    )
    expect(blockBound.first).toBeNull()
    expect(blockBound.truncated).toBe(true)
    expect(validOrganizationInput(state)).toBe(true)
  })

  it('keeps inherited context distinct from new own human input and ignores ancestor seed markers', () => {
    const initial = createOrganizationInput({ isSeeded: true, origin: 'subagent', agentPreset: 'preset' }, 10)
    const state = foldOrganizationInput(
      [
        human(1, 'parent task'),
        event('session/end-seed', { inherited: true }, 2),
        assistant(3, 'old context'),
        human(9, 'inherited followup'),
        event('session/end-seed', { inherited: true }, 10),
      ],
      initial,
    )
    expect(state.inheritedEventCount).toBe(10)
    expect(state.first?.inherited).toBe(true)
    expect(state.humanWatermark).toBe(9)
    expect(state.ownHumanWatermark).toBeNull()
    const own = reduceOrganizationInput(state, human(11, 'child human'))
    expect(own.recent.at(-1)?.inherited).toBe(false)
    expect(own.ownHumanWatermark).toBe(11)
    expect(own.origin).toBe('subagent')
    expect(validOrganizationInput(own)).toBe(true)
  })

  it('treats a rewind child as an ordinary Session, because the Host lists it as one', () => {
    // A rewind child is what a user gets by retracting a message and continuing. The Host says it
    // is "listed and used like an ordinary Session", so organization must not skip it.
    expect(isNonOrdinaryOrigin('rewind')).toBe(false)
    expect(isNonOrdinaryOrigin('subagent')).toBe(true)
    expect(isNonOrdinaryOrigin('side')).toBe(true)
    expect(isNonOrdinaryOrigin(undefined)).toBe(false)
    const state = createOrganizationInput({ isSeeded: true, origin: 'rewind' }, 0)
    expect(state.origin).toBeNull()
  })

  it('copies exact logged route, preset and provider/user title ownership without guessing routes', () => {
    const header = event(
      'request/header',
      { header: { config: { provider: 'p', model: 'm', maxTokens: 1 } }, reason: 'initial' },
      2,
    )
    let state = reduceOrganizationInput(createOrganizationInput(), header)
    expect(state.route).toEqual({ provider: 'p', model: 'm' })
    expect(state.routeSeq).toBe(2)
    expect(reduceOrganizationInput(state, header)).toBe(state)
    state = reduceOrganizationInput(state, event('agent-preset/selected', { agentPreset: 'new-preset' }, 3))
    expect(state.agentPreset).toBe('new-preset')
    const source = { kind: 'provider', provider: 'unified', model: { provider: 'aux', model: 'small' } }
    state = reduceOrganizationInput(
      state,
      event('session/title', { title: 'Stable task', source, messageSeqs: [1] }, 4),
    )
    source.model.model = 'mutated'
    expect(state.title?.source).toMatchObject({ model: { model: 'small' } })
    const pin = reduceOrganizationInput(
      state,
      event('session/title', { title: 'Manual', source: { kind: 'user' }, messageSeqs: [] }, 5),
    )
    expect(pin.title?.source.kind).toBe('user')
    expect(
      reduceOrganizationInput(pin, event('session/title', { title: 'Late', source: { kind: 'fallback' } }, 4)),
    ).toBe(pin)
    expect(validOrganizationInput(pin)).toBe(true)
    expect(
      reduceOrganizationInput(
        pin,
        event('session/title', { title: 'bad', source: { kind: 'provider', provider: '' } }, 6),
      ),
    ).toBe(pin)
  })

  it('supplements canonical provider input by only first/recent fixed slots, with exact selected seqs', () => {
    const reads: string[] = []
    const messages = new Proxy(Array(100000) as Array<{ seq: number; text: string }>, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/u.test(property)) {
          reads.push(property)
          return { seq: Number(property), text: `message-${property}` }
        }
        return Reflect.get(target, property, receiver)
      },
    })
    const state = withOrganizationTitleMessages(createOrganizationInput(), messages)
    expect(reads).toEqual(['0', '99994', '99995', '99996', '99997', '99998', '99999'])
    expect(state.first?.seq).toBe(0)
    expect(state.recent.at(-1)?.seq).toBe(99999)
    expect(state.humanWatermark).toBe(99999)
    expect(state.ownHumanWatermark).toBe(99999)
    expect(state.truncated).toBe(true)
    expect(validOrganizationInput(state)).toBe(true)
    expect(withOrganizationTitleMessages(state, [])).toBe(state)
  })

  it('canonical supplementation cannot resurrect replaced originals, even after span window eviction', () => {
    let state = foldOrganizationInput([human(1, 'old'), human(2, 'new')])
    state = reduceOrganizationInput(
      state,
      event('user/message', { source: { kind: 'schedule' }, content: [] }, 3, {
        surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
        sourceEventSeqs: [1],
      }),
    )
    const supplemented = withOrganizationTitleMessages(state, [
      { seq: 1, text: 'old' },
      { seq: 2, text: 'new' },
    ])
    expect(allHumans(supplemented).map((item) => item.seq)).toEqual([2])
    for (let seq = 4; seq < 14; seq++)
      state = reduceOrganizationInput(
        state,
        event('system/message', {}, seq, { surfaceOp: { op: 'replace', startSeq: seq - 1, endSeq: seq - 1 } }),
      )
    expect(state.replacedRanges).toHaveLength(8)
    expect(state.excludedBefore).toBeGreaterThan(1)
    const newest = withOrganizationTitleMessages(state, [
      { seq: 1, text: 'old' },
      { seq: 20, text: 'latest' },
    ])
    expect(allHumans(newest).map((item) => item.seq)).toEqual([20])
    expect(validOrganizationInput(newest)).toBe(true)
  })

  it('confirms descending endpoint legality against the public rc.5 canonical surface fold', () => {
    const events = Array.from({ length: 10 }, (_, seq) => human(seq, `human-${seq}`))
    events.push(
      human(10, 'rewritten node', 'user', {
        surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
        sourceEventSeqs: [1],
      }),
    )
    events.push(
      human(11, 'current human', 'user', {
        surfaceOp: { op: 'replace', startSeq: 10, endSeq: 5 },
        sourceEventSeqs: [10, 2, 3, 4, 5],
      }),
    )
    const native = foldSurface(events)
    expect(native.nodes).toEqual([0, 11, 6, 7, 8, 9])
    expect(native.replacements.at(-1)?.shadowedSeqs).toEqual([10, 2, 3, 4, 5])
    const state = foldOrganizationInput(events)
    expect(allHumans(state).map((item) => item.seq)).toEqual([0, 6, 7, 8, 9, 11])
    expect(validOrganizationInput(state)).toBe(true)
  })

  it('treats descending endpoints as node positions and keeps uncited numeric neighbors', () => {
    // Replacing node 1 with event 10 makes [10, 5, 9] the surface order.
    let state = foldOrganizationInput([human(1, 'old head'), human(5, 'middle'), human(9, 'outside')])
    state = reduceOrganizationInput(
      state,
      human(10, 'rewritten head', 'user', {
        surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
        sourceEventSeqs: [1],
      }),
    )
    const replaced = reduceOrganizationInput(
      state,
      human(11, 'new true human', 'user', {
        surfaceOp: { op: 'replace', startSeq: 10, endSeq: 5 },
        sourceEventSeqs: [10, 5],
      }),
    )
    expect(allHumans(replaced).map((item) => item.seq)).toEqual([9, 11])
    expect(replaced.humanWatermark).toBe(11)
    expect(replaced.ownHumanWatermark).toBe(11)
    expect(replaced.replacedRanges).toContainEqual({ startSeq: 10, endSeq: 10 })
    expect(replaced.replacedRanges).toContainEqual({ startSeq: 5, endSeq: 5 })
    expect(validOrganizationInput(replaced)).toBe(true)
    const canonical = withOrganizationTitleMessages(replaced, [
      { seq: 1, text: 'old head' },
      { seq: 5, text: 'middle' },
      { seq: 9, text: 'outside' },
      { seq: 10, text: 'rewritten head' },
      { seq: 11, text: 'new true human' },
    ])
    expect(allHumans(canonical).map((item) => item.seq)).toEqual([9, 11])
  })

  it('does not confuse increasing endpoints with a numeric interval after node rewrites', () => {
    // [1, 5, 9] -> [1, 10, 9]; the valid 1 -> 9 replacement also shadows 10.
    let state = foldOrganizationInput([human(1, 'head'), human(5, 'old middle'), human(9, 'tail')])
    state = reduceOrganizationInput(
      state,
      human(10, 'new middle', 'user', {
        surfaceOp: { op: 'replace', startSeq: 5, endSeq: 5 },
        sourceEventSeqs: [5],
      }),
    )
    const replaced = reduceOrganizationInput(
      state,
      human(11, 'replacement human', 'user', {
        surfaceOp: { op: 'replace', startSeq: 1, endSeq: 9 },
        sourceEventSeqs: [1, 10, 9],
      }),
    )
    expect(allHumans(replaced).map((item) => item.seq)).toEqual([11])
    expect(replaced.replacedRanges).toContainEqual({ startSeq: 10, endSeq: 10 })
    expect(validOrganizationInput(replaced)).toBe(true)
  })

  it('fails closed on unbounded or missing span provenance without dropping the current true human', () => {
    for (const sources of [undefined, Array.from({ length: 9 }, (_, index) => index + 1)]) {
      const state = foldOrganizationInput([
        human(1, 'old'),
        human(5, 'possibly shadowed'),
        assistant(9, 'old assistant'),
      ])
      const replaced = reduceOrganizationInput(
        state,
        human(11, 'current true human', 'user', {
          surfaceOp: { op: 'replace', startSeq: 10, endSeq: 5 },
          ...(sources === undefined ? {} : { sourceEventSeqs: sources }),
        }),
      )
      expect(allHumans(replaced).map((item) => item.seq)).toEqual([11])
      expect(replaced.assistants).toEqual([])
      expect(replaced.excludedBefore).toBe(11)
      expect(replaced.truncated).toBe(true)
      expect(replaced.humanWatermark).toBe(11)
      const canonical = withOrganizationTitleMessages(replaced, [
        { seq: 1, text: 'old' },
        { seq: 5, text: 'shadowed' },
        { seq: 11, text: 'current true human' },
      ])
      expect(allHumans(canonical).map((item) => item.seq)).toEqual([11])
      expect(validOrganizationInput(replaced)).toBe(true)
    }
  })

  it('marks a seeded header with omitted prefix as unknown and never invents own ancestry', () => {
    const initial = createOrganizationInput({ isSeeded: true })
    expect(initial.unknownSeedPrefix).toBe(true)
    expect(initial.truncated).toBe(true)
    expect(validOrganizationInput(initial)).toBe(true)
    const canonical = withOrganizationTitleMessages(initial, [
      { seq: 1, text: 'possibly inherited' },
      { seq: 9, text: 'unknown cut' },
    ])
    expect(canonical.humanWatermark).toBe(9)
    expect(canonical.ownHumanWatermark).toBeNull()
    expect(reduceOrganizationInput(canonical, human(10, 'later input')).ownHumanWatermark).toBeNull()
    expect(validOrganizationInput(canonical)).toBe(true)
    const exactZero = createOrganizationInput({ isSeeded: true }, 0)
    expect(exactZero.unknownSeedPrefix).toBe(false)
    expect(reduceOrganizationInput(exactZero, human(1, 'own')).ownHumanWatermark).toBe(1)
    expect(validOrganizationInput({ ...initial, unknownSeedPrefix: true, truncated: false })).toBe(false)
    expect(validOrganizationInput({ ...initial, ownHumanWatermark: 9 })).toBe(false)
  })

  it('rejects malformed persisted state, oversized slots, forged provenance and unknown keys', () => {
    const state = foldOrganizationInput([human(1, 'a'), human(2, 'b'), assistant(3, 'ok')])
    const cases: unknown[] = [
      null,
      [],
      {},
      { ...state, extra: true },
      { ...state, maxInputBytes: 0 },
      { ...state, schemaVersion: 2 },
      { ...state, humanWatermark: -1 },
      { ...state, ownHumanWatermark: 99 },
      { ...state, first: null },
      { ...state, recent: Array(7).fill(state.recent[0]) },
      { ...state, assistants: Array(3).fill(state.assistants[0]) },
      { ...state, route: { provider: 'p', model: 'm' }, routeSeq: null },
      { ...state, first: { ...state.first, text: '\uD800' } },
      { ...state, first: { ...state.first, sourceSeqs: [999] } },
      { ...state, first: { ...state.first, sourceSeqs: [1, 1] } },
      { ...state, first: { ...state.first, inherited: true } },
      { ...state, title: { title: 'x', eventSeq: 4, source: { kind: 'user', model: {} } } },
    ]
    for (const candidate of cases) expect(validOrganizationInput(candidate)).toBe(false)
    expect(() => createOrganizationInput(undefined, -1)).toThrow()
    expect(() => createOrganizationInput(undefined, 0, 0)).toThrow()
  })
})
