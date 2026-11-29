import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { DirectorySnapshot } from '../types.js'
import { runCommand, type RunWorld } from './runner.js'
import { COMMAND_LIMITS, resultNotice, validCommand, type QuickCommand, type RunResult } from './types.js'

const idPattern = /^[A-Za-z0-9_.:@-]{1,256}$/

class CommandFailure extends Error {
  constructor(
    readonly code: 'invalid-request' | 'input-limit' | 'not-found' | 'unavailable',
    readonly status = 400,
  ) {
    super(code)
  }
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}

async function body(request: IncomingMessage, signal: AbortSignal): Promise<Record<string, unknown>> {
  const size = request.headers['content-length']
  if (size !== undefined && (!/^\d+$/.test(String(size)) || Number(size) > COMMAND_LIMITS.bodyBytes))
    throw new CommandFailure('input-limit', 413)
  if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json')
    throw new CommandFailure('invalid-request', 415)
  const chunks: Buffer[] = []
  let total = 0
  const abort = () => request.destroy(new CommandFailure('unavailable', 408))
  signal.addEventListener('abort', abort, { once: true })
  try {
    if (signal.aborted) throw new CommandFailure('unavailable', 408)
    for await (const chunk of request) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += bytes.length
      if (total > COMMAND_LIMITS.bodyBytes) throw new CommandFailure('input-limit', 413)
      chunks.push(bytes)
    }
  } finally {
    signal.removeEventListener('abort', abort)
  }
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
    return value as Record<string, unknown>
  } catch {
    throw new CommandFailure('invalid-request')
  }
}

function requiredId(value: unknown): string {
  if (typeof value !== 'string' || !idPattern.test(value)) throw new CommandFailure('invalid-request')
  return value
}

function fields(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new CommandFailure('invalid-request')
}

/** The narrow library surface the routes need; CommandStore satisfies it structurally. */
export interface CommandLibrary {
  list(): readonly QuickCommand[]
  find(id: string): QuickCommand | undefined
  save(command: QuickCommand): Promise<QuickCommand>
  remove(id: string): Promise<boolean>
  touch(id: string): Promise<void>
}

export interface CommandDeps {
  store: CommandLibrary
  world: RunWorld
  /** Live Agent for the exact Session, or undefined when it is not running. */
  agent(sessionId: string): Agent | undefined
  now(): number
}

/**
 * Success stays out of the model loop: `inject` queues context for the next
 * pre-step without waking an idle driver, so a successful local command costs
 * zero model calls. Failures wake the Agent through `followup`.
 */
export function notifyAgent(
  agent: Agent | undefined,
  result: RunResult,
  command: Pick<QuickCommand, 'body' | 'successHint' | 'failureHint'>,
): 'injected' | 'woken' | 'no-agent' {
  if (!agent) return 'no-agent'
  const text = resultNotice(result, command)
  const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  if (result.status === 'success') {
    agent.inject(message)
    return 'injected'
  }
  agent.followup(message)
  return 'woken'
}

/** Owner admission precedes every read or write; no route lists arbitrary paths. */
export function commandsRoute(connection: Pick<HostConnectionHandle, 'admit'>, deps: CommandDeps) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    const admission = connection.admit(request)
    if ('rejection' in admission) {
      response.writeHead(admission.rejection)
      response.end()
      return
    }
    if (admission.peer.principal.kind !== 'owner') {
      response.writeHead(403)
      response.end()
      return
    }
    const cancellation = new AbortController()
    const cancel = () => cancellation.abort()
    request.once('aborted', cancel)
    response.once('close', () => {
      if (!response.writableEnded) cancel()
    })
    try {
      const url = new URL(request.url ?? '', 'http://route.invalid')
      if (url.pathname === '/dev-kit/api/commands') {
        if (request.method !== 'GET' && request.method !== 'HEAD') throw new CommandFailure('invalid-request', 405)
        json(response, 200, { commands: deps.store.list() })
        return
      }
      if (request.method !== 'POST') throw new CommandFailure('invalid-request', 405)
      const input = await body(request, cancellation.signal)

      if (url.pathname === '/dev-kit/api/commands/save') {
        fields(input, ['command'])
        const candidate = input.command
        if (!validCommand(candidate)) throw new CommandFailure('invalid-request')
        const existing = deps.store.find(candidate.id)
        const now = deps.now()
        // Timestamps and the use counter are server-owned: a client cannot forge
        // history, and its clock never has to agree with the Host's.
        if (existing !== undefined && (candidate.createdAt !== existing.createdAt || candidate.uses !== existing.uses))
          throw new CommandFailure('invalid-request')
        const command =
          existing === undefined
            ? { ...candidate, createdAt: now, updatedAt: now }
            : { ...candidate, createdAt: existing.createdAt, updatedAt: now }
        json(response, 200, { command: await deps.store.save(command) })
        return
      }

      if (url.pathname === '/dev-kit/api/commands/delete') {
        fields(input, ['id'])
        json(response, 200, { removed: await deps.store.remove(requiredId(input.id)) })
        return
      }

      if (url.pathname === '/dev-kit/api/commands/send') {
        fields(input, ['sessionId', 'commandId'])
        const sessionId = requiredId(input.sessionId)
        const command = deps.store.find(requiredId(input.commandId))
        if (command === undefined) throw new CommandFailure('not-found', 404)
        if (command.kind !== 'prompt') throw new CommandFailure('invalid-request')
        const agent = deps.agent(sessionId)
        if (agent === undefined) {
          json(response, 200, { rejected: 'no-agent' })
          return
        }
        agent.followup(createUserMessage({ content: [{ type: 'text', text: command.body }], source: { kind: 'user' } }))
        await deps.store.touch(command.id).catch(() => undefined)
        json(response, 200, { sent: true })
        return
      }

      if (url.pathname === '/dev-kit/api/commands/run') {
        fields(input, ['sessionId', 'commandId', 'directory'])
        const sessionId = requiredId(input.sessionId)
        const commandId = requiredId(input.commandId)
        if (typeof input.directory !== 'string') throw new CommandFailure('invalid-request')
        const command = deps.store.find(commandId)
        if (command === undefined) throw new CommandFailure('not-found', 404)
        const outcome = await runCommand(deps.world, sessionId, command, input.directory)
        if (outcome.status === 'rejected') {
          json(response, 200, { rejected: outcome.reason })
          return
        }
        await deps.store.touch(command.id).catch(() => undefined)
        const notified = notifyAgent(deps.agent(sessionId), outcome, command)
        json(response, 200, { result: outcome, notified })
        return
      }

      throw new CommandFailure('invalid-request', 404)
    } catch (error) {
      if (error instanceof CommandFailure) {
        json(response, error.status, { error: error.code })
        return
      }
      json(response, 503, { error: 'unavailable' })
    } finally {
      cancellation.abort()
    }
  }
}

export type { QuickCommand, DirectorySnapshot }
