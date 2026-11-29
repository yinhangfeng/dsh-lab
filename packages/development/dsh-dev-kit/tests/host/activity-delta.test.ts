import { describe, expect, it } from 'vitest'
import { ActivityCollector, initialActivity, type ActivityFact } from '../../src/directory-activity/activity.ts'
import type { ExecutionReceipt, SessionSource, SourceEvent } from '../../src/types.ts'

/**
 * The directory index consumes `ActivityCollector`'s change delta instead of re-scanning
 * every fact. These tests pin the contract that matters: whenever a fact's paths or write
 * proof change, the collector must report that fact. A missed report silently drops a
 * directory from the menu, which no end-to-end assertion reliably catches.
 */
const source: SessionSource = {
  sessionId: 's',
  workspaceRoot: '/w',
  inheritedEventCount: 0,
  sourceThroughSeq: 0,
  events: [],
}

function drain(collector: ActivityCollector): ActivityFact[] {
  const out: ActivityFact[] = []
  for (;;) {
    const fact = collector.nextTouched()
    if (fact === undefined) return out
    out.push(fact)
  }
}

const keys = (facts: ActivityFact[]): string[] => facts.map((fact) => fact.key).sort()

function call(seq: number, callId: string, name: string, file: string): SourceEvent {
  return {
    seq,
    time: seq,
    type: 'tool/call',
    data: { callId, name, arguments: JSON.stringify({ file_path: file }) },
  }
}

function receipt(callId: string, tool: string, paths: Array<[string, string]>, extra: Partial<ExecutionReceipt> = {}) {
  return {
    callId,
    rootCallId: callId,
    tool,
    sourceSeq: 1,
    time: 1,
    status: 'confirmed' as const,
    incompleteShell: false,
    paths: paths.map(([inputPath, path]) => ({ inputPath, path, evidence: 'file-path' as const })),
    ...extra,
  }
}

/** A collector whose initial (empty) state has already been consumed by a full scan. */
function fresh(maxFacts = 1000): ActivityCollector {
  const collector = new ActivityCollector(initialActivity(source), maxFacts)
  collector.allFacts()
  return collector
}

