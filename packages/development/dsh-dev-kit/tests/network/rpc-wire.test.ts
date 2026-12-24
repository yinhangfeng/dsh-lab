import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { PeerStream } from '../../src/network/peer-stream.js'
import {
  RPC_RESPONSE_MAGIC,
  RPC_RESPONSE_MAX_HEADER_BYTES,
  RPC_RESPONSE_PREFIX_BYTES,
  readRpcResponse,
  writeRpcResponse,
} from '../../src/network/rpc-wire.js'
import type { NetworkRpcResponse } from '../../src/network/types.js'

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function captureStream() {
  const chunks: Buffer[] = []
  let ended = false
  const stream = new PeerStream(1, 'rpc', {
    sendData: (_id, chunk) => {
      chunks.push(Buffer.from(chunk))
    },
    sendFin: () => {
      ended = true
    },
    sendRst: () => undefined,
    onClosed: () => undefined,
  })
  return {
    stream,
    chunks,
    bytes: () => Buffer.concat(chunks),
    isEnded: () => ended,
  }
}

function feedStream(chunks: readonly Buffer[]) {
  const stream = new PeerStream(2, 'rpc', {
    sendData: () => undefined,
    sendFin: () => undefined,
    sendRst: () => undefined,
    onClosed: () => undefined,
  })
  for (const chunk of chunks) stream.pushData(Buffer.from(chunk))
  stream.pushEnd()
  return stream
}

/** A reader whose remote side never sends FIN, for close and timeout cases. */
function feedStreamNoEnd() {
  return new PeerStream(3, 'rpc', {
    sendData: () => undefined,
    sendFin: () => undefined,
    sendRst: () => undefined,
    onClosed: () => undefined,
  })
}

function frameBytes(prefix: Buffer, tail = Buffer.alloc(0)): Buffer {
  return Buffer.concat([prefix, tail])
}

function drspFrame(headerBytes: Buffer, tail = Buffer.alloc(0)): Buffer {
  const prefix = Buffer.alloc(RPC_RESPONSE_PREFIX_BYTES)
  prefix.writeUInt32BE(RPC_RESPONSE_MAGIC, 0)
  prefix.writeUInt32BE(headerBytes.length, 4)
  return frameBytes(prefix, Buffer.concat([headerBytes, tail]))
}

function jsonDrspFrame(header: unknown, tail = Buffer.alloc(0)): Buffer {
  return drspFrame(Buffer.from(JSON.stringify(header), 'utf8'), tail)
}

function imageResponse(bytes: number, sha: string): NetworkRpcResponse {
  return {
    ok: true,
    result: {
      isError: false,
      value: null,
      text: '',
      content: [{ type: 'image', mediaType: 'image/png', blobIndex: 0, name: 'shot.png' }],
    },
    binary: [{ bytes, sha256: sha }],
  }
}

