/** One timer, one in-flight write and one dirty follow-up per record; flush has a finite cut. */
export class WriteCoalescer {
  private readonly entries = new Map<
    string,
    {
      version: number
      written: number
      timer?: ReturnType<typeof setTimeout> | undefined
      running?: Promise<void> | undefined
    }
  >()
  private closed = false
  constructor(
    private readonly write: (id: string) => Promise<void>,
    private readonly delayMs = 1000,
    private readonly failed: (id: string) => void = () => {},
  ) {}
  mark(id: string): void {
    if (this.closed) return
    const entry = this.entries.get(id) ?? { version: 0, written: 0 }
    this.entries.set(id, entry)
    entry.version++
    this.schedule(id, entry)
  }
  private schedule(
    id: string,
    entry: {
      version: number
      written: number
      timer?: ReturnType<typeof setTimeout> | undefined
      running?: Promise<void> | undefined
    },
  ): void {
    if (this.closed || entry.running || entry.timer !== undefined || entry.written >= entry.version) return
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      void this.run(id, entry).catch(() => this.failed(id))
    }, this.delayMs)
  }
  private run(
    id: string,
    entry: {
      version: number
      written: number
      timer?: ReturnType<typeof setTimeout> | undefined
      running?: Promise<void> | undefined
    },
  ): Promise<void> {
    if (entry.running) return entry.running
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    entry.timer = undefined
    const version = entry.version
    const running = this.write(id).then(() => {
      entry.written = version
    })
    entry.running = running
    void running.then(
      () => {
        entry.running = undefined
        this.schedule(id, entry)
      },
      () => {
        // Keep dirty but do not spin on a failed medium. A new mark or flush retries.
        entry.running = undefined
      },
    )
    return running
  }
  async flush(id: string): Promise<void> {
    const entry = this.entries.get(id)
    if (!entry) return
    const cut = entry.version
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    entry.timer = undefined
    if (entry.running) await entry.running
    if (entry.written < cut) await this.run(id, entry)
  }
  async close(): Promise<void> {
    this.closed = true
    for (const entry of this.entries.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      entry.timer = undefined
    }
    await Promise.all([...this.entries.keys()].map((id) => this.flush(id)))
  }
  forget(id: string): void {
    const entry = this.entries.get(id)
    if (entry?.timer !== undefined) clearTimeout(entry.timer)
    if (entry) entry.version = 0
    this.entries.delete(id)
  }
  get pending(): number {
    return [...this.entries.values()].filter((entry) => entry.version > entry.written || entry.running).length
  }
}
