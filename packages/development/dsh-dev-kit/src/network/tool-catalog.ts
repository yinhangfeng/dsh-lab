import {
  NETWORK_SCHEMA_VERSION,
  NODE_TOOL_AVAILABILITIES,
  NODE_TOOL_EXECUTIONS,
  type NodeCatalogSummary,
  type NodeToolAvailability,
  type NodeToolBrief,
  type NodeToolCatalog,
  type NodeToolDescriptor,
  type NodeToolExecution,
  type NodeToolSource,
  type NodeToolSummary,
} from './types.js'

/** Dev Kit's own control tools never appear in the remote tool catalog. */
export const NETWORK_CONTROL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'switch_machine',
  'fork_session',
  'dev_kit_network_state',
  'dev_kit_node_tools',
  'dev_kit_node_call',
])

/** Fixed control-plane tool used to invoke an explicitly remote-callable proxy tool. */
export const NODE_CALL_TOOL_NAME = 'dev_kit_node_call'

const TOOL_SOURCES: readonly NodeToolSource[] = ['host', 'agent', 'preset', 'mcp', 'connector']
const TOOL_APPROVALS = ['none', 'node-local', 'remote-prompt'] as const
export type NodeToolApproval = (typeof TOOL_APPROVALS)[number]

/**
 * Extra fields a dev-kit-owned tool may declare on its DSH ToolDefinition to opt in to
 * remote proxy execution. DSH itself ignores unknown fields; they are read from the
 * registered definition (or its `origin` chain) when the node builds its catalog.
 */
export interface RemoteToolPolicy {
  remoteCallable?: boolean
  approval?: NodeToolApproval
  tags?: string[]
  /** Present only on gateway-family tools (Phase 3); marks them gateway rather than proxy. */
  gateway?: string
  availability?: NodeToolAvailability
  availabilityReason?: string
}

export interface CatalogToolShape extends RemoteToolPolicy {
  name: string
  description?: string
  parameters?: unknown
  host?: string
  origin?: CatalogToolShape
}

/**
 * Explicitly opt a dev-kit-owned tool definition in to remote proxy execution.
 * Defaults to approval: 'none' (the only approval mode eligible for proxy). Tools that
 * need node UI, attachments or local permission prompts must stay host-local.
 */
export function defineRemoteTool<T extends object>(
  definition: T,
  policy: Omit<RemoteToolPolicy, 'remoteCallable' | 'gateway'> = {},
): T & RemoteToolPolicy & { remoteCallable: true } {
  return Object.assign(definition, { approval: 'none', ...policy, remoteCallable: true }) as T &
    RemoteToolPolicy & { remoteCallable: true }
}

function readRemotePolicy(tool: CatalogToolShape): RemoteToolPolicy {
  let current: CatalogToolShape | undefined = tool
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    if (
      current.remoteCallable !== undefined ||
      current.approval !== undefined ||
      current.gateway !== undefined ||
      current.tags !== undefined ||
      current.availability !== undefined
    ) {
      return current
    }
    current = current.origin
  }
  return {}
}

function normalizeTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const tags = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed === '' || trimmed.length > 64) continue
    tags.add(trimmed)
  }
  return tags.size === 0 ? undefined : [...tags].sort()
}

export function validToolScope(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !value.includes('\0')
}

/**
 * Classification order: bound routing wins; gateway family is declared; an explicit
 * remoteCallable opt-in with approval 'none' becomes proxy only in the root/default scope.
 * Everything else (agent/preset context, approvals, local permissions) stays fork-required.
 */
