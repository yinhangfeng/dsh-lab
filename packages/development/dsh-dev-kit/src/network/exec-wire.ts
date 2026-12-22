import { deserialize, serialize } from 'node:v8'

const FRAME_HEADER_BYTES = 4
export const MAX_EXEC_FRAME_BYTES = 64 * 1024 * 1024

const TYPED_ARRAYS = new Set([
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float16Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
])

function encodeBytes(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
}

function decodeBytes(value: unknown): Buffer {
  if (typeof value !== 'string') throw new Error('exec wire: invalid binary payload')
  return Buffer.from(value, 'base64')
}

function copyBytes(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  return buffer
}

function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string') throw new Error(`exec wire: expected string field ${key}`)
  return value
}

function encodeExecValue(value: unknown): unknown {
  if (value === undefined) return { $: 'u' }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return { $: 'nan' }
    if (value === Infinity) return { $: 'inf' }
    if (value === -Infinity) return { $: '-inf' }
    if (Object.is(value, -0)) return { $: '-0' }
    return value
  }
  if (typeof value === 'bigint') return { $: 'big', v: value.toString() }
  if (typeof value !== 'object') throw new Error(`exec wire: unsupported value type ${typeof value}`)
  if (Array.isArray(value)) return value.map(encodeExecValue)
  if (value instanceof Uint8Array) return { $: 'bin', v: encodeBytes(value) }
  if (value instanceof ArrayBuffer) return { $: 'ab', v: Buffer.from(value).toString('base64') }
  if (ArrayBuffer.isView(value)) {
    if (value instanceof DataView) {
      return { $: 'dv', v: encodeBytes(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) }
    }
    const name = value.constructor.name
    if (!TYPED_ARRAYS.has(name)) throw new Error(`exec wire: unsupported view ${name}`)
    return { $: 'ta', c: name, v: encodeBytes(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) }
  }
  if (value instanceof Date) return { $: 'date', v: Number.isNaN(value.getTime()) ? null : value.getTime() }
  if (value instanceof RegExp) return { $: 're', s: value.source, f: value.flags }
  if (value instanceof Map) {
    return {
      $: 'map',
      v: [...value.entries()].map(([key, entry]) => [encodeExecValue(key), encodeExecValue(entry)]),
    }
  }
  if (value instanceof Set) return { $: 'set', v: [...value].map(encodeExecValue) }
  if (value instanceof Error) {
    const record: Record<string, unknown> = { $: 'err', n: value.name, m: value.message }
    if (value.stack !== undefined) record.s = value.stack
    const cause = (value as { cause?: unknown }).cause
    if (cause !== undefined) record.c = encodeExecValue(cause)
    return record
  }
  const entries: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const key of Object.keys(value)) {
    Object.defineProperty(entries, key, {
      value: encodeExecValue((value as Record<string, unknown>)[key]),
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return { $: 'o', v: entries }
}

function decodeExecValue(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
    return value
  }
  if (Array.isArray(value)) return value.map(decodeExecValue)
  if (typeof value !== 'object') throw new Error('exec wire: invalid tagged value')
  const record = value as Record<string, unknown>
  const tag = record.$
  if (typeof tag !== 'string') throw new Error('exec wire: missing value tag')
  switch (tag) {
    case 'u':
      return undefined
    case 'nan':
      return Number.NaN
    case 'inf':
      return Infinity
    case '-inf':
      return -Infinity
    case '-0':
      return -0
    case 'big':
      return BigInt(requireString(record, 'v'))
    case 'bin':
      return Uint8Array.from(decodeBytes(record.v))
    case 'ab':
      return copyBytes(decodeBytes(record.v))
    case 'dv':
      return new DataView(copyBytes(decodeBytes(record.v)))
    case 'ta': {
      const name = requireString(record, 'c')
      if (!TYPED_ARRAYS.has(name)) throw new Error(`exec wire: unsupported typed array ${name}`)
      const ctor = (globalThis as unknown as Record<string, unknown>)[name]
      if (typeof ctor !== 'function') throw new Error(`exec wire: typed array ${name} is unavailable`)
      return new (ctor as new (buffer: ArrayBuffer) => ArrayBufferView)(copyBytes(decodeBytes(record.v)))
    }
    case 'date': {
      const time = record.v
      return new Date(time === null ? Number.NaN : Number(time))
    }
    case 're':
      return new RegExp(requireString(record, 's'), requireString(record, 'f'))
    case 'map': {
      const entries = record.v
      if (!Array.isArray(entries)) throw new Error('exec wire: invalid map entries')
      return new Map(
        entries.map((entry) => {
          if (!Array.isArray(entry) || entry.length !== 2) throw new Error('exec wire: invalid map entry')
          return [decodeExecValue(entry[0]), decodeExecValue(entry[1])] as const
        }),
      )
    }
    case 'set': {
      const values = record.v
      if (!Array.isArray(values)) throw new Error('exec wire: invalid set values')
      return new Set(values.map(decodeExecValue))
    }
    case 'err': {
      const error = new Error(requireString(record, 'm'))
      const name = requireString(record, 'n')
      if (name !== 'Error') error.name = name
      if (typeof record.s === 'string') error.stack = record.s
      if ('c' in record) (error as { cause?: unknown }).cause = decodeExecValue(record.c)
      return error
    }
    case 'o': {
      const entries = record.v
      if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) {
        throw new Error('exec wire: invalid object entries')
      }
      const output: Record<string, unknown> = {}
      for (const [key, entry] of Object.entries(entries)) {
        Object.defineProperty(output, key, {
          value: decodeExecValue(entry),
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      return output
    }
    default:
      throw new Error(`exec wire: unknown value tag ${tag}`)
  }
}

function framePayload(payload: Uint8Array): Buffer {
  if (payload.byteLength === 0 || payload.byteLength > MAX_EXEC_FRAME_BYTES) {
    throw new Error(`exec wire: invalid frame size ${payload.byteLength}`)
  }
  const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES)
  header.writeUInt32BE(payload.byteLength, 0)
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
  return Buffer.concat([header, body])
}

/** Encode one exec-host frame value as a cross-version JSON frame. */
export function encodeExecFrame(value: unknown): Buffer {
  return framePayload(Buffer.from(JSON.stringify(encodeExecValue(value)), 'utf8'))
}

/** Decode the payload of one JSON exec frame. */
export function decodeExecFramePayload(payload: Buffer): unknown {
  let parsed: unknown
  try {
    parsed = JSON.parse(payload.toString('utf8')) as unknown
  } catch (error) {
    throw new Error(`exec wire: invalid JSON frame: ${error instanceof Error ? error.message : String(error)}`)
  }
  return decodeExecValue(parsed)
}

/** Encode one local exec-host v8 frame. */
export function encodeV8Frame(value: unknown): Buffer {
  return framePayload(serialize(value))
}

/** Decode the payload of one local exec-host v8 frame. */
export function decodeV8FramePayload(payload: Buffer): unknown {
  return deserialize(payload)
}

/** Length-prefixed frame decoder shared by local v8 frames and JSON peer frames. */
export class ExecFrameDecoder {
  private readonly chunks: Buffer[] = []
  private head = 0
  private total = 0
  private expected: number | undefined

  constructor(private readonly maxBytes = MAX_EXEC_FRAME_BYTES) {}

  push(chunk: Uint8Array): Buffer[] {
    if (chunk.byteLength === 0) return []
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    this.chunks.push(buffer)
    this.total += buffer.length
    const frames: Buffer[] = []
    for (;;) {
      if (this.expected === undefined) {
        if (this.total < FRAME_HEADER_BYTES) break
        const header = this.take(FRAME_HEADER_BYTES)
        const size = header.readUInt32BE(0)
        if (size === 0 || size > this.maxBytes) throw new Error(`exec wire: invalid frame size ${size}`)
        this.expected = size
      }
      if (this.total < this.expected) break
      frames.push(this.take(this.expected))
      this.expected = undefined
    }
    return frames
  }

  private take(count: number): Buffer {
    const output = Buffer.allocUnsafe(count)
    let offset = 0
    while (offset < count) {
      const head = this.chunks[0]
      if (head === undefined) throw new Error('exec wire: truncated frame')
      const available = head.length - this.head
      const length = Math.min(available, count - offset)
      head.copy(output, offset, this.head, this.head + length)
      offset += length
      this.head += length
      this.total -= length
      if (this.head === head.length) {
        this.chunks.shift()
        this.head = 0
      }
    }
    return output
  }
}
