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
  type NetworkPresetMatchView,
} from './types.js'
import { validGatewayActionName, validGatewayName } from './gateway-policy.js'
import { isJsonValue, jsonByteLength } from './proxy-policy.js'
import { sanitizeDisplayText, validDisplayName } from './display-text.js'

/** Dev Kit's own control tools never appear in the remote tool catalog. */
export const NETWORK_CONTROL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'switch_machine',
  'fork_session',
  'dev_kit_network_state',
  'dev_kit_node_tools',
  'dev_kit_node_call',
  'dev_kit_node_gateway',
])

/** Fixed control-plane tool used to invoke an explicitly remote-callable proxy tool. */
export const NODE_CALL_TOOL_NAME = 'dev_kit_node_call'

/** Fixed control-plane tool used to dispatch one action in a node gateway family. */
export const NODE_GATEWAY_TOOL_NAME = 'dev_kit_node_gateway'

/** Hard budgets applied to catalogs received from or published by a node. */
export const TOOL_CATALOG_MAX_ENTRIES = 500
export const TOOL_CATALOG_MAX_BYTES = 4 * 1024 * 1024
export const TOOL_NAME_MAX = 256
export const TOOL_DESCRIPTION_MAX = 2048
export const TOOL_BRIEF_DESCRIPTION_MAX = 200
export const TOOL_AVAILABILITY_REASON_MAX = 500
export const TOOL_TAGS_MAX = 32
export const TOOL_TAG_MAX_LENGTH = 64
export const TOOL_SUMMARY_TAGS_MAX = 256
export const TOOL_PARAMETERS_MAX_BYTES = 64 * 1024

/** Dev Kit owns the reserved `dev_kit_` namespace; these tools never enter a remote catalog. */
export function isDevKitReservedToolName(name: string): boolean {
  return NETWORK_CONTROL_TOOL_NAMES.has(name) || name.startsWith('dev_kit_')
}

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
  /** Gateway family id; marks the tool as a gateway action instead of a proxy/bound tool. */
  gateway?: string
  /** Stable action id within the gateway family; omitted legacy declarations display the tool name. */
  gatewayAction?: string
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
  policy: Omit<RemoteToolPolicy, 'remoteCallable' | 'gateway' | 'gatewayAction' | 'approval'> = {},
): T & RemoteToolPolicy & { remoteCallable: true; approval: 'none' } {
  return Object.assign(definition, { ...policy, approval: 'none', remoteCallable: true }) as T &
    RemoteToolPolicy & { remoteCallable: true; approval: 'none' }
}

export type GatewayToolPolicy = Omit<RemoteToolPolicy, 'remoteCallable' | 'gateway' | 'gatewayAction' | 'approval'> & {
  /** Stable gateway family id (lowercase identifier). */
  gateway: string
  /** Action id within the family; defaults to the tool definition's own `name`. */
  action?: string
}

/**
 * Explicitly opt a dev-kit-owned tool definition in to a node gateway family. Each
 * family member is one action; `dev_kit_node_gateway` dispatches `{ gateway, action }`
 * to the matching tool through the node's public tools pipeline. Gateway tools never
 * request remote approval UI; node-local permission checks stay inside the tool.
 */
export function defineGatewayTool<T extends object>(
  definition: T,
  policy: GatewayToolPolicy,
): T & RemoteToolPolicy & { gateway: string; gatewayAction: string; remoteCallable: true; approval: 'none' } {
  const action = policy.action ?? (definition as { name?: unknown }).name
  if (!validGatewayName(policy.gateway)) {
    throw new Error('gateway family must be a lowercase identifier (1-64 chars)')
  }
  if (!validGatewayActionName(action)) {
    throw new Error('gateway action must be a lowercase identifier (1-64 chars)')
  }
  const { action: _action, ...rest } = policy
  return Object.assign(definition, {
    ...rest,
    gateway: policy.gateway,
    gatewayAction: action,
    approval: 'none' as const,
    remoteCallable: true as const,
  }) as T &
    RemoteToolPolicy & {
      gateway: string
      gatewayAction: string
      remoteCallable: true
      approval: 'none'
    }
}

