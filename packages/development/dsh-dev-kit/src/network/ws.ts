import { EventEmitter } from 'node:events'
import { createHash, randomBytes } from 'node:crypto'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Duplex } from 'node:stream'
import { TextDecoder } from 'node:util'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true })

export interface WebSocketOptions {
  maxMessageBytes?: number
}

export interface ConnectWebSocketOptions extends WebSocketOptions {
  headers?: Record<string, string>
  signal?: AbortSignal
  timeoutMs?: number
}

/** Write a minimal HTTP error response on an upgraded/detached socket and close it. */
export function writeHttpError(
  socket: Duplex,
  status: number,
  reason: string,
  extraHeaders: Record<string, string> = {},
): void {
  const body = JSON.stringify({ error: reason })
  const headers = [
    `HTTP/1.1 ${status} ${httpStatusText(status)}`,
    'Connection: close',
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Cache-Control: no-store',
    'X-Content-Type-Options: nosniff',
    ...Object.entries(extraHeaders).map(([key, value]) => `${key}: ${value}`),
    '',
    body,
  ].join('\r\n')
  try {
    if (!socket.destroyed) socket.end(headers)
  } catch {
    socket.destroy()
  }
}

function httpStatusText(status: number): string {
  switch (status) {
    case 400:
      return 'Bad Request'
    case 401:
      return 'Unauthorized'
    case 403:
      return 'Forbidden'
    case 404:
      return 'Not Found'
    case 405:
      return 'Method Not Allowed'
    case 409:
      return 'Conflict'
    case 426:
      return 'Upgrade Required'
    default:
      return 'Error'
  }
}

function headerString(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value.join(', ') : (value ?? '')
}

function computeAccept(key: string): string {
  return createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
}

/**
 * Minimal RFC 6455 connection used by the relay control channel: text messages only,
 * masking enforced by role, fragmentation, ping/pong and close control frames, 64 KiB cap.
 */
export class MiniWebSocket extends EventEmitter {
  private readonly socket: Duplex
  private readonly isClient: boolean
  private readonly maxMessageBytes: number
  private buffer: Buffer = Buffer.alloc(0)
  private fragments: Buffer[] = []
  private fragmentOpcode: number | null = null
  private fragmentBytes = 0
  private closeSent = false
  private closeCode: number
  private closeReason: string
  private closeTimer: NodeJS.Timeout | undefined
  private closeEmitted = false

  constructor(socket: Duplex, isClient: boolean, options: WebSocketOptions & { head?: Buffer } = {}) {
    super()
    this.socket = socket
    this.isClient = isClient
    this.maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES
    this.closeCode = 1006
    this.closeReason = ''
    socket.on('data', (chunk: Buffer) => this.feed(chunk))
    socket.on('error', (error: Error) => {
      if (this.listenerCount('error') > 0) this.emit('error', error)
    })
    socket.on('close', () => {
      if (this.closeTimer !== undefined) clearTimeout(this.closeTimer)
      if (this.closeEmitted) return
      this.closeEmitted = true
      this.emit('close', this.closeCode, this.closeReason)
    })
    if (options.head !== undefined && options.head.length > 0) {
      const head = options.head
      // Defer bytes that arrived alongside the HTTP upgrade until the caller has attached
      // its message listener on the next tick; otherwise a challenge frame coalesced with
      // the 101 response is emitted before anyone can hear it and is lost.
      if (typeof socket.pause === 'function') socket.pause()
      setImmediate(() => {
        try {
          if (!socket.destroyed) this.feed(head)
        } finally {
          if (typeof socket.resume === 'function') socket.resume()
        }
      })
    }
  }

  get open(): boolean {
    return !this.socket.destroyed && !this.closeSent
  }

  sendText(text: string): boolean {
    if (!this.open) return false
    const payload = Buffer.from(text, 'utf8')
    if (payload.length > this.maxMessageBytes) throw new RangeError('websocket-message-too-large')
    return this.writeFrame(0x1, payload)
  }

  sendBinary(payload: Buffer): boolean {
    if (!this.open) return false
    if (payload.length > this.maxMessageBytes) throw new RangeError('websocket-message-too-large')
    return this.writeFrame(0x2, payload)
  }

  ping(payload: Buffer = Buffer.alloc(0)): boolean {
    return this.sendControl(0x9, payload)
  }

  pong(payload: Buffer = Buffer.alloc(0)): boolean {
    return this.sendControl(0xa, payload)
  }

  close(code = 1000, reason = ''): void {
    if (this.closeSent || this.socket.destroyed) return
    this.closeSent = true
    const reasonBytes = Buffer.from(reason, 'utf8').subarray(0, 123)
    const payload = Buffer.alloc(2 + reasonBytes.length)
    payload.writeUInt16BE(code, 0)
    reasonBytes.copy(payload, 2)
    this.writeRawFrame(0x8, payload)
    try {
      this.socket.end()
    } catch {
      this.socket.destroy()
    }
    this.closeTimer = setTimeout(() => this.socket.destroy(), 1_000)
    this.closeTimer.unref?.()
  }