describe('framed binary RPC responses', () => {
  it('round-trips raw image blobs without base64 and rejects truncated or trailing bytes', async () => {
    const blob = Buffer.alloc(2 * 1024 * 1024)
    for (let index = 0; index < blob.length; index += 1) blob[index] = index % 251
    const response = imageResponse(blob.length, sha256(blob))
    const capture = captureStream()
    await writeRpcResponse(capture.stream, response, [blob])
    expect(capture.isEnded()).toBe(true)
    const framed = capture.bytes()
    expect(framed.readUInt32BE(0)).toBe(RPC_RESPONSE_MAGIC)
    const headerLength = framed.readUInt32BE(4)
    const header = framed.subarray(RPC_RESPONSE_PREFIX_BYTES, RPC_RESPONSE_PREFIX_BYTES + headerLength)
    expect(JSON.parse(header.toString('utf8'))).toEqual(response)
    expect(header.toString('utf8')).not.toContain(blob.subarray(0, 32).toString('base64'))
    expect(framed.subarray(RPC_RESPONSE_PREFIX_BYTES + headerLength)).toEqual(blob)

    // Split across arbitrary wire boundaries to exercise incremental reads.
    const chunks = capture.chunks.flatMap((chunk) => {
      const pieces: Buffer[] = []
      for (let offset = 0; offset < chunk.length; offset += 4093) {
        pieces.push(chunk.subarray(offset, Math.min(chunk.length, offset + 4093)))
      }
      return pieces
    })
    const reader = feedStream(chunks)
    const payload = await readRpcResponse(reader, { initialTimeoutMs: 1000, idleTimeoutMs: 1000 })
    expect(payload.response).toEqual(response)
    expect(payload.blobHashesVerified).toBe(true)
    expect(payload.blobs).toHaveLength(1)
    expect(Buffer.compare(Buffer.from(payload.blobs[0]!), blob)).toBe(0)

    // Truncated tail.
    await expect(
      readRpcResponse(feedStream([framed.subarray(0, framed.length - 7)]), {
        initialTimeoutMs: 1000,
        idleTimeoutMs: 1000,
      }),
    ).rejects.toMatchObject({ code: 'invalid-response' })

    // Trailing byte after the declared blobs.
    await expect(
      readRpcResponse(feedStream([framed, Buffer.from([0])]), {
        initialTimeoutMs: 1000,
        idleTimeoutMs: 1000,
      }),
    ).rejects.toMatchObject({ code: 'invalid-response' })
  })

  it('rejects sha256 mismatches, invalid magic and blob metadata mismatches', async () => {
    const blob = Buffer.from([1, 2, 3, 4])
    const response = imageResponse(blob.length, sha256(blob))
    const capture = captureStream()
    await writeRpcResponse(capture.stream, response, [blob])
    const framed = Buffer.from(capture.bytes())
    framed[framed.length - 1] = framed[framed.length - 1]! ^ 0xff
    await expect(
      readRpcResponse(feedStream([framed]), { initialTimeoutMs: 1000, idleTimeoutMs: 1000 }),
    ).rejects.toMatchObject({ code: 'invalid-response' })

    const good = capture.bytes()
    const badMagic = Buffer.from(good)
    badMagic.writeUInt32BE(0x00000000, 0)
    await expect(
      readRpcResponse(feedStream([badMagic]), { initialTimeoutMs: 1000, idleTimeoutMs: 1000 }),
    ).rejects.toMatchObject({ code: 'invalid-response' })

    const writer = captureStream()
    await expect(writeRpcResponse(writer.stream, response, [Buffer.from([1, 2])])).rejects.toMatchObject({
      code: 'invalid-response',
    })
    expect(writer.isEnded()).toBe(false)
  })

  it('rejects malformed DRSP headers and binary metadata before allocating blobs', async () => {
    const zeroLengthPrefix = Buffer.alloc(RPC_RESPONSE_PREFIX_BYTES)
    zeroLengthPrefix.writeUInt32BE(RPC_RESPONSE_MAGIC, 0)
    zeroLengthPrefix.writeUInt32BE(0, 4)
    const oversizedPrefix = Buffer.alloc(RPC_RESPONSE_PREFIX_BYTES)
    oversizedPrefix.writeUInt32BE(RPC_RESPONSE_MAGIC, 0)
    oversizedPrefix.writeUInt32BE(RPC_RESPONSE_MAX_HEADER_BYTES + 1, 4)
    const malformedFrames: Buffer[] = [
      frameBytes(zeroLengthPrefix),
      frameBytes(oversizedPrefix),
      drspFrame(Buffer.from([0xff, 0xfe])),
      drspFrame(Buffer.from('{', 'utf8')),
      drspFrame(Buffer.from('[]', 'utf8')),
      drspFrame(Buffer.from('null', 'utf8')),
      jsonDrspFrame({ result: null }),
      jsonDrspFrame({ ok: true, binary: [{ bytes: 0, sha256: 'a'.repeat(64) }] }),
      jsonDrspFrame({ ok: true, binary: [{ bytes: -1, sha256: 'a'.repeat(64) }] }),
      jsonDrspFrame({ ok: true, binary: [{ bytes: 1, sha256: 'not-a-sha' }] }),
      jsonDrspFrame({
        ok: true,
        binary: Array.from({ length: 3 }, () => ({ bytes: 6 * 1024 * 1024, sha256: 'a'.repeat(64) })),
      }),
    ]
    for (const framed of malformedFrames) {
      await expect(
        readRpcResponse(feedStream([framed]), { initialTimeoutMs: 1000, idleTimeoutMs: 1000 }),
      ).rejects.toMatchObject({ code: 'invalid-response' })
    }
  })

  it('rejects declared blob lengths that disagree with the tail in either direction', async () => {
    const blob = Buffer.from([1, 2, 3])
    const shortHeader = imageResponse(blob.length - 1, sha256(blob.subarray(0, blob.length - 1)))
    await expect(
      readRpcResponse(feedStream([jsonDrspFrame(shortHeader, blob)]), {
        initialTimeoutMs: 1000,
        idleTimeoutMs: 1000,
      }),
    ).rejects.toMatchObject({ code: 'invalid-response' })

    const extended = Buffer.concat([blob, Buffer.from([0])])
    const longHeader = imageResponse(extended.length, sha256(extended))
    await expect(
      readRpcResponse(feedStream([jsonDrspFrame(longHeader, blob)]), {
        initialTimeoutMs: 1000,
        idleTimeoutMs: 1000,
      }),
    ).rejects.toMatchObject({ code: 'invalid-response' })
  })
})