function readRemotePolicy(tool: CatalogToolShape): RemoteToolPolicy {
  // Merge the origin chain field by field so a wrapper can add tags/availability without
  // dropping the opt-in declared on its origin, and a nearer declaration still wins.
  let current: CatalogToolShape | undefined = tool
  const merged: RemoteToolPolicy = {}
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    if (merged.remoteCallable === undefined && current.remoteCallable !== undefined) {
      merged.remoteCallable = current.remoteCallable
    }
    if (merged.approval === undefined && current.approval !== undefined) merged.approval = current.approval
    if (merged.gateway === undefined && current.gateway !== undefined) merged.gateway = current.gateway
    if (merged.gatewayAction === undefined && current.gatewayAction !== undefined) {
      merged.gatewayAction = current.gatewayAction
    }
    if (merged.tags === undefined && current.tags !== undefined) merged.tags = current.tags
    if (merged.availability === undefined && current.availability !== undefined) {
      merged.availability = current.availability
    }
    if (merged.availabilityReason === undefined && current.availabilityReason !== undefined) {
      merged.availabilityReason = current.availabilityReason
    }
    current = current.origin
  }
  return merged
}

function validCatalogTag(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= TOOL_TAG_MAX_LENGTH &&
    value.trim() === value &&
    validDisplayName(value)
  )
}

function validTagList(value: unknown, maxItems: number): value is string[] {
  return Array.isArray(value) && value.length <= maxItems && value.every(validCatalogTag)
}

function normalizeTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const tags = new Set<string>()
  for (const item of value) {
    if (tags.size >= TOOL_TAGS_MAX) break
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed === '' || trimmed.length > TOOL_TAG_MAX_LENGTH || !validDisplayName(trimmed)) continue
    tags.add(trimmed)
  }
  return tags.size === 0 ? undefined : [...tags].sort()
}

function boundedParameters(value: unknown): unknown {
  if (!isJsonValue(value)) return { type: 'object' }
  const size = jsonByteLength(value)
  return size === undefined || size > TOOL_PARAMETERS_MAX_BYTES ? { type: 'object' } : value
}

export function validToolScope(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !value.includes('\0')
}

/**
 * Classification order: bound routing wins; a declared gateway family becomes gateway;
 * an explicit remoteCallable opt-in with approval 'none' becomes proxy only in the
 * root/default scope. Gateway remote dispatch also requires the same opt-in and a valid
 * action id in the default scope. Everything else stays fork-required.
 */
export interface ToolDescriptorOptions {
  /** Tool names visible in the root/default scope; used to distinguish root tools inherited into a preset scope. */
  rootToolNames?: ReadonlySet<string>
}

