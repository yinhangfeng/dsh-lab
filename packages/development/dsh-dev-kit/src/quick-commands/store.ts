import type { KvUnit } from '@deepseek-ai/dsh-storage'
import { COMMAND_LIMITS, normalizeCommand, validCommand, type QuickCommand } from './types.js'

export interface StoredCommands {
  schemaVersion: 1
  commands: QuickCommand[]
}
const TABLE = 'commands'
const KEY = 'library'

function validStored(candidate: unknown): candidate is StoredCommands {
  if (typeof candidate !== 'object' || candidate === null) return false
  const value = candidate as Record<string, unknown>
  return (
    value.schemaVersion === 1 &&
    Array.isArray(value.commands) &&
    value.commands.length <= COMMAND_LIMITS.commands &&
    value.commands.every(validCommand)
  )
}

/**
 * One owned record holding the whole library. Writes are serialized and the
 * in-memory snapshot is only replaced after the medium accepted it, so a failed
 * write never silently diverges from disk.
 */
export class CommandStore {
  private writes: Promise<void> = Promise.resolve()
  private commands: QuickCommand[] = []
  private loaded = false

  constructor(private readonly unit: KvUnit) {}

  async load(): Promise<void> {
    const snapshot = await this.unit.loadAll()
    const candidate = (snapshot.tables[TABLE] ?? {})[KEY]
    if (candidate === undefined) {
      this.loaded = true
      return
    }
    if (!validStored(candidate)) throw new Error('Invalid Dev Kit quick command library')
    this.commands = candidate.commands.map(normalizeCommand)
    this.loaded = true
  }

  list(): readonly QuickCommand[] {
    return this.commands
  }

  find(id: string): QuickCommand | undefined {
    return this.commands.find((command) => command.id === id)
  }

  async save(candidate: QuickCommand): Promise<QuickCommand> {
    const command = normalizeCommand(candidate)
    const index = this.commands.findIndex((existing) => existing.id === command.id)
    if (index === -1 && this.commands.length >= COMMAND_LIMITS.commands)
      throw new Error('Dev Kit quick command capacity reached')
    const next = [...this.commands]
    if (index === -1) next.push(command)
    else next[index] = command
    await this.commit(next)
    return command
  }

  async remove(id: string): Promise<boolean> {
    if (!this.find(id)) return false
    await this.commit(this.commands.filter((command) => command.id !== id))
    return true
  }

  /** Record one use without changing the command's content or ordering. */
  async touch(id: string): Promise<void> {
    const index = this.commands.findIndex((command) => command.id === id)
    if (index === -1) return
    const next = [...this.commands]
    next[index] = { ...next[index]!, uses: next[index]!.uses + 1 }
    await this.commit(next)
  }

  private async commit(next: QuickCommand[]): Promise<void> {
    if (!this.loaded) throw new Error('Dev Kit quick command library is not loaded')
    const payload: StoredCommands = { schemaVersion: 1, commands: next }
    const operation = this.writes.then(() => this.unit.putRecord(TABLE, KEY, payload))
    this.writes = operation.catch(() => {})
    await operation
    this.commands = next
  }

  async close(): Promise<void> {
    await this.writes
    await this.unit.close()
  }
}