describe('framed binary RPC failure handling', () => {
  it('refuses cancelled, closed, unserializable and oversized writes without ending the stream', async () => {
    const controller = new AbortController()
    controller.abort()
    const aborted = captureStream()
    await expect(writeRpcResponse(aborted.stream, { ok: true }, [], controller.signal)).rejects.toMatchObject({
      code: 'cancelled',
    })
    expect(aborted.isEnded()).toBe(false)

    const closed = captureStream()
    closed.stream.destroy(new Error('peer reset'))
    await expect(writeRpcResponse(closed.stream, { ok: true }, [])).rejects.toMatchObject({
      code: 'stream-closed',
    })

    const unserializable = captureStream()
    await expect(
      writeRpcResponse(unserializable.stream, { ok: true, result: { n: 1n } } as unknown as NetworkRpcResponse, []),
    ).rejects.toMatchObject({ code: 'invalid-response' })

    const oversized = captureStream()
    await expect(
      writeRpcResponse(oversized.stream, { ok: true, result: 'x'.repeat(RPC_RESPONSE_MAX_HEADER_BYTES) }, []),
    ).rejects.toMatchObject({ code: 'result-too-large' })
    expect(oversized.isEnded()).toBe(false)

    const badBlob = captureStream()
    await expect(
      writeRpcResponse(badBlob.stream, imageResponse(4, sha256(Buffer.from([1, 2, 3, 4]))), [null as never]),
    ).rejects.toMatchObject({ code: 'invalid-response' })
  })

  it('drops an empty binary list instead of advertising zero blobs', async () => {
    const capture = captureStream()
    await writeRpcResponse(capture.stream, { ok: true, result: null, binary: [] }, [])
    const framed = capture.bytes()
    const headerLength = framed.readUInt32BE(4)
    const header = JSON.parse(
      framed.subarray(RPC_RESPONSE_PREFIX_BYTES, RPC_RESPONSE_PREFIX_BYTES + headerLength).toString('utf8'),
    ) as Record<string, unknown>
    expect(header).not.toHaveProperty('binary')
    const payload = await readRpcResponse(feedStream([framed]), { initialTimeoutMs: 1000, idleTimeoutMs: 1000 })
    expect(payload.response).toEqual({ ok: true, result: null })
  })

  it('fails reads on idle timeout, peer close and cancellation', async () => {
    await expect(readRpcResponse(feedStreamNoEnd(), { initialTimeoutMs: 30, idleTimeoutMs: 30 })).rejects.toMatchObject(
      { code: 'stream-timeout' },
    )

    const closed = feedStreamNoEnd()
    const pendingClose = readRpcResponse(closed, { initialTimeoutMs: 500, idleTimeoutMs: 500 })
    closed.destroy()
    await expect(pendingClose).rejects.toMatchObject({ code: 'stream-closed' })

    const reset = feedStreamNoEnd()
    const pendingReset = readRpcResponse(reset, { initialTimeoutMs: 500, idleTimeoutMs: 500 })
    reset.destroy(new Error('peer reset'))
    await expect(pendingReset).rejects.toThrow('peer reset')

    const controller = new AbortController()
    const pendingAbort = readRpcResponse(feedStreamNoEnd(), {
      initialTimeoutMs: 1000,
      idleTimeoutMs: 1000,
      signal: controller.signal,
    })
    controller.abort()
    await expect(pendingAbort).rejects.toMatchObject({ code: 'cancelled' })

    await expect(
      readRpcResponse(feedStream([Buffer.from([1, 2, 3])]), { initialTimeoutMs: 1000, idleTimeoutMs: 1000 }),
    ).rejects.toMatchObject({ code: 'invalid-response' })
  })
})