export function buildToolDescriptor(
  tool: CatalogToolShape,
  scope: string,
  options: ToolDescriptorOptions = {},
): NodeToolDescriptor {
  const policy = readRemotePolicy(tool)
  const approval = TOOL_APPROVALS.includes(policy.approval as NodeToolApproval) ? policy.approval : undefined
  const availability = NODE_TOOL_AVAILABILITIES.includes(policy.availability as NodeToolAvailability)
    ? (policy.availability as NodeToolAvailability)
    : 'ready'
  const tags = normalizeTags(policy.tags)
  const gateway = validGatewayName(policy.gateway) ? policy.gateway : undefined
  const gatewayAction = validGatewayActionName(policy.gatewayAction) ? policy.gatewayAction : undefined
  let execution: NodeToolExecution
  let remoteCallable = false
  if (tool.host === 'bound') {
    execution = 'bound'
  } else if (gateway !== undefined) {
    execution = 'gateway'
    remoteCallable =
      scope === 'default' && gatewayAction !== undefined && policy.remoteCallable === true && approval === 'none'
  } else if (scope === 'default' || options.rootToolNames?.has(tool.name) === true) {
    if (policy.remoteCallable === true && approval === 'none') {
      execution = 'proxy'
      remoteCallable = true
    } else {
      execution = 'fork-required'
    }
  } else if (policy.remoteCallable === false || (approval !== undefined && approval !== 'none')) {
    // Native preset-scoped tools carry no DevKit policy and stay eligible; an explicit opt-out
    // or a non-'none' approval policy (not bridged for scoped calls yet) stays host-local.
    execution = 'fork-required'
  } else {
    // Preset/agent-scoped tools materialize inside an Agent bound to the matched preset, so they
    // are callable through the generic scoped proxy path when availability allows.
    execution = 'scoped-proxy'
    remoteCallable = availability === 'ready'
  }
  const description = typeof tool.description === 'string' ? tool.description.slice(0, TOOL_DESCRIPTION_MAX) : ''
  return {
    name: tool.name,
    description,
    parameters: boundedParameters(tool.parameters ?? { type: 'object' }),
    source: 'host',
    scope,
    execution,
    remoteCallable,
    availability,
    ...(typeof policy.availabilityReason === 'string' && policy.availabilityReason !== ''
      ? { availabilityReason: policy.availabilityReason.slice(0, TOOL_AVAILABILITY_REASON_MAX) }
      : {}),
    ...(tags === undefined ? {} : { tags }),
    ...(approval === undefined ? {} : { approval }),
    ...(execution === 'gateway' && gateway !== undefined ? { gateway } : {}),
    ...(execution === 'gateway' && gatewayAction !== undefined ? { gatewayAction } : {}),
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
        gateway: entry.gateway ?? null,
        gatewayAction: entry.gatewayAction ?? null,
      })),
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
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
      const haystack = [entry.name, entry.description, entry.gateway ?? '', entry.gatewayAction ?? '']
      if (!haystack.some((part) => part.toLowerCase().includes(query))) return false
    }
    return true
  })
  const entries = matched.slice(0, TOOL_BRIEF_LIMIT)
  const forkRequired = entries.filter((entry) => entry.execution === 'fork-required')
  const proxyReady = entries.filter(
    (entry) => entry.execution === 'proxy' && entry.remoteCallable && entry.availability === 'ready',
  )
  const scopedReady = entries.filter(
    (entry) => entry.execution === 'scoped-proxy' && entry.remoteCallable && entry.availability === 'ready',
  )
  const gatewayReady = entries.filter(
    (entry) => entry.execution === 'gateway' && entry.remoteCallable && entry.availability === 'ready',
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
  if (scopedReady.length > 0) {
    hints.push(
      `${scopedReady.length} preset-scoped tool(s) are remotely callable through ${NODE_CALL_TOOL_NAME} using the matched Session preset.`,
    )
  }
  if (gatewayReady.length > 0) {
    hints.push(
      `${gatewayReady.length} gateway action(s) are remotely callable through ${NODE_GATEWAY_TOOL_NAME} (gateway + action + arguments).`,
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
    summary: summarizeToolCatalog(matched),
    tools: entries.map((entry) => ({
      name: sanitizeDisplayText(entry.name, TOOL_NAME_MAX, 'tool'),
      description: sanitizeDisplayText(entry.description, TOOL_BRIEF_DESCRIPTION_MAX),
      execution: entry.execution,
      availability: entry.availability,
      remoteCallable: entry.remoteCallable,
      ...(entry.gateway === undefined ? {} : { gateway: entry.gateway }),
      ...(entry.gatewayAction === undefined ? {} : { gatewayAction: entry.gatewayAction }),
    })),
    ...(hints.length === 0 ? {} : { hint: hints.join(' ') }),
  }
}

export interface CapabilityContextInput {
  nodeId: string
  nodeName: string
  transport: string | null
  workspaceLinked: boolean
  compatible?: boolean
  status?: string
  catalog?: NodeToolCatalog
  catalogStatus: 'ready' | 'loading' | 'stale'
  presetMatch?: NetworkPresetMatchView
}

const CONTEXT_NAME_LIMIT = 40

function contextNames(
  entries: readonly NodeToolDescriptor[],
  format: (entry: NodeToolDescriptor) => string = (entry) => entry.name,
): string {
  const names = entries.map((entry) => sanitizeDisplayText(format(entry), 160, 'tool')).filter((name) => name !== '')
  if (names.length <= CONTEXT_NAME_LIMIT) return names.join(', ')
  return `${names.slice(0, CONTEXT_NAME_LIMIT).join(', ')}, +${names.length - CONTEXT_NAME_LIMIT} more`
}

/** Compact per-session capability block. Pure function; caller decides when a remote Session needs it. */
export function renderNodeCapabilityContext(input: CapabilityContextInput): string {
  const nodeName = sanitizeDisplayText(input.nodeName, 128, 'node')
  const nodeId = sanitizeDisplayText(input.nodeId, 128)
  const transport = sanitizeDisplayText(input.transport ?? 'unknown', 32, 'unknown')
  const compatible = input.compatible === false ? 'no' : 'yes'
  const status = input.status === undefined ? '' : `; status: ${sanitizeDisplayText(input.status, 32, 'unknown')}`
  const lines = [
    'Node capability context (session-scoped)',
    `- activeNode: ${nodeName} (${nodeId})`,
    `- transport: ${transport}; compatible: ${compatible}; workspaceLinked: ${input.workspaceLinked ? 'yes' : 'no'}${status}`,
  ]
  if (input.presetMatch !== undefined) {
    const match = input.presetMatch
    const presetId = match.localPresetId === null ? 'none' : sanitizeDisplayText(match.localPresetId, 128, 'preset')
    lines.push(
      match.status === 'drifted'
        ? `- preset: ${presetId} (drifted: definition differs from the target node; calls remain allowed)`
        : `- preset: ${presetId} (${match.status})`,
    )
  }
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
    `- catalogVersion: ${sanitizeDisplayText(catalog.catalogVersion, 128)}; scope: ${sanitizeDisplayText(catalog.scope, 128)}; catalog: ${input.catalogStatus}`,
    `- tools: ${summary.total} (ready ${summary.byAvailability.ready}, needs-auth ${summary.byAvailability['needs-auth']}, needs-permission ${summary.byAvailability['needs-permission']}, unavailable ${summary.byAvailability.unavailable}; proxy ${summary.byExecution.proxy}, scoped-proxy ${summary.byExecution['scoped-proxy']}, gateway ${summary.byExecution.gateway}, fork-required ${summary.byExecution['fork-required']})`,
  )
  const by = (predicate: (entry: NodeToolDescriptor) => boolean): string =>
    contextNames(catalog.entries.filter(predicate))
  const callable = contextNames(
    catalog.entries.filter(
      (entry) =>
        (entry.execution === 'proxy' || entry.execution === 'scoped-proxy' || entry.execution === 'gateway') &&
        entry.remoteCallable &&
        entry.availability === 'ready',
    ),
    (entry) =>
      entry.execution === 'gateway' && entry.gateway !== undefined
        ? `gateway:${entry.gateway}/${entry.gatewayAction ?? entry.name}`
        : entry.name,
  )
  if (callable !== '') lines.push(`- callableNow: ${callable}`)
  const needsAuth = by((entry) => entry.availability === 'needs-auth')
  if (needsAuth !== '') lines.push(`- needsAuth: ${needsAuth}`)
  const needsPermission = by((entry) => entry.availability === 'needs-permission')
  if (needsPermission !== '') lines.push(`- needsPermission: ${needsPermission}`)
  const forkRequired = by((entry) => entry.execution === 'fork-required')
  if (forkRequired !== '') lines.push(`- forkRequired: ${forkRequired}`)
  lines.push(
    `- hint: use dev_kit_node_tools for details; proxy and scoped-proxy tools require ${NODE_CALL_TOOL_NAME}; gateway actions require ${NODE_GATEWAY_TOOL_NAME}; fork-required tools depend on node-local context/permissions.`,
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
    !validTagList(value.tags, TOOL_SUMMARY_TAGS_MAX) ||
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
    !validDisplayName(value.name) ||
    value.name.length > TOOL_NAME_MAX ||
    typeof value.description !== 'string' ||
    value.description.length > TOOL_DESCRIPTION_MAX ||
    !isRecord(value.parameters) ||
    !isJsonValue(value.parameters) ||
    (jsonByteLength(value.parameters) ?? TOOL_PARAMETERS_MAX_BYTES + 1) > TOOL_PARAMETERS_MAX_BYTES ||
    !TOOL_SOURCES.includes(value.source as NodeToolSource) ||
    !validToolScope(value.scope) ||
    value.scope !== expectedScope ||
    !NODE_TOOL_EXECUTIONS.includes(value.execution as NodeToolExecution) ||
    typeof value.remoteCallable !== 'boolean' ||
    !NODE_TOOL_AVAILABILITIES.includes(value.availability as NodeToolAvailability) ||
    (value.availabilityReason !== undefined &&
      (typeof value.availabilityReason !== 'string' ||
        value.availabilityReason.length > TOOL_AVAILABILITY_REASON_MAX)) ||
    (value.tags !== undefined && !validTagList(value.tags, TOOL_TAGS_MAX)) ||
    (value.approval !== undefined && !TOOL_APPROVALS.includes(value.approval as (typeof TOOL_APPROVALS)[number])) ||
    (value.gateway !== undefined && !validGatewayName(value.gateway)) ||
    (value.gatewayAction !== undefined && !validGatewayActionName(value.gatewayAction)) ||
    (value.execution === 'gateway' && !validGatewayName(value.gateway)) ||
    (value.execution !== 'gateway' && (value.gateway !== undefined || value.gatewayAction !== undefined)) ||
    (value.gatewayAction !== undefined && value.gateway === undefined)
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
    ...(value.gateway === undefined ? {} : { gateway: value.gateway }),
    ...(value.gatewayAction === undefined ? {} : { gatewayAction: value.gatewayAction }),
  }
}

