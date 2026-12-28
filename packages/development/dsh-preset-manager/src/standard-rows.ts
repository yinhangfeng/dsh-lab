import type { HostGeneration } from './host-generation.js'
import type { JsonObject } from './types.js'
import type { PluginEntry } from './toolsets.js'

/**
 * The plan-mode guidance DSH ships with its standard preset. It is copied verbatim so a repository
 * preset runs the same plan discipline instead of a locally invented one.
 */
export const PLAN_MODE_SECTION = String.raw`You are in plan mode. Stay in plan mode until the user approves your plan through exit_plan_mode or switches the session mode. Imperative language to implement changes means plan the implementation, not execute it. A user's conversational agreement — including an answer confirming something you asked — approves nothing and does not end plan mode; fold the confirmed decision into the plan and submit it through exit_plan_mode.

Explore first. Use non-mutating reads, searches, static analysis, and checks to ground the plan in the actual repository. Do not edit or write files, change configuration, run formatters or code generation that rewrites tracked files, commit, or otherwise carry out the plan. Prefer existing functions and patterns over new machinery.

The tool catalog stays the same across modes for request-cache stability. These plan-mode rules override any later tool description or guidance that suggests using mutation tools; those tools remain listed to keep the tool catalog unchanged. Do not use todo_write to track this planning phase: it tracks implementation after an approved plan, while the plan itself belongs in exit_plan_mode.

Resolve discoverable facts by inspection. Use ask_user_question only for user-owned choices or material ambiguity that inspection cannot answer. Do not ask the user where code lives or how current behavior works when you can find out.

Make the plan decision-complete: state the goal and success criteria; group implementation changes by subsystem; identify public API, schema, and data-flow changes; cover edge cases, failure modes, tests, acceptance criteria, and explicit assumptions. Keep it concise enough to review but detailed enough that another engineer can implement it without making design decisions.

When ready, call exit_plan_mode with the complete plan markdown, starting with a # title. Make exit_plan_mode the only and final tool call in that assistant response: it presents the plan for approval, and implementation begins only in a later step after approval. Do not paste the final plan as a plain reply or ask "should I proceed?" through prose or ask_user_question. If review rejects it, incorporate the feedback and present again. If the review channel is unavailable or aborted, stay in plan mode and ask the user to switch modes manually; do not proceed with implementation.`

/** Tool rows every preset inherits from the DSH standard preset, in that preset's order. */
export const STANDARD_ROWS: readonly PluginEntry[] = [
  { id: 'preset-agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
  { id: 'preset-time-context', name: '@deepseek-ai/dsh-time-context' },
  { id: 'preset-terminal', name: '@deepseek-ai/dsh-tool-bash' },
  { id: 'preset-filesystem', name: '@deepseek-ai/dsh-tool-fs', config: { applyPatch: false } },
  { id: 'preset-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
  { id: 'preset-jobs', name: '@deepseek-ai/dsh-tool-jobs' },
  { id: 'preset-schedule', name: '@deepseek-ai/dsh-tool-schedule' },
  { id: 'preset-skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
  { id: 'preset-tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
  { id: 'preset-goal-command', name: '@deepseek-ai/dsh-command-goal' },
  { id: 'preset-goal-tool', name: '@deepseek-ai/dsh-tool-goal' },
  {
    id: 'preset-planning',
    name: 'cordis:group',
    group: true,
    isolate: { planMode: true },
    config: [{ id: 'preset-plan-mode', name: '@deepseek-ai/dsh-plan-mode', config: { section: PLAN_MODE_SECTION } }],
  },
  {
    id: 'preset-compaction',
    name: 'cordis:group',
    group: true,
    isolate: { compaction: true, toolResultPruner: true },
    config: [
      { id: 'preset-compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
      { id: 'preset-command-compact', name: '@deepseek-ai/dsh-command-compact' },
      {
        id: 'preset-tool-result-pruner',
        name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
        config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
      },
    ],
  },
  {
    id: 'preset-delegation',
    name: 'cordis:group',
    group: true,
    isolate: { workflowEngine: true },
    config: [
      { id: 'preset-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control', config: { interrupt: false } },
      {
        id: 'preset-subagent',
        name: '@deepseek-ai/dsh-tool-subagent',
        config: { provider: 'spawn', toolName: 'subagent', modelSelection: true, modelDiscovery: true },
      },
      {
        id: 'preset-subagent-fork',
        name: '@deepseek-ai/dsh-tool-subagent',
        config: { provider: 'fork', toolName: 'subagent_fork' },
      },
      { id: 'preset-workflow-ptc', name: '@deepseek-ai/dsh-workflow-ptc', config: { provider: 'spawn' } },
      { id: 'preset-workflow', name: '@deepseek-ai/dsh-tool-workflow' },
    ],
  },
  { id: 'preset-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
  { id: 'preset-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
  { id: 'preset-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: true, searchTimeoutMs: 60000 } },
  { id: 'preset-present', name: '@deepseek-ai/dsh-tool-present' },
  { id: 'preset-office', name: '@deepseek-ai/dsh-tool-document' },
  { id: 'preset-plugin-tools', name: '@deepseek-ai/dsh-plugin-manager/tools' },
  { id: 'preset-plugin-market-tools', name: '@deepseek-ai/dsh-plugin-market/tools', disabled: true },
]

/** Windows has no bash tool; the standard preset swaps in PowerShell instead. */
export function platformRows(platform: NodeJS.Platform): readonly PluginEntry[] {
  if (platform !== 'win32') return STANDARD_ROWS
  return STANDARD_ROWS.map((row) =>
    row.id === 'preset-terminal' && !('group' in row) ? { ...row, name: '@deepseek-ai/dsh-tool-pwsh' } : row,
  )
}

/**
 * The rows DSH 0.4's standard preset adds, drops and keeps, as one list.
 *
 * 0.4 retired the workflow engine (`dsh-workflow-ptc` and `dsh-tool-workflow` stopped publishing
 * after `0.3.0-rc.5`) and added `dsh-progress-updates` ahead of the instruction rows. The
 * `delegation` group stays as its shell: once the workflow children are gone it isolates a
 * service nothing provides, while the subagent rows it holds keep their exact 0.3 configuration.
 * Upstream mounts those three rows at the top level instead; the tool surface is identical, and
 * only component rows are schema-validated, so keeping the group keeps the compiled shape stable.
 */
export const STANDARD_ROWS_0_4: readonly PluginEntry[] = [
  { id: 'preset-progress-updates', name: '@deepseek-ai/dsh-progress-updates' },
  ...STANDARD_ROWS.map((row) =>
    row.id === 'preset-delegation' && 'group' in row
      ? {
          ...row,
          config: row.config.filter((child) => child.id !== 'preset-workflow-ptc' && child.id !== 'preset-workflow'),
        }
      : row,
  ),
]

/** Rows that belong to a Host preset without being user-selectable components. */
export const FIXED_ROW_PACKAGES: Readonly<Record<string, readonly string[]>> = {
  'preset-progress-updates': ['@deepseek-ai/dsh-progress-updates'],
}

/** The standard rows for one Host generation. */
export function standardRows(generation: HostGeneration): readonly PluginEntry[] {
  return generation === '0.4' ? STANDARD_ROWS_0_4 : STANDARD_ROWS
}

export type { JsonObject }
