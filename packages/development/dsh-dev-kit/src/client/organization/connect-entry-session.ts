import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'

/** Only explicit Host preset refusals authorize retrying with the Host default. */
function unavailablePreset(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'SessionCreateError') return false
  const code = (error as Error & { readonly rpcError?: { readonly code?: string } }).rpcError?.code
  return code === 'agent-preset/not-found' || code === 'agent-preset/invalid'
}

export async function connectEntrySession(
  workspace: Pick<UiWorkspace, 'connectWorkspace'>,
  workspaceId: Parameters<UiWorkspace['connectWorkspace']>[0],
  agentPreset: string | undefined,
  current: () => boolean,
) {
  try {
    const sessionId = await workspace.connectWorkspace(
      workspaceId,
      agentPreset === undefined ? undefined : { agentPreset },
    )
    return { sessionId }
  } catch (error) {
    if (agentPreset === undefined || !current() || !unavailablePreset(error)) throw error
    // Never rewrite the global default or retry transport/authorization failures. The
    // second request names no preset, so the Host alone resolves its configured default.
    const sessionId = await workspace.connectWorkspace(workspaceId)
    return { sessionId, presetFallback: agentPreset }
  }
}