export function buildToolDescriptor(tool: CatalogToolShape, scope: string): NodeToolDescriptor {
  const policy = readRemotePolicy(tool)
  const approval = TOOL_APPROVALS.includes(policy.approval as NodeToolApproval) ? policy.approval : undefined
  const availability = NODE_TOOL_AVAILABILITIES.includes(policy.availability as NodeToolAvailability)
    ? (policy.availability as NodeToolAvailability)
    : 'ready'
  const tags = normalizeTags(policy.tags)
  const gateway = typeof policy.gateway === 'string' && policy.gateway.trim() !== ''
  let execution: NodeToolExecution
  let remoteCallable = false
  if (tool.host === 'bound') {
    execution = 'bound'
  } else if (gateway) {
    execution = 'gateway'
  } else if (policy.remoteCallable === true && approval === 'none' && scope === 'default') {
    execution = 'proxy'
    remoteCallable = true
  } else {
    execution = 'fork-required'
  }
  return {
    name: tool.name,
    description: typeof tool.description === 'string' ? tool.description : '',
    parameters: tool.parameters ?? { type: 'object' },
    source: 'host',
    scope,
    execution,
    remoteCallable,
    availability,
    ...(typeof policy.availabilityReason === 'string' && policy.availabilityReason !== ''
      ? { availabilityReason: policy.availabilityReason }
      : {}),
    ...(tags === undefined ? {} : { tags }),
    ...(approval === undefined ? {} : { approval }),
  }
}

export function summarizeToolCatalog(entries: readonly NodeToolDescriptor[]): NodeToolSummary {
  const byExecution = Object.fromEntries(NODE_TOOL_EXECUTIONS.map((key) => [key, 0])) as Record<
    NodeToolExecution,
    number
  >
  const byAvailability = Object.fromEntries(NODE_TOOL_AVAILABILITIES.map((key) => [key, 0])) as Record<
    NodeToolAvailability,
    number
  >
  const tags = new Set<string>()
  for (const entry of entries) {
    byExecution[entry.execution] += 1
    byAvailability[entry.availability] += 1
    for (const tag of entry.tags ?? []) tags.add(tag)
  }
  return { total: entries.length, byExecution, byAvailability, tags: [...tags].sort() }
}

