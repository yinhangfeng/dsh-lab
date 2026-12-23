import { createHash } from 'node:crypto'
import type { PeerStream } from './peer-stream.js'
import { PROXY_RESULT_MAX_BYTES, parseNetworkBinaryMetas } from './proxy-policy.js'
import type { NetworkBinaryMeta, NetworkRpcResponse } from './types.js'

/** RPC response wire framing: magic, header length, JSON header, then raw binary blobs. */
export const RPC_RESPONSE_MAGIC = 0x44525350 // "DRSP"
export const RPC_RESPONSE_PREFIX_BYTES = 8
export const RPC_RESPONSE_MAX_HEADER_BYTES = PROXY_RESULT_MAX_BYTES + 64 * 1024
export const RPC_BLOB_WRITE_CHUNK_BYTES = 64 * 1024

export interface RpcResponsePayload {
  response: NetworkRpcResponse
  blobs: Uint8Array[]
  /** Set by the framed reader once every blob's byte count and SHA-256 has been verified. */
  blobHashesVerified?: true
}

export interface ReadRpcResponseOptions {
  /** Max wait for the first response byte (tool execution time + grace). */
  initialTimeoutMs: number
  /** Max gap between response chunks once bytes have started arriving. */
  idleTimeoutMs: number
  signal?: AbortSignal
}

function invalidResponse(message = 'invalid-response'): Error {
  const error = new Error(message) as Error & { code: string }
  error.code = message
  return error
}

function normalizeBinary(raw: unknown): NetworkBinaryMeta[] | undefined {
  return parseNetworkBinaryMetas(raw)
}

/**
 * Write one framed RPC response over a PeerStream with backpressure. Header JSON is validated
 * and bounded; blobs are written as raw bytes in metadata order, never base64 encoded.
 */
export async function writeRpcResponse(
  stream: PeerStream,
  response: NetworkRpcResponse,
  blobs: readonly Uint8Array[],
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw invalidResponse('cancelled')
  const metas = normalizeBinary(response.binary)
  if (metas === undefined || metas.length !== blobs.length) throw invalidResponse('invalid-response')
  if (metas.length === 0 && response.binary !== undefined && response.binary.length === 0) {
    const { binary: _binary, ...withoutBinary } = response
    response = withoutBinary
  }
  for (let index = 0; index < metas.length; index += 1) {
    const blob = blobs[index]
    if (!(blob instanceof Uint8Array) || blob.byteLength !== metas[index]!.bytes) {
      throw invalidResponse('invalid-response')
    }
  }
  let headerBytes: Buffer
  try {
    headerBytes = Buffer.from(JSON.stringify(response), 'utf8')
  } catch {
    throw invalidResponse('invalid-response')
  }
  if (headerBytes.length === 0 || headerBytes.length > RPC_RESPONSE_MAX_HEADER_BYTES) {
    throw invalidResponse('result-too-large')
  }
  const prefix = Buffer.allocUnsafe(RPC_RESPONSE_PREFIX_BYTES)
  prefix.writeUInt32BE(RPC_RESPONSE_MAGIC, 0)
  prefix.writeUInt32BE(headerBytes.length, 4)

  const abort = (): void => {
    stream.destroy(invalidResponse('cancelled'))
  }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const headerFrame = Buffer.concat([prefix, headerBytes])
    if (!(await stream.writeAsync(headerFrame))) throw invalidResponse('stream-closed')
    for (const blob of blobs) {
      if (signal?.aborted) throw invalidResponse('cancelled')
      for (let offset = 0; offset < blob.byteLength; offset += RPC_BLOB_WRITE_CHUNK_BYTES) {
        if (signal?.aborted) throw invalidResponse('cancelled')
        const end = Math.min(blob.byteLength, offset + RPC_BLOB_WRITE_CHUNK_BYTES)
        const chunk = Buffer.from(blob.buffer, blob.byteOffset + offset, end - offset)
        if (!(await stream.writeAsync(chunk))) throw invalidResponse('stream-closed')
      }
    }
    if (signal?.aborted) throw invalidResponse('cancelled')
    stream.end()
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}

class StreamReader {
  private readonly stream: PeerStream
  private readonly idleTimeoutMs: number
  private readonly signal: AbortSignal | undefined
  private chunks: Buffer[] = []
  private queuedBytes = 0
  private ended = false
  private closedError: Error | undefined
  private waiter:
    | {
        resolve: () => void
        reject: (error: Error) => void
        timer: ReturnType<typeof setTimeout>
      }
    | undefined
  private cleaned = false

