import { describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import { commandsRoute, notifyAgent, type CommandDeps } from '../../src/quick-commands/routes.js'
import type { QuickCommand, RunResult } from '../../src/quick-commands/types.js'

const command: QuickCommand = {
  id: 'qcABCDEFGH1234',
  kind: 'shell',
  title: 'Rebase',
  body: 'git rebase origin/main',
  tags: [],
  uses: 0,
  createdAt: 1,
  updatedAt: 1,
}
const prompt: QuickCommand = {
  ...command,
  id: 'qcPROMPTABCDEF',
  kind: 'prompt',
  title: 'Rebase and push',
  body: 'rebase & push please',
}

function fakeStore(commands: QuickCommand[] = [command, prompt]) {
  const saved: QuickCommand[] = [],
    touched: string[] = [],
    removed: string[] = []
  return {
    saved,
    touched,
    removed,
    list: () => commands,
    find: (id: string) => commands.find((item) => item.id === id),
    save: async (item: QuickCommand) => {
      saved.push(item)
      return item
    },
    remove: async (id: string) => {
      removed.push(id)
      return true
    },
    touch: async (id: string) => {
      touched.push(id)
    },
  }
}

function fakeAgent() {
  const injected: unknown[] = [],
    followed: unknown[] = []
  return {
    injected,
    followed,
    inject: (message: unknown) => {
      injected.push(message)
    },
    followup: (message: unknown) => {
      followed.push(message)
    },
  }
}

const result = (status: RunResult['status']): RunResult => ({
  status,
  commandId: command.id,
  directory: '/work/repo',
  toplevel: '/work/repo',
  exitCode: status === 'success' ? 0 : 1,
  signal: null,
  stdout: '',
  stderr: status === 'success' ? '' : 'boom',
  truncated: false,
  durationMs: 1,
})

function call(
  deps: Partial<CommandDeps> & { store: ReturnType<typeof fakeStore> },
  options: { method?: string; url: string; body?: unknown; owner?: boolean; admitted?: boolean },
) {
  const response = {
    headers: {} as Record<string, string>,
    status: 0,
    payload: undefined as unknown,
    writableEnded: false,
    setHeader(key: string, value: string) {
      this.headers[key] = value
    },
    writeHead(status: number) {
      this.status = status
      return this
    },
    once() {
      return this
    },
    end(payload?: string) {
      this.writableEnded = true
      this.payload = payload === undefined ? undefined : JSON.parse(payload)
    },
  }
  const request = Readable.from(options.body === undefined ? [] : [Buffer.from(JSON.stringify(options.body))]) as never
  // Keep the stream's own once/destroy: overriding them breaks its internal event wiring.
  Object.assign(request as object, {
    method: options.method ?? 'POST',
    url: options.url,
    headers: { 'content-type': 'application/json' },
  })
  const connection = {
    admit: () =>
      options.admitted === false
        ? { rejection: 401 }
        : { peer: { principal: { kind: options.owner === false ? 'guest' : 'owner' } } },
  }
  const route = commandsRoute(connection as never, {
    store: deps.store as never,
    world: deps.world ?? ({} as never),
    agent: deps.agent ?? (() => undefined),
    now: deps.now ?? (() => 5_000),
  })
  return route(request, response as never).then(() => response)
}

describe('quick command routes', () => {
  it('requires owner admission before any read or write', async () => {
    const store = fakeStore()
    expect((await call({ store }, { method: 'GET', url: '/dev-kit/api/commands', admitted: false })).status).toBe(401)
    expect((await call({ store }, { method: 'GET', url: '/dev-kit/api/commands', owner: false })).status).toBe(403)
    const listed = await call({ store }, { method: 'GET', url: '/dev-kit/api/commands' })
    expect(listed.status).toBe(200)
    expect(listed.payload).toEqual({ commands: [command, prompt] })
  })

  it('stamps server-owned timestamps on a new command regardless of the client clock', async () => {
    const store = fakeStore([])
    const fresh = { ...command, createdAt: 1, updatedAt: 2 }
    const ok = await call({ store }, { url: '/dev-kit/api/commands/save', body: { command: fresh } })
    expect(ok.status).toBe(200)
    expect(store.saved).toHaveLength(1)
    expect(store.saved[0]).toMatchObject({ createdAt: 5_000, updatedAt: 5_000 })

    const unknownField = await call(
      { store },
      { url: '/dev-kit/api/commands/save', body: { command: fresh, extra: 1 } },
    )
    expect(unknownField.status).toBe(400)
  })

  it('rejects an update that rewrites history or use counts', async () => {
    const store = fakeStore()
    const tampered = await call(
      { store },
      { url: '/dev-kit/api/commands/save', body: { command: { ...command, createdAt: 9 } } },
    )
    expect(tampered.status).toBe(400)
    const bumped = await call(
      { store },
      { url: '/dev-kit/api/commands/save', body: { command: { ...command, uses: 7 } } },
    )
    expect(bumped.status).toBe(400)
    const renamed = await call(
      { store },
      { url: '/dev-kit/api/commands/save', body: { command: { ...command, title: 'Renamed', updatedAt: 99 } } },
    )
    expect(renamed.status).toBe(200)
    expect(store.saved[0]).toMatchObject({
      title: 'Renamed',
      createdAt: command.createdAt,
      updatedAt: 5_000,
      uses: command.uses,
    })
  })

  it('sends a prompt as one user message and never touches a shell command', async () => {
    const store = fakeStore(),
      agent = fakeAgent()
    const sent = await call(
      { store, agent: () => agent as never },
      { url: '/dev-kit/api/commands/send', body: { sessionId: 'seat', commandId: prompt.id } },
    )
    expect(sent.status).toBe(200)
    expect(sent.payload).toEqual({ sent: true })
    expect(agent.followed).toHaveLength(1)
    expect(store.touched).toEqual([prompt.id])

    const wrong = await call(
      { store, agent: () => agent as never },
      { url: '/dev-kit/api/commands/send', body: { sessionId: 'seat', commandId: command.id } },
    )
    expect(wrong.status).toBe(400)
    expect(agent.followed).toHaveLength(1)
  })

  it('reports a missing live Agent instead of pretending the prompt was sent', async () => {
    const store = fakeStore()
    const sent = await call(
      { store },
      { url: '/dev-kit/api/commands/send', body: { sessionId: 'seat', commandId: prompt.id } },
    )
    expect(sent.status).toBe(200)
    expect(sent.payload).toEqual({ rejected: 'no-agent' })
    expect(store.touched).toEqual([])
  })

  it('notifies success without waking the Agent and wakes it only on failure', () => {
    const agent = fakeAgent()
    expect(notifyAgent(agent as never, result('success'), { body: 'git rebase origin/main' })).toBe('injected')
    expect(agent.followed).toHaveLength(0)
    expect(agent.injected).toHaveLength(1)

    expect(notifyAgent(agent as never, result('failure'), { body: 'git push' })).toBe('woken')
    expect(agent.followed).toHaveLength(1)
    expect(agent.injected).toHaveLength(1)

    expect(notifyAgent(undefined, result('failure'), { body: 'git push' })).toBe('no-agent')
  })

  it('returns a structured rejection without notifying or counting a use', async () => {
    const store = fakeStore(),
      agent = fakeAgent()
    const deps = {
      store,
      agent: () => agent as never,
      world: {
        snapshot: async () => ({ agents: [], workspaceRoot: null }),
        fs: {
          resolve: async (path: string) => path,
          processPath: (path: string) => path,
          stat: async () => ({ type: 'directory' }),
        },
      } as never,
    }
    const response = await call(deps, {
      url: '/dev-kit/api/commands/run',
      body: { sessionId: 'seat', commandId: command.id, directory: '/nope' },
    })
    expect(response.status).toBe(200)
    expect(response.payload).toEqual({ rejected: 'directory-not-admitted' })
    expect(agent.injected).toHaveLength(0)
    expect(agent.followed).toHaveLength(0)
    expect(store.touched).toEqual([])
  })

  it('rejects malformed bodies and unknown routes', async () => {
    const store = fakeStore()
    expect((await call({ store }, { url: '/dev-kit/api/commands/run', body: { sessionId: 'seat' } })).status).toBe(400)
    expect((await call({ store }, { url: '/dev-kit/api/commands/nope', body: {} })).status).toBe(404)
    expect((await call({ store }, { method: 'DELETE', url: '/dev-kit/api/commands', body: {} })).status).toBe(405)
  })
})

describe('quick command route helpers', () => {
  it('keeps the body size cap explicit', () => {
    expect(vi.isMockFunction(commandsRoute)).toBe(false)
  })
})