  destroy(): void {
    this.socket.destroy()
  }

  private sendControl(opcode: number, payload: Buffer): boolean {
    if (!this.open) return false
    if (payload.length > 125) throw new RangeError('websocket-control-too-large')
    return this.writeFrame(opcode, payload)
  }

  private writeFrame(opcode: number, payload: Buffer): boolean {
    if (this.socket.destroyed || this.closeSent) return false
    this.writeRawFrame(opcode, payload)
    return true
  }

  private writeRawFrame(opcode: number, payload: Buffer): void {
    if (this.socket.destroyed) return
    const length = payload.length
    let headerLength = 2
    if (length >= 126 && length <= 0xffff) headerLength += 2
    else if (length > 0xffff) headerLength += 8
    const mask = this.isClient
    if (mask) headerLength += 4
    const frame = Buffer.allocUnsafe(headerLength + length)
    frame[0] = 0x80 | opcode
    if (length < 126) {
      frame[1] = (mask ? 0x80 : 0) | length
    } else if (length <= 0xffff) {
      frame[1] = (mask ? 0x80 : 0) | 126
      frame.writeUInt16BE(length, 2)
    } else {
      frame[1] = (mask ? 0x80 : 0) | 127
      frame.writeBigUInt64BE(BigInt(length), 2)
    }
    let offset = 2 + (length < 126 ? 0 : length <= 0xffff ? 2 : 8)
    if (mask) {
      const key = randomBytes(4)
      key.copy(frame, offset)
      offset += 4
      for (let index = 0; index < length; index += 1) {
        frame[offset + index] = payload[index]! ^ key[index % 4]!
      }
    } else {
      payload.copy(frame, offset)
    }
    try {
      this.socket.write(frame)
    } catch {
      this.socket.destroy()
    }
  }

  private fail(code: number, reason: string): void {
    this.closeCode = code
    this.closeReason = reason
    if (!this.closeSent) {
      this.closeSent = true
      const reasonBytes = Buffer.from(reason, 'utf8').subarray(0, 123)
      const payload = Buffer.alloc(2 + reasonBytes.length)
      payload.writeUInt16BE(code, 0)
      reasonBytes.copy(payload, 2)
      try {
        this.writeRawFrame(0x8, payload)
      } catch {
        // Ignore; the socket is destroyed below.
      }
      if (this.listenerCount('error') > 0) this.emit('error', new Error(reason))
    }
    try {
      this.socket.end(() => this.socket.destroy())
    } catch {
      this.socket.destroy()
    }
    if (!this.socket.destroyed) {
      this.closeTimer = setTimeout(() => this.socket.destroy(), 1_000)
      this.closeTimer.unref?.()
    }
  }

  private feed(chunk: Buffer): void {
    if (this.socket.destroyed) return
    if (chunk.length === 0) return
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk])
    // Bound the parser buffer by one maximum-size frame + header when not fragmented.
    if (this.buffer.length > this.maxMessageBytes + 14 && this.fragmentOpcode === null) {
      this.fail(1009, 'message-too-large')
      return
    }
    while (this.buffer.length >= 2) {
      const first = this.buffer[0]!
      const second = this.buffer[1]!
      const fin = (first & 0x80) !== 0
      const rsv = first & 0x70
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      const length7 = second & 0x7f
      if (rsv !== 0) return this.fail(1002, 'reserved-bits')
      if (opcode >= 8) {
        if (!fin || length7 > 125) return this.fail(1002, 'invalid-control-frame')
      }
      const expectedMask = !this.isClient
      if (masked !== expectedMask) return this.fail(1002, 'masking-violation')
      let headerLength = 2
      let length = length7
      if (length7 === 126) {
        headerLength += 2
        if (this.buffer.length < headerLength) return
        length = this.buffer.readUInt16BE(2)
        if (length < 126) return this.fail(1002, 'non-minimal-length')
      } else if (length7 === 127) {
        headerLength += 8
        if (this.buffer.length < headerLength) return
        const big = this.buffer.readBigUInt64BE(2)
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) return this.fail(1009, 'message-too-large')
        length = Number(big)
        if (length <= 0xffff) return this.fail(1002, 'non-minimal-length')
      }
      if (length > this.maxMessageBytes) return this.fail(1009, 'message-too-large')
      const maskOffset = headerLength
      if (masked) headerLength += 4
      if (this.buffer.length < headerLength + length) return
      const payload = Buffer.from(this.buffer.subarray(headerLength, headerLength + length))
      if (masked) {
        const key = this.buffer.subarray(maskOffset, maskOffset + 4)
        for (let index = 0; index < length; index += 1) payload[index] = payload[index]! ^ key[index % 4]!
      }
      this.buffer = this.buffer.subarray(headerLength + length)
      this.handleFrame(fin, opcode, payload)
      if (this.socket.destroyed) return
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === 0x8) {
      if (payload.length === 1) return this.fail(1002, 'invalid-close-frame')
      let code = 1005
      let reason = ''
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0)
        try {
          reason = decoder.decode(payload.subarray(2))
        } catch {
          return this.fail(1007, 'invalid-utf8')
        }
      }
      if (!this.closeSent) {
        this.closeSent = true
        this.writeRawFrame(0x8, payload)
        try {
          this.socket.end()
        } catch {
          this.socket.destroy()
        }
      }
      this.emit('close', code, reason)
      this.closeEmitted = true
      return
    }
    if (opcode === 0x9) {
      this.pong(payload)
      this.emit('ping', payload)
      return
    }
    if (opcode === 0xa) {
      this.emit('pong', payload)
      return
    }
    if (opcode === 0x0) {
      if (this.fragmentOpcode === null) return this.fail(1002, 'unexpected-continuation')
      this.fragmentBytes += payload.length
      if (this.fragmentBytes > this.maxMessageBytes) return this.fail(1009, 'message-too-large')
      this.fragments.push(payload)
      if (!fin) return
      const combined = Buffer.concat(this.fragments)
      const messageOpcode = this.fragmentOpcode
      this.fragments = []
      this.fragmentBytes = 0
      this.fragmentOpcode = null
      this.deliver(messageOpcode, combined)
      return
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (this.fragmentOpcode !== null) return this.fail(1002, 'interleaved-data')
      if (fin) return this.deliver(opcode, payload)
      this.fragmentOpcode = opcode
      this.fragments = [payload]
      this.fragmentBytes = payload.length
      return
    }
    this.fail(1002, 'unknown-opcode')
  }

  private deliver(opcode: number, payload: Buffer): void {
    if (opcode === 0x1) {
      let text: string
      try {
        text = decoder.decode(payload)
      } catch {
        return this.fail(1007, 'invalid-utf8')
      }
      this.emit('message', text)
    } else {
      this.emit('message', payload)
    }
  }
}

