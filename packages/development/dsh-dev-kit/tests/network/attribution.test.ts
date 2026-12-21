// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { annotateNetworkCallRows, callIdFromFlowNodeKey } from '../../src/client/network-attribution.js'
import { fallbackText } from '../../src/client/locale.js'
import type { NetworkNodeView, ToolAttribution } from '../../src/network/types.js'

const handshake = {
  protocolVersion: 4,
  pluginVersion: '0.4.3',
  capabilities: [
    'health',
    'directory',
    'rpc.ping',
    'tools.catalog',
    'fork.import',
    'exec.upgrade',
    'relay.control',
    'relay.data',
    'relay.forward',
    'relay.forward',
  ],
  compatible: true,
}
const nodes: NetworkNodeView[] = [
  {
    id: 'win11',
    name: 'Win11',
    url: null,
    local: true,
    status: 'self',
    transport: 'local',
    workspace: '/home/yinhf/work/dsh-lab',
    ...handshake,
  },
  {
    id: 'mac',
    name: 'MacBook',
    url: 'http://192.168.1.3:3080',
    local: false,
    status: 'online',
    transport: 'direct',
    workspace: '/Users/yinhf/work/dsh-lab',
    ...handshake,
  },
]

const calls: ToolAttribution[] = [
  { callId: 'call-1', sessionId: 's1', nodeId: 'win11', toolName: 'bash', cwd: '/home/yinhf/work/dsh-lab', at: 1 },
  { callId: 'call-2', sessionId: 's1', nodeId: 'mac', toolName: 'read_file', cwd: '/Users/yinhf/work/dsh-lab', at: 2 },
]

describe('tool-call node attribution badges', () => {
  it('parses call ids from conversation node keys', () => {
    expect(callIdFromFlowNodeKey('9:tool-callcall-1')).toBe('call-1')
    expect(callIdFromFlowNodeKey('5:othercall-1')).toBeUndefined()
    expect(callIdFromFlowNodeKey('9:tool-call')).toBeUndefined()
    expect(callIdFromFlowNodeKey(null)).toBeUndefined()
  })

  it('annotates rendered tool rows by call id and updates them idempotently', () => {
    document.body.innerHTML = `
      <div data-chat-flow-kind="tool-call" data-chat-node-key="9:tool-callcall-1">
        <div data-tool="bash"></div>
      </div>
      <div data-chat-flow-kind="tool-call" data-chat-node-key="9:tool-callcall-2">
        <div data-tool="read_file"></div>
      </div>
      <div data-chat-flow-kind="tool-call" data-chat-node-key="9:tool-callmissing">
        <div data-tool="bash"></div>
      </div>
    `
    annotateNetworkCallRows(document, calls, nodes, fallbackText, 'badge')
    const badges = [...document.querySelectorAll<HTMLElement>('[data-dev-kit="network-call-node"]')]
    expect(badges).toHaveLength(2)
    expect(badges[0]!.textContent).toBe('@Win11')
    expect(badges[0]!.dataset.local).toBe('true')
    expect(badges[0]!.className).toBe('badge')
    expect(badges[1]!.textContent).toBe('@MacBook')
    expect(badges[1]!.dataset.local).toBe('false')
    expect(badges[1]!.title).toContain('MacBook')
    annotateNetworkCallRows(document, calls, nodes, fallbackText, 'badge')
    expect(document.querySelectorAll('[data-dev-kit="network-call-node"]')).toHaveLength(2)
  })
})
