const MAX_PENDING_STREAM_BYTES = 16 * 1024 * 1024

export interface PeerStreamHooks {
  sendData(streamId: number, chunk: Buffer): void | Promise<void>
  sendFin(streamId: number): void
  sendRst(streamId: number): void
  onClosed(streamId: number): void
}

export type PeerStreamKind = 'rpc' | 'exec'

/**
 * One bidirectional logical stream inside a PeerSession. Data arrives in order because the
 * enclosing ARQ layer delivers reliable packets in sequence. Callers attach callbacks with
 * `onData/onEnd/onClose`; chunks arriving before a callback is attached are buffered.
 */
export class PeerStream {
  readonly streamId: number
  readonly kind: PeerStreamKind
  private readonly hooks: PeerStreamHooks
  private dataListeners = new Set<(chunk: Buffer) => void>()
  private endListeners = new Set<() => void>()
  private closeListeners = new Set<(error?: Error) => void>()
  private pendingData: Buffer[] = []
  private pendingBytes = 0
  private localEnded = false
  private remoteEnded = false
  private closed = false
  private closeError: Error | undefined

  constructor(streamId: number, kind: PeerStreamKind, hooks: PeerStreamHooks) {
    this.streamId = streamId
    this.kind = kind
    this.hooks = hooks
  }

  get isClosed(): boolean {
    return this.closed
  }

  get isLocalEnded(): boolean {
    return this.localEnded
  }

  get isRemoteEnded(): boolean {
    return this.remoteEnded
  }

  write(data: Buffer | string): boolean {
    if (this.closed || this.localEnded) return false
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')
    if (buffer.length > 0) {
      const pending = this.hooks.sendData(this.streamId, buffer)
      if (pending !== undefined && typeof pending.then === 'function') {
        void pending.catch(() => undefined)
      }
    }
    return true
  }

  /** Write while honoring transport backpressure. Returns false if the stream is closed. */
  async writeAsync(data: Buffer | string): Promise<boolean> {
    if (this.closed || this.localEnded) return false
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')
    if (buffer.length > 0) {
      const pending = this.hooks.sendData(this.streamId, buffer)
      if (pending !== undefined && typeof pending.then === 'function') await pending
    }
    return !this.closed
  }

  end(data?: Buffer | string): void {
    if (this.closed || this.localEnded) return
    if (data !== undefined && (Buffer.isBuffer(data) ? data.length : data.length) > 0) this.write(data)
    if (this.closed || this.localEnded) return
    this.localEnded = true
    this.hooks.sendFin(this.streamId)
    this.maybeClose()
  }

  /** Abort this stream and notify the peer (RST). Used by cancellation and error paths. */
  destroy(error?: Error): void {
    if (this.closed) return
    if (!this.localEnded || !this.remoteEnded) this.hooks.sendRst(this.streamId)
    this.finish(error)
  }

  onData(listener: (chunk: Buffer) => void): this {
    if (this.closed) return this
    this.dataListeners.add(listener)
    if (this.pendingData.length > 0) {
      const queued = this.pendingData
      this.pendingData = []
      this.pendingBytes = 0
      for (const chunk of queued) {
        if (this.closed) break
        listener(chunk)
      }
    }
    return this
  }

  onEnd(listener: () => void): this {
    if (this.remoteEnded && !this.closed) listener()
    else if (!this.closed) this.endListeners.add(listener)
    return this
  }

  onClose(listener: (error?: Error) => void): this {
    if (this.closed) listener(this.closeError)
    else this.closeListeners.add(listener)
    return this
  }

  /** @internal */
  pushData(chunk: Buffer): void {
    if (this.closed || this.remoteEnded) return
    if (this.dataListeners.size > 0) {
      for (const listener of Array.from(this.dataListeners)) {
        if (this.closed) break
        listener(chunk)
      }
      return
    }
    this.pendingData.push(chunk)
    this.pendingBytes += chunk.length
    if (this.pendingBytes > MAX_PENDING_STREAM_BYTES) {
      this.destroy(new Error('stream-buffer-overflow'))
    }
  }

  /** @internal */
  pushEnd(): void {
    if (this.closed || this.remoteEnded) return
    this.remoteEnded = true
    if (this.dataListeners.size === 0 && this.pendingData.length === 0) {
      // Nothing to flush; notify end listeners immediately.
    } else if (this.dataListeners.size === 0) {
      this.flushBufferedToLateListeners()
    }
    for (const listener of Array.from(this.endListeners)) listener()
    this.endListeners.clear()
    this.maybeClose()
  }

  private flushBufferedToLateListeners(): void {
    // Keep buffered data available for a listener attached later; only mark end.
  }

  /** @internal */
  pushReset(error = new Error('stream-reset')): void {
    this.finish(error)
  }

  /** @internal Session closed or path gone. */
  fail(error: Error): void {
    this.finish(error)
  }

  private maybeClose(): void {
    if (this.localEnded && this.remoteEnded) this.finish()
  }

  private finish(error?: Error): void {
    if (this.closed) return
    this.closed = true
    this.closeError = error
    this.hooks.onClosed(this.streamId)
    for (const listener of Array.from(this.closeListeners)) listener(error)
    this.closeListeners.clear()
    this.dataListeners.clear()
    this.endListeners.clear()
    this.pendingData = []
    this.pendingBytes = 0
  }

  /** Collect the full remote payload, rejecting on reset/overflow/timeout. */
  collect(options: { maxBytes: number; timeoutMs: number }): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let total = 0
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (error?: Error, value?: Buffer): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        if (error) reject(error)
        else resolve(value ?? Buffer.alloc(0))
      }
      timer = setTimeout(() => {
        this.destroy(new Error('stream-timeout'))
        finish(new Error('stream-timeout'))
      }, options.timeoutMs)
      timer.unref?.()
      this.onData((chunk) => {
        total += chunk.length
        if (total > options.maxBytes) {
          this.destroy(new Error('stream-too-large'))
          finish(new Error('stream-too-large'))
          return
        }
        chunks.push(chunk)
      })
      this.onEnd(() => finish(undefined, Buffer.concat(chunks)))
      this.onClose((error) => {
        if (!settled) finish(error ?? new Error('stream-closed'))
      })
    })
  }
}