/** Upgrade an incoming HTTP request to a server-side WebSocket, or write a 400 response. */
export function acceptWebSocket(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  options: WebSocketOptions = {},
): MiniWebSocket | undefined {
  const upgrade = headerString(request.headers.upgrade).toLowerCase()
  const version = headerString(request.headers['sec-websocket-version']).trim()
  const key = headerString(request.headers['sec-websocket-key']).trim()
  if (upgrade !== 'websocket' || version !== '13' || !/^[A-Za-z0-9+/]{22}==$/.test(key)) {
    writeHttpError(socket, 400, 'invalid-websocket-handshake')
    return undefined
  }
  const accept = computeAccept(key)
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'),
  )
  return new MiniWebSocket(socket, false, { ...options, head })
}

function abortError(signal: AbortSignal): Error {
  const reason = (signal as AbortSignal & { reason?: unknown }).reason
  return reason instanceof Error ? reason : new Error('aborted')
}

/** Dial a ws:// or wss:// URL, validating the 101 upgrade and Sec-WebSocket-Accept header. */
export function connectWebSocket(url: string, options: ConnectWebSocketOptions = {}): Promise<MiniWebSocket> {
  return new Promise((resolve, reject) => {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      reject(new Error('invalid-websocket-url'))
      return
    }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      reject(new Error('invalid-websocket-url'))
      return
    }
    if (options.signal?.aborted) {
      reject(abortError(options.signal))
      return
    }
    const secure = parsed.protocol === 'wss:'
    const key = randomBytes(16).toString('base64')
    const expectedAccept = computeAccept(key)
    const timeoutMs = options.timeoutMs ?? 10_000
    let settled = false
    let timer: NodeJS.Timeout | undefined
    let activeSocket: Duplex | undefined
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      activeSocket?.destroy()
      reject(error)
    }
    const onAbort = (): void => {
      fail(abortError(options.signal!))
      request.destroy()
    }
    const request = (secure ? httpsRequest : httpRequest)({
      hostname: parsed.hostname,
      port: parsed.port !== '' ? Number(parsed.port) : secure ? 443 : 80,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        ...options.headers,
      },
    })
    timer = setTimeout(() => {
      const error = new Error('websocket-handshake-timeout')
      fail(error)
      request.destroy()
    }, timeoutMs)
    timer.unref?.()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    request.once('upgrade', (response, socket, head) => {
      activeSocket = socket
      if (settled) {
        socket.destroy()
        return
      }
      const upgrade = headerString(response.headers.upgrade).toLowerCase()
      const accept = headerString(response.headers['sec-websocket-accept']).trim()
      if (response.statusCode !== 101 || upgrade !== 'websocket' || accept !== expectedAccept) {
        socket.destroy()
        fail(new Error(`websocket-upgrade-rejected:${response.statusCode ?? 0}`))
        return
      }
      settled = true
      cleanup()
      try {
        const connection = new MiniWebSocket(socket, true, { ...options, head })
        resolve(connection)
      } catch (error) {
        socket.destroy()
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
    request.once('response', (response) => {
      response.resume()
      fail(new Error(`websocket-upgrade-rejected:${response.statusCode ?? 0}`))
    })
    request.once('error', (error) => fail(error))
    request.end()
  })
}
