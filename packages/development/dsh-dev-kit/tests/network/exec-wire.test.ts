import { describe, expect, it } from 'vitest'
import {
  decodeExecFramePayload,
  decodeV8FramePayload,
  encodeExecFrame,
  encodeV8Frame,
  ExecFrameDecoder,
} from '../../src/network/exec-wire.js'

describe('exec wire framing', () => {
  it('round-trips structured clone values through JSON frames', () => {
    const cause = new Error('cause')
    const error = new TypeError('boom', { cause })
    error.stack = 'TypeError: boom\n    at test'
    const value = {
      undef: undefined,
      nullValue: null,
      bool: true,
      text: 'hello',
      finite: 42,
      nan: Number.NaN,
      inf: Infinity,
      negInf: -Infinity,
      negZero: -0,
      big: 9007199254740993n,
      bytes: new Uint8Array([0, 1, 2, 255]),
      buffer: new ArrayBuffer(4),
      view: new DataView(new Uint8Array([9, 8, 7, 6]).buffer),
      typed: new Uint16Array([1, 65535]),
      date: new Date('2026-12-22T00:00:00.000Z'),
      invalidDate: new Date(Number.NaN),
      regexp: /ab+c/gi,
      map: new Map<unknown, unknown>([
        ['key', { nested: [1, undefined] }],
        [2, new Set(['a', 'b'])],
      ]),
      set: new Set([1, 'two']),
      error,
      $: 'literal tag key',
      ['__proto__' as string]: 'safe',
    }
    const frame = encodeExecFrame(value)
    const decoder = new ExecFrameDecoder()
    const frames = decoder.push(frame)
    expect(frames).toHaveLength(1)
    const decoded = decodeExecFramePayload(frames[0]!) as Record<string, unknown>
    expect(decoded.undef).toBeUndefined()
    expect(decoded.nullValue).toBeNull()
    expect(decoded.bool).toBe(true)
    expect(decoded.text).toBe('hello')
    expect(decoded.finite).toBe(42)
    expect(Number.isNaN(decoded.nan)).toBe(true)
    expect(decoded.inf).toBe(Infinity)
    expect(decoded.negInf).toBe(-Infinity)
    expect(Object.is(decoded.negZero, -0)).toBe(true)
    expect(decoded.big).toBe(9007199254740993n)
    expect(decoded.bytes).toEqual(new Uint8Array([0, 1, 2, 255]))
    expect(decoded.buffer).toBeInstanceOf(ArrayBuffer)
    expect(new Uint8Array(decoded.buffer as ArrayBuffer)).toEqual(new Uint8Array(4))
    expect(decoded.view).toBeInstanceOf(DataView)
    expect(new Uint8Array((decoded.view as DataView).buffer)).toEqual(new Uint8Array([9, 8, 7, 6]))
    expect(decoded.typed).toEqual(new Uint16Array([1, 65535]))
    expect(decoded.date).toEqual(new Date('2026-12-22T00:00:00.000Z'))
    expect(Number.isNaN((decoded.invalidDate as Date).getTime())).toBe(true)
    expect(decoded.regexp).toEqual(/ab+c/gi)
    expect(decoded.map).toEqual(
      new Map<unknown, unknown>([
        ['key', { nested: [1, undefined] }],
        [2, new Set(['a', 'b'])],
      ]),
    )
    expect(decoded.set).toEqual(new Set([1, 'two']))
    const decodedError = decoded.error as TypeError
    expect(decodedError).toBeInstanceOf(Error)
    expect(decodedError.name).toBe('TypeError')
    expect(decodedError.message).toBe('boom')
    expect(decodedError.stack).toBe('TypeError: boom\n    at test')
    expect((decodedError as { cause?: unknown }).cause).toEqual(cause)
    expect(decoded.$).toBe('literal tag key')
    expect(Object.prototype.hasOwnProperty.call(decoded, '__proto__')).toBe(true)
    expect(decoded['__proto__' as string]).toBe('safe')
  })

  it('round-trips local v8 frames and reassembles split frames', () => {
    const frames = [
      encodeV8Frame({ type: 'request', id: 1, params: { hello: 'world' } }),
      encodeV8Frame({ type: 'result', id: 1, value: { ok: true } }),
    ]
    const joined = Buffer.concat(frames)
    const decoder = new ExecFrameDecoder()
    const out: Buffer[] = []
    for (let offset = 0; offset < joined.length; offset += 3) {
      out.push(...decoder.push(joined.subarray(offset, offset + 3)))
    }
    expect(out).toHaveLength(2)
    expect(decodeV8FramePayload(out[0]!)).toEqual({ type: 'request', id: 1, params: { hello: 'world' } })
    expect(decodeV8FramePayload(out[1]!)).toEqual({ type: 'result', id: 1, value: { ok: true } })
  })

  it('rejects malformed frames', () => {
    expect(() => encodeExecFrame({})).not.toThrow()
    const decoder = new ExecFrameDecoder(8)
    expect(() => decoder.push(Buffer.from([0, 0, 0, 0]))).toThrow(/invalid frame size/)
    expect(() => decoder.push(Buffer.from([0, 0, 0, 9]))).toThrow(/invalid frame size/)
    expect(() => decodeExecFramePayload(Buffer.from('not json'))).toThrow(/invalid JSON frame/)
  })
})
