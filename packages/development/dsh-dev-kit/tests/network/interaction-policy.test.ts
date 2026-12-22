import { describe, expect, it } from 'vitest'
import {
  REMOTE_QUESTION_BYTES_MAX,
  REMOTE_QUESTION_MAX,
  answerMatchesQuestions,
  isJsonSafeQuestionPayload,
  normalizeRemoteAnswer,
  normalizeRemoteQuestions,
} from '../../src/network/interaction-policy.js'

const question = {
  id: 'q1',
  question: 'Allow control?',
  detail: 'needs system input',
  header: 'Computer Use',
  options: [{ label: 'Allow', description: 'grant access' }, { label: 'Reject' }],
  intent: {
    kind: 'approval',
    approve: 'Allow',
    reject: 'Reject',
    remember: { approve: 'Always allow', reject: 'Always reject' },
    subject: { name: 'Cua', icon: 'https://example.com/icon.png' },
    display: { en: { question: 'Allow?', detail: 'Run code' } },
  },
}

describe('remote interaction policy', () => {
  it('normalizes and bounds peer questions, stripping control/ANSI characters and unsafe fields', () => {
    const normalized = normalizeRemoteQuestions([
      {
        ...question,
        question: '\u001b[31mAllow\u001b[0m \u0000control?\u202e',
        detail: 'line1\r\nline2\u0001',
        intent: {
          ...question.intent,
          approve: ' Allow ',
          subject: { name: 'Cua', icon: 'javascript:alert(1)' },
          display: {
            question: { en: 'Allow?', 'zh-CN': '允许吗？' },
            detail: { en: '<b>safe text</b>' },
          },
        },
      },
    ])
    expect(normalized).toEqual([
      {
        id: 'q1',
        question: 'Allow   control?',
        detail: 'line1\nline2',
        header: 'Computer Use',
        options: [{ label: 'Allow', description: 'grant access' }, { label: 'Reject' }],
        intent: {
          kind: 'approval',
          approve: 'Allow',
          reject: 'Reject',
          remember: { approve: 'Always allow', reject: 'Always reject' },
          subject: { name: 'Cua' },
          display: {
            question: { en: 'Allow?', 'zh-CN': '允许吗？' },
            detail: { en: '<b>safe text</b>' },
          },
        },
      },
    ])
    expect(normalizeRemoteQuestions('bad')).toBeUndefined()
    expect(normalizeRemoteQuestions([])).toBeUndefined()
    expect(
      normalizeRemoteQuestions([
        { id: 'q1', question: 'one' },
        { id: 'q1', question: 'two' },
      ]),
    ).toBeUndefined()
    expect(normalizeRemoteQuestions([{ id: '', question: '' }])).toBeUndefined()
    expect(
      normalizeRemoteQuestions(
        Array.from({ length: REMOTE_QUESTION_MAX + 1 }, (_, index) => ({ id: `q${index}`, question: 'x' })),
      ),
    ).toBeUndefined()
    expect(
      normalizeRemoteQuestions([{ id: 'big', question: 'x'.repeat(REMOTE_QUESTION_BYTES_MAX + 1) }]),
    ).toBeUndefined()
    expect(normalizeRemoteQuestions([{ ...question, intent: { kind: 'approval' } }])?.[0]?.intent).toBeUndefined()
    expect(
      normalizeRemoteQuestions([
        { ...question, intent: { kind: 'plan-review', approve: 'Approve', callId: 'c1' } },
      ])?.[0]?.intent,
    ).toEqual({ kind: 'plan-review', approve: 'Approve', callId: 'c1' })
    expect(normalizeRemoteQuestions([{ ...question, intent: { kind: 'unknown' } }])?.[0]?.intent).toBeUndefined()
    expect(isJsonSafeQuestionPayload({ ok: [1, 'a', null] })).toBe(true)
    expect(isJsonSafeQuestionPayload({ bad: Number.NaN })).toBe(false)
  })

  it('validates structured answers and matches question ids exactly', () => {
    expect(normalizeRemoteAnswer({ answers: [{ id: 'q1', selected: ['Allow'], custom: 'note' }] })).toEqual({
      answers: [{ id: 'q1', selected: ['Allow'], custom: 'note' }],
    })
    expect(normalizeRemoteAnswer({ answers: [{ id: 'q1', selected: [] }] })).toEqual({
      answers: [{ id: 'q1', selected: [] }],
    })
    expect(normalizeRemoteAnswer(null)).toBeUndefined()
    expect(normalizeRemoteAnswer({ answers: [{ id: '', selected: ['x'] }] })).toBeUndefined()
    expect(normalizeRemoteAnswer({ answers: [{ id: 'q1', selected: [1] }] })).toBeUndefined()
    expect(normalizeRemoteAnswer({ answers: [{ id: 'q1', selected: ['x'.repeat(201)] }] })).toBeUndefined()
    expect(normalizeRemoteAnswer({ answers: [{ id: 'q1', selected: ['x'], custom: 1 }] })).toBeUndefined()
    expect(
      normalizeRemoteAnswer({ answers: [{ id: 'q1', selected: ['x'], custom: 'x'.repeat(4097) }] }),
    ).toBeUndefined()
    expect(normalizeRemoteAnswer({ answers: 'bad' })).toBeUndefined()
    const questions = normalizeRemoteQuestions([question, { ...question, id: 'q2', question: 'Second?' }])!
    expect(
      answerMatchesQuestions(questions, {
        answers: [
          { id: 'q1', selected: ['Allow'] },
          { id: 'q2', selected: [] },
        ],
      }),
    ).toBe(true)
    expect(answerMatchesQuestions(questions, { answers: [{ id: 'q1', selected: ['Allow'] }] })).toBe(false)
    expect(
      answerMatchesQuestions(questions, {
        answers: [
          { id: 'q1', selected: ['Allow'] },
          { id: 'q1', selected: ['Reject'] },
        ],
      }),
    ).toBe(false)
    expect(
      answerMatchesQuestions(questions, {
        answers: [
          { id: 'q1', selected: ['Allow'] },
          { id: 'other', selected: [] },
        ],
      }),
    ).toBe(false)
    expect(
      answerMatchesQuestions(questions, {
        answers: [
          { id: 'q1', selected: ['Magic'] },
          { id: 'q2', selected: [] },
        ],
      }),
    ).toBe(false)
    expect(
      answerMatchesQuestions(questions, {
        answers: [
          { id: 'q1', selected: ['Allow', 'Allow'] },
          { id: 'q2', selected: [] },
        ],
      }),
    ).toBe(false)
    expect(
      answerMatchesQuestions(questions, {
        answers: [
          { id: 'q1', selected: ['Allow', 'Reject'] },
          { id: 'q2', selected: [] },
        ],
      }),
    ).toBe(false)
    const multi = normalizeRemoteQuestions([{ ...question, multiSelect: true }])!
    expect(
      answerMatchesQuestions(multi, {
        answers: [{ id: 'q1', selected: ['Allow', 'Reject'] }],
      }),
    ).toBe(true)
  })
})