describe('ActivityCollector change delta', () => {
  it('reports a fact created by a working-directory change', () => {
    const collector = fresh()
    collector.accept({ seq: 1, time: 1, type: 'working-directory/change', data: { cwd: '/w/sub' } })
    expect(keys(drain(collector))).toEqual(['cwd:1'])
  })

  it('reports a fact created when a call is finalized', () => {
    const collector = fresh()
    collector.accept(call(1, 'a', 'read', '/w/f.txt'))
    // The call alone is transient; the fact exists once the outcome is folded in.
    collector.final(collector.calls.get('a')!, { isError: false, value: { path: '/w/f.txt' } })
    expect(keys(drain(collector))).toEqual(['call:a'])
  })

  it('reports a fact whose result appended a path', () => {
    const collector = fresh()
    collector.accept(call(1, 'a', 'read', '/w/f.txt'))
    drain(collector)
    // First receipt establishes the confirmed fact...
    collector.acceptReceipt(receipt('a', 'read', [['/w/f.txt', '/w/f.txt']]))
    drain(collector)
    // ...a later receipt for the same call adds a path without a new sourceSeq.
    collector.acceptReceipt(
      receipt('a', 'read', [
        ['/w/f.txt', '/w/f.txt'],
        ['/w/g.txt', '/w/g.txt'],
      ]),
    )
    expect(keys(drain(collector))).toEqual(['call:a'])
    expect(collector.factByKey('call:a')?.paths.map((use) => use.path)).toContain('/w/g.txt')
  })

  it('reports a fact whose path gained write proof', () => {
    const collector = fresh()
    // First receipt records the path as a plain read...
    collector.acceptReceipt(receipt('w', 'write', [['/w/f.txt', '/w/f.txt']]))
    drain(collector)
    expect(collector.factByKey('call:w')?.paths[0]?.written).not.toBe(true)
    // ...the canonical outcome then proves the mutation on the same path.
    collector.acceptReceipt({
      ...receipt('w', 'write', [['/w/f.txt', '/w/f.txt']]),
      completedTime: 10,
      paths: [{ inputPath: '/w/f.txt', path: '/w/f.txt', evidence: 'file-path', written: true }],
    })
    expect(collector.factByKey('call:w')?.paths[0]?.written).toBe(true)
    expect(keys(drain(collector))).toEqual(['call:w'])
  })

  it('reports a supplemental fact written at an older sourceSeq', () => {
    const collector = fresh()
    // A late result for a call the fact log never recorded lands as a `paths:` overlay
    // whose sourceSeq is older than everything already scanned.
    collector.accept(call(5, 'later', 'read', '/w/later.txt'))
    drain(collector)
    collector.acceptReceipt(receipt('ghost', 'read', [['/w/ghost.txt', '/w/ghost.txt']], { sourceSeq: 1 }))
    const delta = drain(collector)
    expect(delta.length).toBeGreaterThan(0)
    expect(delta.every((fact) => fact.sourceSeq <= 5)).toBe(true)
  })

  it('does not repeat a fact that has not changed', () => {
    const collector = fresh()
    collector.accept(call(1, 'a', 'read', '/w/f.txt'))
    drain(collector)
    // Nothing mutates the fact, so the delta stays empty.
    collector.accept({ seq: 2, time: 2, type: 'assistant/message', data: { text: 'x' } })
    expect(drain(collector)).toEqual([])
  })

  it('keeps identity refusal permanent after receipt eviction, retention and freed cache slots', () => {
    for (const maxFacts of [1000, 512]) {
      const state = initialActivity(source)
      state.resolutions = Object.fromEntries(
        Array.from({ length: 24_096 }, (_, index) => [
          `old${index}`,
          { path: '/old', inputPath: '/old', presence: 'unresolved' as const, resolved: false },
        ]),
      )
      const collector = new ActivityCollector(state, maxFacts)
      collector.acceptReceipt(receipt('refused', 'write', [['/w/f.txt', '/w/f.txt']], { sourceSeq: 0, time: 0 }))
      const use = collector.factByKey('call:refused')!.paths[0]!
      expect(
        collector.saveResolution('["call:refused","/w/f.txt"]', use, {
          path: use.path,
          inputPath: use.inputPath,
          presence: 'present',
          resolved: true,
        }),
      ).toBe(false)
      for (let seq = 1; seq <= 600; seq++)
        collector.acceptReceipt(
          receipt(`later${seq}`, 'read', [[`/w/${seq}`, `/w/${seq}`]], { sourceSeq: seq, time: seq }),
        )
      collector.settle()
      expect(collector.receiptByCallId('refused')).toBeUndefined()
      expect(Object.keys(state.resolutions)).toHaveLength(0)
      collector.acceptReceipt(receipt('refused', 'write', [['/w/f.txt', '/w/f.txt']], { sourceSeq: 0, time: 0 }))
      const again = collector.factByKey('call:refused')!.paths[0]!
      expect(again.identityOmitted).toBe(true)
      expect(
        collector.saveResolution('["call:refused","/w/f.txt"]', again, {
          path: again.path,
          inputPath: again.inputPath,
          presence: 'present',
          resolved: true,
        }),
      ).toBe(false)
      expect(
        [...state.facts, ...(state.retainedFacts ?? [])].filter((fact) => fact.key === 'call:refused'),
      ).toHaveLength(1)
    }
  })

  for (const maxFacts of [1000, 512]) {
    for (const status of ['confirmed', 'unknown', 'denied'] as const) {
      for (const omitOldPath of [false, true]) {
        it(`preserves ${maxFacts === 1000 ? 'recent' : 'retained'} write proof after receipt eviction with ${status}/${omitOldPath ? 'omitted' : 'same'} path`, () => {
          let collector = fresh(maxFacts)
          collector.acceptReceipt({
            ...receipt('old', 'write', [], { sourceSeq: 0, time: 0, completedTime: 1 }),
            paths: [{ inputPath: '/w/old', path: '/w/old', evidence: 'file-path', written: true, writtenAt: 1 }],
          })
          for (let seq = 1; seq <= 600; seq++)
            collector.acceptReceipt(
              receipt(`later${seq}`, 'read', [[`/w/${seq}`, `/w/${seq}`]], { sourceSeq: seq, time: seq }),
            )
          collector.settle()
          expect(collector.receiptByCallId('old')).toBeUndefined()
          // The optional call-tool fence must survive state rehydration as well.
          collector = new ActivityCollector(structuredClone(collector.state), maxFacts)
          const old = collector.factByKey('call:old')!
          expect(old.tool).toBe('write')
          expect(old.count ?? 1).toBe(1)
          expect(collector.state.retainedFacts?.includes(old) ?? false).toBe(maxFacts === 512)
          drain(collector)
          collector.acceptReceipt(
            receipt('old', 'write', [[omitOldPath ? '/w/new' : '/w/old', omitOldPath ? '/w/new' : '/w/old']], {
              sourceSeq: 0,
              time: 0,
              status,
            }),
          )
          expect(old.status).toBe('confirmed')
          expect(old.paths.find((path) => path.path === '/w/old')).toMatchObject({ written: true, writtenAt: 1 })
          expect(old.paths.some((path) => path.path === '/w/new')).toBe(status === 'confirmed' && omitOldPath)
          // A reconstructed receipt is still local to the incoming execution witness.
          expect(collector.receiptByCallId('old')?.paths.some((path) => path.written)).not.toBe(true)
          collector.acceptReceipt({
            ...receipt('old', 'write', [], { sourceSeq: 0, time: 0, completedTime: 3 }),
            paths: [{ inputPath: '/w/new', path: '/w/new', evidence: 'file-path', written: true, writtenAt: 3 }],
          })
          expect(old.paths.find((path) => path.path === '/w/new')).toMatchObject({ written: true, writtenAt: 3 })
          expect(old.paths.find((path) => path.path === '/w/old')).toMatchObject({ written: true, writtenAt: 1 })
          expect(keys(drain(collector))).toContain('call:old')
        })
      }
    }

    it(`rejects different tools after ${maxFacts === 1000 ? 'recent' : 'retained'} receipt eviction`, () => {
      const collector = fresh(maxFacts)
      collector.acceptReceipt(receipt('old', 'write', [['/w/old', '/w/old']], { sourceSeq: 0, time: 0 }))
      for (let seq = 1; seq <= 600; seq++)
        collector.acceptReceipt(
          receipt(`later${seq}`, 'read', [[`/w/${seq}`, `/w/${seq}`]], { sourceSeq: seq, time: seq }),
        )
      collector.settle()
      collector.acceptReceipt({
        ...receipt('old', 'edit', [], { sourceSeq: 0, time: 0, completedTime: 3 }),
        paths: [{ inputPath: '/w/new', path: '/w/new', evidence: 'file-path', written: true }],
      })
      expect(collector.factByKey('call:old')?.paths.map((path) => path.path)).toEqual(['/w/old'])
      expect(collector.receiptByCallId('old')).toBeUndefined()
    })
  }

  it('does not guess the tool identity of legacy facts without a receipt', () => {
    const state = initialActivity(source)
    state.facts.push({
      key: 'call:legacy',
      sourceSeq: 0,
      time: 0,
      status: 'confirmed',
      incompleteShell: false,
      paths: [{ inputPath: '/w/old', path: '/w/old', evidence: 'file-path', written: true, writtenAt: 1 }],
    })
    const collector = new ActivityCollector(state)
    collector.acceptReceipt(receipt('legacy', 'write', [['/w/new', '/w/new']], { sourceSeq: 0, time: 0 }))
    expect(collector.factByKey('call:legacy')?.paths.map((path) => path.path)).toEqual(['/w/old'])
    expect(collector.factByKey('call:legacy')?.paths[0]).toMatchObject({ written: true, writtenAt: 1 })
    expect(collector.receiptByCallId('legacy')).toBeUndefined()
  })

  it('does not multiply a late new path by an aggregate whose receipt was evicted', () => {
    const collector = fresh()
    for (let seq = 0; seq < 600; seq++) {
      const id = `call${seq}`
      collector.acceptReceipt(
        receipt(id, seq === 1 ? 'write' : 'read', [['/w/f.txt', '/w/f.txt']], {
          sourceSeq: seq,
          time: seq,
          ...(seq === 1
            ? {
                paths: [
                  {
                    inputPath: '/w/f.txt',
                    path: '/w/f.txt',
                    evidence: 'file-path' as const,
                    written: true,
                    writtenAt: 2,
                  },
                ],
              }
            : {}),
        }),
      )
      const use = collector.factByKey(`call:${id}`)!.paths[0]!
      collector.saveResolution(JSON.stringify([`call:${id}`, use.path]), use, {
        path: use.path,
        inputPath: use.inputPath,
        presence: 'present',
        resolved: true,
        checkout: {
          id: 'c',
          repositoryId: 'r',
          path: '/w',
          repo: 'w',
          branch: 'main',
          kind: 'primary',
          presence: 'present',
        },
      })
    }
    collector.settle()
    expect(collector.state.facts).toHaveLength(1)
    expect(collector.state.facts[0]?.count).toBe(600)
    expect(collector.receiptByCallId('call0')).toBeUndefined()
    collector.acceptReceipt(
      receipt(
        'call0',
        'read',
        [
          ['/w/f.txt', '/w/f.txt'],
          ['/w/g.txt', '/w/g.txt'],
        ],
        { sourceSeq: 0, time: 0 },
      ),
    )
    expect(collector.factByKey('call:call0')?.paths.map((use) => use.path)).toEqual(['/w/f.txt'])
    expect(collector.factByKey('call:call0')?.paths[0]).toMatchObject({ written: true, writtenAt: 2 })
    expect(collector.receiptByCallId('call0')?.paths.every((use) => !use.written)).toBe(true)
    const overlay = collector.state.facts.find((fact) => fact.supplemental)
    expect(overlay?.paths.map((use) => use.path)).toEqual(['/w/g.txt'])
    expect(overlay?.count ?? 1).toBe(1)
    expect(collector.state.resolutions?.[JSON.stringify([overlay!.key, '/w/g.txt'])]?.checkout).toBeUndefined()
  })

  it('keeps a fact pending across a full scan boundary', () => {
    const collector = fresh()
    collector.accept(call(1, 'a', 'read', '/w/f.txt'))
    collector.final(collector.calls.get('a')!, { isError: false, value: { path: '/w/f.txt' } })
    // A full scan supersedes the pending delta but must not lose the fact itself.
    const all = collector.allFacts()
    expect(keys(all)).toContain('call:a')
    expect(drain(collector)).toEqual([])
  })
})
