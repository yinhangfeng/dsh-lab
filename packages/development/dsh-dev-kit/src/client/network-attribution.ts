import type { Translate } from './locale.ts'
import type { NetworkNodeView, ToolAttribution } from '../network/types.js'

const TOOL_CALL_NODE_KEY_PREFIX = `${'tool-call'.length}:tool-call`

/**
 * Conversation node keys are `${kind.length}:${kind}${id}`; tool-call nodes keep
 * the wire `callId` as the id. Exposed for tests and defensive parsing.
 */
export function callIdFromFlowNodeKey(key: string | null | undefined): string | undefined {
  if (typeof key !== 'string' || !key.startsWith(TOOL_CALL_NODE_KEY_PREFIX)) return undefined
  const callId = key.slice(TOOL_CALL_NODE_KEY_PREFIX.length)
  return callId === '' ? undefined : callId
}

/**
 * Attach the recorded execution node to already-rendered tool rows. Rows are matched
 * by `callId` from the stable chat node key, so history replay and virtualized rows
 * show the same attribution without changing the tool renderer.
 */
export function annotateNetworkCallRows(
  doc: Document,
  calls: readonly ToolAttribution[],
  nodes: readonly NetworkNodeView[],
  t: Translate,
  className: string,
  root: ParentNode = doc,
): void {
  if (calls.length === 0) return
  const callById = new Map(calls.map((call) => [call.callId, call]))
  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  const flowNodes = root.querySelectorAll<HTMLElement>('[data-chat-flow-kind="tool-call"]')
  for (const flowNode of flowNodes) {
    const callId = callIdFromFlowNodeKey(flowNode.getAttribute('data-chat-node-key'))
    if (callId === undefined) continue
    const call = callById.get(callId)
    if (call === undefined) continue
    const target = flowNode.querySelector<HTMLElement>('[data-tool]') ?? flowNode
    let badge = target.querySelector<HTMLElement>(':scope > [data-dev-kit="network-call-node"]')
    const node = nodeById.get(call.nodeId)
    if (node?.local === true) {
      badge?.remove()
      continue
    }
    if (badge === null) {
      badge = doc.createElement('span')
      badge.dataset.devKit = 'network-call-node'
      target.appendChild(badge)
    }
    const name = node?.name ?? call.nodeId
    const executionLabel =
      call.execution === 'proxy'
        ? t('networkCallProxy')
        : call.execution === 'scoped-proxy'
          ? t('networkCallScopedProxy')
          : call.execution === 'gateway'
            ? t('networkCallGateway')
            : undefined
    const scopeDetail = call.execution === 'scoped-proxy' && call.scope !== undefined ? ` · ${call.scope}` : ''
    const text = executionLabel === undefined ? `@${name}` : `@${name} · ${executionLabel}${scopeDetail}`
    if (badge.textContent !== text) badge.textContent = text
    if (badge.className !== className) badge.className = className
    const baseTitle = t('networkCallNodeTitle').replace('{tool}', call.toolName).replace('{node}', name)
    const presetDetail =
      call.execution === 'scoped-proxy' && call.presetStatus !== undefined ? ` · ${call.presetStatus}` : ''
    const gatewayDetail =
      call.execution === 'gateway' && call.gateway !== undefined && call.gatewayAction !== undefined
        ? ` · ${call.gateway}/${call.gatewayAction}`
        : ''
    const title =
      executionLabel === undefined
        ? baseTitle
        : `${baseTitle} · ${executionLabel}${scopeDetail}${presetDetail}${gatewayDetail}`
    if (badge.title !== title) badge.title = title
  }
}