/** Deterministic JSON input for the catalog version digest (computed by the Host with SHA-256). */
export function catalogDigestInput(entries: readonly NodeToolDescriptor[]): string {
  return JSON.stringify(
    [...entries]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((entry) => ({
        name: entry.name,
        description: entry.description,
        parameters: entry.parameters ?? null,
        source: entry.source,
        scope: entry.scope,
        execution: entry.execution,
        remoteCallable: entry.remoteCallable,
        availability: entry.availability,
        availabilityReason: entry.availabilityReason ?? null,
        tags: entry.tags ?? [],
        approval: entry.approval ?? null,
      })),
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

export interface ToolCatalogFilter {
  query?: string
  execution?: NodeToolExecution
  availability?: NodeToolAvailability
}

const TOOL_BRIEF_LIMIT = 50

export function briefToolCatalog(catalog: NodeToolCatalog, filter: ToolCatalogFilter = {}): NodeToolBrief {
  const query = filter.query?.trim().toLowerCase()
  const matched = catalog.entries.filter((entry) => {
    if (filter.execution !== undefined && entry.execution !== filter.execution) return false
    if (filter.availability !== undefined && entry.availability !== filter.availability) return false
    if (query !== undefined && query !== '') {
      if (!entry.name.toLowerCase().includes(query) && !entry.description.toLowerCase().includes(query)) return false
    }
    return true
  })
  const entries = matched.slice(0, TOOL_BRIEF_LIMIT)
  const forkRequired = entries.filter((entry) => entry.execution === 'fork-required')
  const proxyReady = entries.filter(
    (entry) => entry.execution === 'proxy' && entry.remoteCallable && entry.availability === 'ready',
  )
  const needsAuth = entries.filter(
    (entry) => entry.availability === 'needs-auth' || entry.availability === 'needs-permission',
  )
  const hints: string[] = []
  if (proxyReady.length > 0) {
    hints.push(
      `${proxyReady.length} proxy tool(s) are remotely callable through ${NODE_CALL_TOOL_NAME} (toolName + arguments).`,
    )
  }
  if (forkRequired.length > 0) {
    hints.push(
      'fork-required tools depend on the node Agent context or local permissions; use fork_session to use them on that node.',
    )
  }
  if (needsAuth.length > 0) {
    hints.push(
      'needs-auth/needs-permission tools must be authorized on the node itself; this Host never prompts remotely.',
    )
  }
  if (matched.length > entries.length) {
    hints.push(`Showing ${entries.length} of ${matched.length} matched tools; narrow the query or execution filter.`)
  }
  return {
    nodeId: catalog.nodeId,
    scope: catalog.scope,
    catalogVersion: catalog.catalogVersion,
    catalogTotal: catalog.entries.length,
    summary: summarizeToolCatalog(entries),
    tools: entries.map((entry) => ({
      name: entry.name,
      description: entry.description,
      execution: entry.execution,
      availability: entry.availability,
      remoteCallable: entry.remoteCallable,
    })),
    ...(hints.length === 0 ? {} : { hint: hints.join(' ') }),
  }
}

export interface CapabilityContextInput {
  nodeId: string
  nodeName: string
  transport: string | null
  workspaceLinked: boolean
  catalog?: NodeToolCatalog
  catalogStatus: 'ready' | 'loading' | 'stale'
}

const CONTEXT_NAME_LIMIT = 40

function contextNames(entries: readonly NodeToolDescriptor[]): string {
  const names = entries.map((entry) => entry.name)
  if (names.length <= CONTEXT_NAME_LIMIT) return names.join(', ')
  return `${names.slice(0, CONTEXT_NAME_LIMIT).join(', ')}, +${names.length - CONTEXT_NAME_LIMIT} more`
}

/** Compact per-session capability block. Pure function; caller decides when a remote Session needs it. */
export function renderNodeCapabilityContext(input: CapabilityContextInput): string {
  const lines = [
    'Node capability context (session-scoped)',
    `- activeNode: ${input.nodeName} (${input.nodeId})`,
    `- transport: ${input.transport ?? 'unknown'}; compatible: yes; workspaceLinked: ${input.workspaceLinked ? 'yes' : 'no'}`,
  ]
  const catalog = input.catalog
  if (catalog === undefined) {
    lines.push(
      `- catalog: ${input.catalogStatus} (call dev_kit_node_tools to refresh before assuming a tool is missing)`,
    )
    lines.push(
      '- hint: load the active node catalog with dev_kit_node_tools; fork-required tools require fork_session.',
    )
    return lines.join('\n')
  }
  const summary = catalog.summary
  lines.push(
    `- catalogVersion: ${catalog.catalogVersion}; scope: ${catalog.scope}; catalog: ${input.catalogStatus}`,
    `- tools: ${summary.total} (ready ${summary.byAvailability.ready}, needs-auth ${summary.byAvailability['needs-auth']}, needs-permission ${summary.byAvailability['needs-permission']}, unavailable ${summary.byAvailability.unavailable}; proxy ${summary.byExecution.proxy}, fork-required ${summary.byExecution['fork-required']})`,
  )
  const by = (predicate: (entry: NodeToolDescriptor) => boolean): string =>
    contextNames(catalog.entries.filter(predicate))
  const callable = by(
    (entry) =>
      (entry.execution === 'bound' || (entry.execution === 'proxy' && entry.remoteCallable)) &&
      entry.availability === 'ready',
  )
  if (callable !== '') lines.push(`- callableNow: ${callable}`)
  const needsAuth = by((entry) => entry.availability === 'needs-auth')
  if (needsAuth !== '') lines.push(`- needsAuth: ${needsAuth}`)
  const needsPermission = by((entry) => entry.availability === 'needs-permission')
  if (needsPermission !== '') lines.push(`- needsPermission: ${needsPermission}`)
  const forkRequired = by((entry) => entry.execution === 'fork-required')
  if (forkRequired !== '') lines.push(`- forkRequired: ${forkRequired}`)
  lines.push(
    `- hint: use dev_kit_node_tools for details; proxy tools require ${NODE_CALL_TOOL_NAME}; fork-required tools require fork_session to the target node.`,
  )
  return lines.join('\n')
}

export function parseNodeCatalogSummary(value: unknown): NodeCatalogSummary | undefined {
  if (!isRecord(value)) return undefined
  if (
    typeof value.version !== 'string' ||
    value.version.length === 0 ||
    value.version.length > 128 ||
    !validToolScope(value.scope) ||
    !isNonNegativeInteger(value.toolCount) ||
    !isStringArray(value.tags) ||
    typeof value.updatedAt !== 'number' ||
    !Number.isFinite(value.updatedAt)
  )
    return undefined
  return {
    version: value.version,
    scope: value.scope,
    toolCount: value.toolCount,
    tags: [...value.tags],
    updatedAt: value.updatedAt,
  }
}

function parseDescriptor(value: unknown, expectedScope: string): NodeToolDescriptor | undefined {
  if (!isRecord(value)) return undefined
  if (
    typeof value.name !== 'string' ||
    value.name.length === 0 ||
    value.name.length > 256 ||
    typeof value.description !== 'string' ||
    !isRecord(value.parameters) ||
    !TOOL_SOURCES.includes(value.source as NodeToolSource) ||
    !validToolScope(value.scope) ||
    value.scope !== expectedScope ||
    !NODE_TOOL_EXECUTIONS.includes(value.execution as NodeToolExecution) ||
    typeof value.remoteCallable !== 'boolean' ||
    !NODE_TOOL_AVAILABILITIES.includes(value.availability as NodeToolAvailability) ||
    (value.availabilityReason !== undefined && typeof value.availabilityReason !== 'string') ||
    (value.tags !== undefined && !isStringArray(value.tags)) ||
    (value.approval !== undefined && !TOOL_APPROVALS.includes(value.approval as (typeof TOOL_APPROVALS)[number]))
  )
    return undefined
  return {
    name: value.name,
    description: value.description,
    parameters: value.parameters,
    source: value.source as NodeToolSource,
    scope: value.scope,
    execution: value.execution as NodeToolExecution,
    remoteCallable: value.remoteCallable,
    availability: value.availability as NodeToolAvailability,
    ...(value.availabilityReason === undefined ? {} : { availabilityReason: value.availabilityReason }),
    ...(value.tags === undefined ? {} : { tags: [...value.tags] }),
    ...(value.approval === undefined
      ? {}
      : { approval: value.approval as NonNullable<NodeToolDescriptor['approval']> }),
  }
}

export function parseNodeToolCatalog(
  value: unknown,
  expectedNodeId?: string,
  expectedSchema: number = NETWORK_SCHEMA_VERSION,
): NodeToolCatalog | undefined {
  if (!isRecord(value)) return undefined
  if (
    value.schemaVersion !== expectedSchema ||
    typeof value.nodeId !== 'string' ||
    value.nodeId.length === 0 ||
    (expectedNodeId !== undefined && value.nodeId !== expectedNodeId) ||
    !validToolScope(value.scope) ||
    typeof value.catalogVersion !== 'string' ||
    value.catalogVersion.length === 0 ||
    value.catalogVersion.length > 128 ||
    typeof value.generatedAt !== 'number' ||
    !Number.isFinite(value.generatedAt) ||
    !Array.isArray(value.entries) ||
    !isRecord(value.summary)
  )
    return undefined
  const entries: NodeToolDescriptor[] = []
  for (const item of value.entries) {
    const entry = parseDescriptor(item, value.scope)
    if (entry === undefined) return undefined
    entries.push(entry)
  }
  const summary = value.summary
  const byExecution = summary.byExecution
  const byAvailability = summary.byAvailability
  if (
    !isNonNegativeInteger(summary.total) ||
    summary.total !== entries.length ||
    !isRecord(byExecution) ||
    !isRecord(byAvailability) ||
    !isStringArray(summary.tags) ||
    NODE_TOOL_EXECUTIONS.some((key) => !isNonNegativeInteger(byExecution[key])) ||
    NODE_TOOL_AVAILABILITIES.some((key) => !isNonNegativeInteger(byAvailability[key]))
  )
    return undefined
  return {
    schemaVersion: value.schemaVersion as typeof NETWORK_SCHEMA_VERSION,
    nodeId: value.nodeId,
    scope: value.scope,
    catalogVersion: value.catalogVersion,
    generatedAt: value.generatedAt,
    entries,
    summary: {
      total: summary.total,
      byExecution: Object.fromEntries(NODE_TOOL_EXECUTIONS.map((key) => [key, byExecution[key] as number])) as Record<
        NodeToolExecution,
        number
      >,
      byAvailability: Object.fromEntries(
        NODE_TOOL_AVAILABILITIES.map((key) => [key, byAvailability[key] as number]),
      ) as Record<NodeToolAvailability, number>,
      tags: [...summary.tags],
    },
  }
}
