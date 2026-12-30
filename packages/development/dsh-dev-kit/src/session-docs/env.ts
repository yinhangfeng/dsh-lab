/**
 * The write-side half of the docs convention: the environment variable naming the
 * directory an Agent writes its conversation's documents into.
 *
 * The Host resolves a conversation's tree root and workspace before reading, but
 * an Agent cannot, so the same answer is published as a `DSH_*` fact for its shell
 * tools. A subagent or a sidebar conversation therefore sees the conversation's
 * directory rather than one of its own, and a child started in a different working
 * directory still lands in the conversation's workspace.
 */
import { rootOfAgent, type AgentLike, type SubagentTreesLike } from './root.js'
import { docsPath } from './site.js'
import { workspaceForSession, type SessionsLike, type WorkspaceRegistryLike } from './workspace.js'

/** Variable the convention points at; namespaced so no other contributor owns it. */
export const DOCS_DIR_ENV = 'DSH_DEV_KIT_DOCS_DIR'

/** Contributor name used in diagnostics and duplicate detection. */
const CONTRIBUTOR = 'dev-kit-session-docs'

/** Minimal shape of the shell environment registry. */
export interface ShellEnvLike {
  register: (contributor: {
    name: string
    variables: Record<string, { description: string }>
    resolve: (execution: { agent?: AgentLike }) => Record<string, string>
  }) => () => void
}

/** Registration result, so a refusal is reported rather than assumed. */
export interface DocsSessionEnv {
  /** Present when the variable is published; releases it on a switch change. */
  release?: () => void
  /** Present when nothing was published. */
  reason?: string
}

/** Everything the contributor needs. Every service is read on demand. */
export interface DocsSessionEnvOptions {
  /** Shell environment registry; absent on a Host without shell tools. */
  shellEnv: ShellEnvLike | undefined
  /** Subagent tree service, read per execution so a late one is still used. */
  subagents: () => SubagentTreesLike | undefined
  /** Workspace registry, read per execution. */
  registry: () => WorkspaceRegistryLike | undefined
  /** Live Session registry, read per execution. */
  sessions: () => SessionsLike | undefined
  /** Configuration switch; when false nothing is registered. */
  enabled: boolean
  /** Reports the first execution that finds no directory, so the gap is diagnosable. */
  warn?: (message: string) => void
}

/**
 * Directory the conversation owning one Agent writes into.
 *
 * Deliberately the same resolution the viewer uses, so the file an Agent writes is
 * the file the panel reads even when the Agent's own working directory differs.
 * @param options - the service readers.
 * @param agent - the live Agent asking where to write.
 * @returns the absolute docs directory, or `undefined` when no workspace resolves.
 */
export function docsDirectoryFor(
  options: Pick<DocsSessionEnvOptions, 'subagents' | 'registry' | 'sessions' | 'warn'>,
  agent: AgentLike,
): string | undefined {
  const root = rootOfAgent(options.subagents(), agent)
  const workspace = workspaceForSession(
    options.registry(),
    options.sessions(),
    root,
    options.warn === undefined ? undefined : { warn: options.warn },
  )
  if (workspace === undefined) return undefined
  return docsPath(workspace, root)
}

/**
 * Publish the conversation's docs directory to the model's shell tools.
 * @param options - the shell environment registry, the service readers and the switch.
 * @returns the disposer, or a reason when the variable could not be published.
 */
export function registerDocsSessionEnv(options: DocsSessionEnvOptions): DocsSessionEnv {
  const { shellEnv, enabled } = options
  if (!enabled) return { reason: 'disabled' }
  if (!shellEnv || typeof shellEnv.register !== 'function') return { reason: 'unavailable' }
  // One warning per registration: a read path must not log on every shell call.
  let warned = false
  let warnedEnvironment = false
  try {
    const release = shellEnv.register({
      name: CONTRIBUTOR,
      variables: {
        [DOCS_DIR_ENV]: {
          description: 'Directory this conversation writes its documents into',
        },
      },
      resolve: (execution) => {
        // A shell call outside any Agent has no conversation to name.
        if (execution.agent === undefined) return {}
        const directory = docsDirectoryFor(
          {
            subagents: options.subagents,
            registry: options.registry,
            sessions: options.sessions,
            ...(options.warn === undefined
              ? {}
              : {
                  warn: (message: string) => {
                    if (warnedEnvironment) return
                    warnedEnvironment = true
                    options.warn?.(message)
                  },
                }),
          },
          execution.agent,
        )
        if (directory === undefined) {
          if (!warned) {
            warned = true
            options.warn?.('dev-kit: session docs directory is unavailable; DSH_DEV_KIT_DOCS_DIR stays unset')
          }
          return {}
        }
        return { [DOCS_DIR_ENV]: directory }
      },
    })
    return typeof release === 'function' ? { release } : {}
  } catch (error) {
    return { reason: error instanceof Error ? error.message : 'failed' }
  }
}
