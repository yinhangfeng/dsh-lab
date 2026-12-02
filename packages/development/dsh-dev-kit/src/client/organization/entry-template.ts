/** Entry template resolved per field: a category value, else its Workspace default. */
export interface EntryTemplate {
  readonly prompt?: string
  readonly agentPreset?: string
}
/**
 * Draft outcomes stay distinct from an unconfirmed category and an abandoned intent.
 * `kept` means the target already had a draft; `category-failed` never authorizes opening
 * an unfiled Session or silently starting another one.
 */
export type EntryPromptOutcome = 'applied' | 'kept' | 'failed'
export type EntryTemplateOutcome =
  | EntryPromptOutcome
  | 'category-failed'
  | 'cancelled'
  | {
      readonly presetFallback: string
      readonly promptOutcome?: EntryPromptOutcome
    }

/** A cleared field removes its key, allowing the next default to apply. */
export function entryFields(prompt: string, agentPreset: string): EntryTemplate {
  return {
    ...(prompt.trim() === '' ? {} : { prompt }),
    ...(agentPreset === '' ? {} : { agentPreset }),
  }
}

/** Do not lose a draft-preserved notification when a preset fallback happened as well. */
export function entryOutcome(
  promptOutcome: EntryPromptOutcome | undefined,
  presetFallback?: string,
): EntryTemplateOutcome | undefined {
  return presetFallback === undefined
    ? promptOutcome
    : { presetFallback, ...(promptOutcome === undefined ? {} : { promptOutcome }) }
}
