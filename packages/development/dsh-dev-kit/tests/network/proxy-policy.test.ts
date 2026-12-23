import { describe, expect, it } from 'vitest'
import {
  NODE_TOOL_CALL_ERROR_CODES,
  PROXY_ARGUMENTS_MAX_BYTES,
  PROXY_CONTENT_BLOCKS_MAX,
  PROXY_ERROR_MESSAGE_MAX,
  PROXY_IMAGE_MAX_BYTES,
  PROXY_IMAGES_MAX,
  PROXY_RESULT_MAX_BYTES,
  isJsonValue,
  isNodeToolCallErrorCode,
  jsonByteLength,
  parseNodeToolExecutionOutcome,
  sanitizeToolErrorCode,
  sanitizeToolErrorMessage,
  validProxyCallId,
  validProxyTimeout,
  validProxyToolName,
} from '../../src/network/proxy-policy.js'

describe('proxy tool policy helpers', () => {
  it('accepts only finite JSON values and measures UTF-8 JSON size', () => {
    expect(isJsonValue(null)).toBe(true)
    expect(isJsonValue('text')).toBe(true)
    expect(isJsonValue(true)).toBe(true)
    expect(isJsonValue(3)).toBe(true)
    expect(isJsonValue([1, 'a', { nested: null }])).toBe(true)
    expect(isJsonValue(undefined)).toBe(false)
    expect(isJsonValue(Number.NaN)).toBe(false)
    expect(isJsonValue(Number.POSITIVE_INFINITY)).toBe(false)
    expect(isJsonValue(10n)).toBe(false)
    expect(isJsonValue(() => undefined)).toBe(false)
    expect(isJsonValue({ bad: undefined })).toBe(false)
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    expect(isJsonValue(cycle)).toBe(false)
    let deep: unknown = 'leaf'
    for (let index = 0; index < 65; index += 1) deep = { next: deep }
    expect(isJsonValue(deep)).toBe(false)

    expect(jsonByteLength({ a: 1 })).toBe(7)
    expect(jsonByteLength('你')).toBe(5)
    expect(jsonByteLength(undefined)).toBeUndefined()
    expect(jsonByteLength({ bad: () => undefined })).toBeUndefined()
    expect(PROXY_ARGUMENTS_MAX_BYTES).toBeGreaterThan(0)
    expect(PROXY_RESULT_MAX_BYTES).toBeGreaterThan(PROXY_ARGUMENTS_MAX_BYTES)
  })

  it('validates call ids, tool names, timeouts and error codes', () => {
    expect(validProxyCallId('call-1')).toBe(true)
    expect(validProxyCallId('')).toBe(false)
    expect(validProxyCallId('bad\0id')).toBe(false)
    expect(validProxyCallId('x'.repeat(129))).toBe(false)
    expect(validProxyToolName('echo')).toBe(true)
    expect(validProxyToolName('')).toBe(false)
    expect(validProxyToolName('bad\0name')).toBe(false)
    expect(validProxyToolName('x'.repeat(257))).toBe(false)
    expect(validProxyTimeout(100)).toBe(true)
    expect(validProxyTimeout(120_000)).toBe(true)
    expect(validProxyTimeout(99)).toBe(false)
    expect(validProxyTimeout(120_001)).toBe(false)
    expect(validProxyTimeout(100.5)).toBe(false)
    expect(validProxyTimeout('100')).toBe(false)
    expect(isNodeToolCallErrorCode('needs-auth')).toBe(true)
    expect(isNodeToolCallErrorCode('timeout')).toBe(true)
    expect(isNodeToolCallErrorCode('preset-mismatch')).toBe(true)
    expect(isNodeToolCallErrorCode('scoped-execution-unavailable')).toBe(true)
    expect(new Set(NODE_TOOL_CALL_ERROR_CODES).size).toBe(NODE_TOOL_CALL_ERROR_CODES.length)
    expect(isNodeToolCallErrorCode('magic')).toBe(false)
    expect(isNodeToolCallErrorCode(1)).toBe(false)
  })

  it('sanitizes error codes and strips stack-like lines from messages', () => {
    expect(sanitizeToolErrorCode('timeout')).toBe('timeout')
    expect(sanitizeToolErrorCode('E_BAD')).toBe('tool-failed')
    expect(sanitizeToolErrorCode('bad code!')).toBe('tool-failed')
    expect(sanitizeToolErrorCode(undefined)).toBe('tool-failed')
    expect(sanitizeToolErrorMessage('boom\n    at secret (/tmp/a.js:1:1)\n    at more')).toBe('boom')
    expect(sanitizeToolErrorMessage('boom at /work/secret/a.ts:1:1')).toBe('boom at <path>')
    expect(sanitizeToolErrorMessage('boom file:///work/secret/a.ts')).toBe('boom <path>')
    expect(sanitizeToolErrorMessage('boom C:\\work\\secret.ts:12:3')).toBe('boom <path>')
    expect(sanitizeToolErrorMessage('\u001b[31mdenied\u001b[0m\u202e\u0000 now')).toBe('denied now')
    expect(sanitizeToolErrorMessage('  spaced   out  ')).toBe('spaced out')
    expect(sanitizeToolErrorMessage('x'.repeat(PROXY_ERROR_MESSAGE_MAX + 20))).toHaveLength(PROXY_ERROR_MESSAGE_MAX)
    expect(sanitizeToolErrorMessage('   ')).toBe('tool execution failed')
    expect(sanitizeToolErrorMessage(undefined)).toBe('tool execution failed')
  })

  it('strictly parses success and failure outcomes with size bounds', () => {
    expect(parseNodeToolExecutionOutcome({ isError: false, value: { ok: true }, text: 'done' })).toEqual({
      isError: false,
      value: { ok: true },
      text: 'done',
    })
    expect(parseNodeToolExecutionOutcome({ isError: true, error: { code: 'E_BAD', message: 'failed' } })).toEqual({
      isError: true,
      error: { code: 'tool-failed', message: 'failed' },
    })

    expect(parseNodeToolExecutionOutcome(null)).toBeUndefined()
    expect(parseNodeToolExecutionOutcome({ isError: 'no' })).toBeUndefined()
    expect(parseNodeToolExecutionOutcome({ isError: false, text: 'missing value' })).toBeUndefined()
    expect(parseNodeToolExecutionOutcome({ isError: false, value: null })).toBeUndefined()
    expect(parseNodeToolExecutionOutcome({ isError: false, value: Number.NaN, text: '' })).toBeUndefined()
    expect(parseNodeToolExecutionOutcome({ isError: true, error: null })).toBeUndefined()
    expect(parseNodeToolExecutionOutcome({ isError: true, error: { code: '', message: 'x' } })).toBeUndefined()
    expect(
      parseNodeToolExecutionOutcome({ isError: true, error: { code: 'E_BAD', message: 'x'.repeat(501) } }),
    ).toBeUndefined()
    expect(
      parseNodeToolExecutionOutcome({ isError: false, value: null, text: 'x'.repeat(PROXY_RESULT_MAX_BYTES + 1) }),
    ).toBeUndefined()
  })

  it('parses ordered text, image and file descriptors against binary metadata', () => {
    const sha = 'a'.repeat(64)
    const binary = [
      { bytes: 3, sha256: sha },
      { bytes: 4, sha256: 'b'.repeat(64) },
    ]
    const outcome = parseNodeToolExecutionOutcome(
      {
        isError: false,
        value: { ok: true },
        text: 'hello\nworld',
        content: [
          { type: 'text', text: 'hello' },
          { type: 'image', mediaType: 'image/png', blobIndex: 0, name: 'shot.png' },
          { type: 'file', name: 'report.txt', blobIndex: 1 },
          { type: 'text', text: 'world' },
        ],
      },
      binary,
    )
    expect(outcome).toEqual({
      isError: false,
      value: { ok: true },
      text: 'hello\nworld',
      content: [
        { type: 'text', text: 'hello' },
        { type: 'image', mediaType: 'image/png', blobIndex: 0, name: 'shot.png' },
        { type: 'file', name: 'report.txt', blobIndex: 1 },
        { type: 'text', text: 'world' },
      ],
    })

    const base = { isError: false, value: null, text: '' }
    expect(parseNodeToolExecutionOutcome({ ...base, content: [] }, [])).toBeUndefined()
    expect(
      parseNodeToolExecutionOutcome(
        { ...base, content: [{ type: 'image', mediaType: 'image/png', blobIndex: 0 }] },
        undefined,
      ),
    ).toBeUndefined()
    expect(
      parseNodeToolExecutionOutcome(
        { ...base, content: [{ type: 'image', mediaType: 'image/png', data: 'AQID' }] },
        [],
      ),
    ).toBeUndefined()
    expect(
      parseNodeToolExecutionOutcome(
        { ...base, content: [{ type: 'image', mediaType: 'image/svg+xml', blobIndex: 0 }] },
        [binary[0]],
      ),
    ).toBeUndefined()
    expect(
      parseNodeToolExecutionOutcome(
        { ...base, content: [{ type: 'image', mediaType: 'image/png', blobIndex: 0, name: '../shot.png' }] },
        [binary[0]],
      ),
    ).toBeUndefined()
    expect(
      parseNodeToolExecutionOutcome({ ...base, content: [{ type: 'file', name: 'nested/report.txt', blobIndex: 0 }] }, [
        binary[0],
      ]),
    ).toBeUndefined()
    expect(
      parseNodeToolExecutionOutcome({ ...base, content: [{ type: 'file', name: 'report.txt', blobIndex: 1 }] }, [
        binary[0],
      ]),
    ).toBeUndefined()
    expect(
      parseNodeToolExecutionOutcome(
        {
          ...base,
          content: [
            { type: 'image', mediaType: 'image/png', blobIndex: 1 },
            { type: 'file', name: 'report.txt', blobIndex: 0 },
          ],
        },
        binary,
      ),
    ).toBeUndefined()
    expect(
      parseNodeToolExecutionOutcome({ ...base, content: [{ type: 'audio', blobIndex: 0 }] }, [binary[0]]),
    ).toBeUndefined()
    expect(
      parseNodeToolExecutionOutcome(
        {
          ...base,
          content: Array.from({ length: PROXY_IMAGES_MAX + 1 }, (_, index) => ({
            type: 'image',
            mediaType: 'image/png',
            blobIndex: index,
          })),
        },
        Array.from({ length: PROXY_IMAGES_MAX + 1 }, () => ({ bytes: 1, sha256: sha })),
      ),
    ).toBeUndefined()
    expect(
      parseNodeToolExecutionOutcome(
        { ...base, content: Array.from({ length: PROXY_CONTENT_BLOCKS_MAX + 1 }, () => ({ type: 'text', text: 'x' })) },
        [],
      ),
    ).toBeUndefined()
    expect(
      parseNodeToolExecutionOutcome({ ...base, content: [{ type: 'image', mediaType: 'image/png', blobIndex: 0 }] }, [
        { bytes: PROXY_IMAGE_MAX_BYTES + 1, sha256: sha },
      ]),
    ).toBeUndefined()
  })
})