  constructor(stream: PeerStream, idleTimeoutMs: number, signal?: AbortSignal) {
    this.stream = stream
    this.idleTimeoutMs = idleTimeoutMs
    this.signal = signal
    const onAbort = (): void => this.fail(invalidResponse('cancelled'))
    signal?.addEventListener('abort', onAbort, { once: true })
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort)
    }
    this.cleanupAbort = cleanup
    stream.onData((chunk) => {
      if (this.closedError !== undefined || this.ended) return
      if (chunk.length === 0) return
      this.chunks.push(chunk)
      this.queuedBytes += chunk.length
      this.notify()
    })
    stream.onEnd(() => {
      this.ended = true
      this.notify()
    })
    stream.onClose((error) => {
      if (this.closedError === undefined) {
        if (error !== undefined) this.closedError = error
        else if (!this.ended) this.closedError = invalidResponse('stream-closed')
      }
      this.cleanup()
      this.notify()
    })
  }

  private cleanupAbort: () => void

  private cleanup(): void {
    if (this.cleaned) return
    this.cleaned = true
    this.cleanupAbort()
  }

  private fail(error: Error): void {
    if (this.closedError !== undefined) return
    this.closedError = error
    this.cleanup()
    if (!this.stream.isClosed) this.stream.destroy(error)
    this.notify()
  }

  private notify(): void {
    const waiter = this.waiter
    if (waiter === undefined) return
    if (this.queuedBytes > 0 || this.ended || this.closedError !== undefined) {
      this.waiter = undefined
      clearTimeout(waiter.timer)
      waiter.resolve()
    }
  }

  private wait(timeoutMs: number): Promise<void> {
    if (this.queuedBytes > 0 || this.ended || this.closedError !== undefined) return Promise.resolve()
    if (this.waiter !== undefined) {
      return new Promise<void>((resolve, reject) => {
        const prior = this.waiter!
        const priorResolve = prior.resolve
        const priorReject = prior.reject
        prior.resolve = () => {
          priorResolve()
          resolve()
        }
        prior.reject = (error) => {
          priorReject(error)
          reject(error)
        }
      })
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = undefined
        this.fail(invalidResponse('stream-timeout'))
        reject(invalidResponse('stream-timeout'))
      }, timeoutMs)
      timer.unref?.()
      this.waiter = { resolve, reject, timer }
    })
  }

  async readInto(target: Buffer, timeoutMs: number): Promise<void> {
    let filled = 0
    while (filled < target.length) {
      if (this.closedError !== undefined) throw this.closedError
      if (this.queuedBytes === 0) {
        if (this.ended) throw invalidResponse('invalid-response')
        await this.wait(timeoutMs)
        continue
      }
      const chunk = this.chunks[0]!
      const take = Math.min(chunk.length, target.length - filled)
      chunk.copy(target, filled, 0, take)
      filled += take
      this.queuedBytes -= take
      if (take === chunk.length) this.chunks.shift()
      else this.chunks[0] = chunk.subarray(take)
    }
  }

  async assertEnd(timeoutMs: number): Promise<void> {
    while (!this.ended) {
      if (this.closedError !== undefined) throw this.closedError
      if (this.queuedBytes > 0) throw invalidResponse('invalid-response')
      await this.wait(timeoutMs)
    }
    if (this.closedError !== undefined) throw this.closedError
    if (this.queuedBytes !== 0) throw invalidResponse('invalid-response')
  }

  close(): void {
    this.cleanup()
  }
}

/**
 * Read one framed RPC response. Header and blobs are consumed incrementally; each completed
 * blob's sha256 is verified before it is returned, and trailing bytes before FIN are rejected.
 */
export async function readRpcResponse(
  stream: PeerStream,
  options: ReadRpcResponseOptions,
): Promise<RpcResponsePayload> {
  const reader = new StreamReader(stream, options.idleTimeoutMs, options.signal)
  try {
    const prefix = Buffer.alloc(RPC_RESPONSE_PREFIX_BYTES)
    await reader.readInto(prefix, options.initialTimeoutMs)
    if (prefix.readUInt32BE(0) !== RPC_RESPONSE_MAGIC) throw invalidResponse('invalid-response')
    const headerLength = prefix.readUInt32BE(4)
    if (headerLength === 0 || headerLength > RPC_RESPONSE_MAX_HEADER_BYTES) {
      throw invalidResponse('invalid-response')
    }
    const headerBytes = Buffer.alloc(headerLength)
    await reader.readInto(headerBytes, options.idleTimeoutMs)
    let parsed: unknown
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(headerBytes))
    } catch {
      throw invalidResponse('invalid-response')
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw invalidResponse('invalid-response')
    }
    const response = parsed as Partial<NetworkRpcResponse>
    if (typeof response.ok !== 'boolean') throw invalidResponse('invalid-response')
    const metas = normalizeBinary(response.binary)
    if (metas === undefined) throw invalidResponse('invalid-response')
    const normalized: NetworkRpcResponse = {
      ok: response.ok,
      ...(response.result === undefined ? {} : { result: response.result }),
      ...(typeof response.error === 'string' ? { error: response.error } : {}),
      ...(metas.length === 0 ? {} : { binary: metas }),
    }
    const blobs: Uint8Array[] = []
    for (const meta of metas) {
      const blob = Buffer.allocUnsafe(meta.bytes)
      await reader.readInto(blob, options.idleTimeoutMs)
      const digest = createHash('sha256').update(blob).digest('hex')
      if (digest !== meta.sha256) throw invalidResponse('invalid-response')
      blobs.push(blob)
    }
    await reader.assertEnd(options.idleTimeoutMs)
    return { response: normalized, blobs, blobHashesVerified: true }
  } catch (error) {
    reader.close()
    if (!stream.isClosed) stream.destroy(error instanceof Error ? error : invalidResponse('invalid-response'))
    throw error
  } finally {
    reader.close()
  }
}