export interface NodeToolCatalogUnchanged {
  scope: string
  catalogVersion: string
}

/** Parse the compact `{ unchanged: true }` reply to a conditional `tools.catalog` request. */
export function parseNodeToolCatalogUnchanged(
  value: unknown,
  expectedScope?: string,
): NodeToolCatalogUnchanged | undefined {
  if (!isRecord(value) || value.unchanged !== true) return undefined
  if (
    !validToolScope(value.scope) ||
    (expectedScope !== undefined && value.scope !== expectedScope) ||
    typeof value.catalogVersion !== 'string' ||
    value.catalogVersion.length === 0 ||
    value.catalogVersion.length > 128
  )
    return undefined
  return { scope: value.scope, catalogVersion: value.catalogVersion }
}

export function parseNodeToolCatalog(
  value: unknown,
  expectedNodeId?: string,
  expectedSchema: number = NETWORK_SCHEMA_VERSION,
  expectedScope?: string,
): NodeToolCatalog | undefined {
  if (!isRecord(value)) return undefined
  if (
    value.schemaVersion !== expectedSchema ||
    typeof value.nodeId !== 'string' ||
    value.nodeId.length === 0 ||
    (expectedNodeId !== undefined && value.nodeId !== expectedNodeId) ||
    !validToolScope(value.scope) ||
    (expectedScope !== undefined && value.scope !== expectedScope) ||
    typeof value.catalogVersion !== 'string' ||
    value.catalogVersion.length === 0 ||
    value.catalogVersion.length > 128 ||
    typeof value.generatedAt !== 'number' ||
    !Number.isFinite(value.generatedAt) ||
    !Array.isArray(value.entries) ||
    value.entries.length > TOOL_CATALOG_MAX_ENTRIES ||
    !isRecord(value.summary)
  )
    return undefined
  const totalSize = jsonByteLength(value)
  if (totalSize === undefined || totalSize > TOOL_CATALOG_MAX_BYTES) return undefined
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
    !validTagList(summary.tags, TOOL_SUMMARY_TAGS_MAX) ||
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
