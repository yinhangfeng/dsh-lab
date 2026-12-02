/**
 * The write-side half of the docs convention: the environment variable naming
 * the Session whose `docs/` directory an Agent writes.
 *
 * The Host resolves a conversation's tree root before reading, but an Agent
 * cannot, so the same answer is published as a `DSH_*` fact for its shell tools.
 * A subagent and a sidebar conversation therefore see the conversation's root
 * id rather than their own, which is what keeps one directory per conversation.
 */
import { rootOfAgent, type AgentLike, type SubagentTreesLike } from './root.js'

/** Variable the convention points at; namespaced so no other contributor owns it. */
export const DOCS_SESSION_ENV = 'DSH_DEV_KIT_DOCS_SESSION'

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

/**
 * Publish the root Session id to the model's shell tools.
 * @param shellEnv - the shell environment registry, when the Host provides one.
 * @param subagents - reads the subagent tree service at execution time, so a
 *   service that arrives after this registration is still used.
 * @param enabled - configuration switch; when false nothing is registered.
 * @returns the disposer, or a reason when the variable could not be published.
 */
export function registerDocsSessionEnv(
  shellEnv: ShellEnvLike | undefined,
  subagents: () => SubagentTreesLike | undefined,
  enabled: boolean,
): DocsSessionEnv {
  if (!enabled) return { reason: 'disabled' }
  if (!shellEnv || typeof shellEnv.register !== 'function') return { reason: 'unavailable' }
  try {
    const release = shellEnv.register({
      name: CONTRIBUTOR,
      variables: {
        [DOCS_SESSION_ENV]: {
          description: 'Session whose .dsh/<id>/docs/ directory this conversation writes',
        },
      },
      resolve: (execution) => {
        // A shell call outside any Agent has no conversation to name.
        if (execution.agent === undefined) return {}
        return { [DOCS_SESSION_ENV]: rootOfAgent(subagents(), execution.agent) }
      },
    })
    return typeof release === 'function' ? { release } : {}
  } catch (error) {
    return { reason: error instanceof Error ? error.message : 'failed' }
  }
}
