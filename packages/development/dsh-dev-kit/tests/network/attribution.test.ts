// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { annotateNetworkCallRows, callIdFromFlowNodeKey } from '../../src/client/network-attribution.js'
import { fallbackText } from '../../src/client/locale.js'
import type { NetworkNodeView, ToolAttribution } from '../../src/network/types.js'

const handshake = {
  protocolVersion: 11,
  pluginVersion: '0.4.4',
  capabilities: [
    'health',
    'directory',
    'rpc.ping',
    'tools.catalog',
    'tools.proxy',
    'tools.gateway',
    'fork.import',
    'exec.stream',
    'gateway.relay',
    'gateway.punch',
    'e2ee.peer',
    'mux.stream',
  ],
  compatible: true,
}
const nodes: NetworkNodeView[] = [
  {
    id: 'workstation',
    name: 'Workstation',
    description: '',
    autoSwitch: true,
    url: null,
    local: true,
    status: 'self',
    transport: 'local',
    workspace: '/work/dsh-lab',
    preset: { status: 'matched', localPresetId: 'standard', remotePresetId: 'standard' },
    ...handshake,
  },
  {
    id: 'mac',
    name: 'MacBook',
    description: '',
    autoSwitch: true,
    url: 'http://192.168.1.3:3080',
    local: false,
    status: 'online',
    transport: 'lan',
    workspace: '/work/mac-dsh-lab',
    preset: { status: 'matched', localPresetId: 'standard', remotePresetId: 'standard' },
    ...handshake,
  },
]

const calls: ToolAttribution[] = [
  { callId: 'call-1', sessionId: 's1', nodeId: 'workstation', toolName: 'bash', cwd: '/work/dsh-lab', at: 1 },
  { callId: 'call-2', sessionId: 's1', nodeId: 'mac', toolName: 'read_file', cwd: '/work/mac-dsh-lab', at: 2 },
  {
    callId: 'call-3',
    sessionId: 's1',
    nodeId: 'mac',
    toolName: 'echo',
    cwd: '/work/mac-dsh-lab',
    at: 3,
    catalogVersion: 'c'.repeat(64),
    execution: 'proxy',
  },
  {
    callId: 'call-4',
    sessionId: 's1',
    nodeId: 'mac',
    toolName: 'desktop_screenshot',
    cwd: '/work/mac-dsh-lab',
    at: 4,
    catalogVersion: 'c'.repeat(64),
    execution: 'gateway',
    gateway: 'desktop',
    gatewayAction: 'screenshot',
  },
  {
    callId: 'call-5',
    sessionId: 's1',
    nodeId: 'mac',
    toolName: 'cua_run_code',
    cwd: '/work/mac-dsh-lab',
    at: 5,
    catalogVersion: 'd'.repeat(64),
    execution: 'scoped-proxy',
    scope: 'standard',
    presetStatus: 'matched',
  },
]

describe('tool-call node attribution badges', () => {
  it('parses call ids from conversation node keys', () => {
    expect(callIdFromFlowNodeKey('9:tool-callcall-1')).toBe('call-1')
    expect(callIdFromFlowNodeKey('5:othercall-1')).toBeUndefined()
    expect(callIdFromFlowNodeKey('9:tool-call')).toBeUndefined()
    expect(callIdFromFlowNodeKey(null)).toBeUndefined()
  })

  it('only annotates remote tool rows and hides local executions', () => {
    document.body.innerHTML = `
      <div data-chat-flow-kind="tool-call" data-chat-node-key="9:tool-callcall-1">
        <div data-tool="bash"><span data-dev-kit="network-call-node">stale</span></div>
      </div>
      <div data-chat-flow-kind="tool-call" data-chat-node-key="9:tool-callcall-2">
        <div data-tool="read_file"></div>
      </div>
      <div data-chat-flow-kind="tool-call" data-chat-node-key="9:tool-callcall-3">
        <div data-tool="echo"></div>
      </div>
      <div data-chat-flow-kind="tool-call" data-chat-node-key="9:tool-callcall-4">
        <div data-tool="desktop_screenshot"></div>
      </div>
      <div data-chat-flow-kind="tool-call" data-chat-node-key="9:tool-callcall-5">
        <div data-tool="cua_run_code"></div>
      </div>
      <div data-chat-flow-kind="tool-call" data-chat-node-key="9:tool-callmissing">
        <div data-tool="bash"></div>
      </div>
    `
    annotateNetworkCallRows(document, calls, nodes, fallbackText, 'badge')
    const badges = [...document.querySelectorAll<HTMLElement>('[data-dev-kit="network-call-node"]')]
    expect(badges).toHaveLength(4)
    expect(badges[0]!.textContent).toBe('@MacBook')
    expect(badges[0]!.className).toBe('badge')
    expect(badges[0]!.title).toContain('MacBook')
    expect(badges[1]!.textContent).toBe('@MacBook · proxy')
    expect(badges[1]!.title).toContain('proxy')
    expect(badges[2]!.textContent).toBe('@MacBook · gateway')
    expect(badges[2]!.title).toContain('gateway')
    expect(badges[2]!.title).toContain('desktop/screenshot')
    expect(badges[3]!.textContent).toBe('@MacBook · scoped proxy · standard')
    expect(badges[3]!.title).toContain('scoped proxy')
    expect(badges[3]!.title).toContain('standard')
    expect(badges[3]!.title).toContain('matched')
    expect(
      document.querySelector('[data-chat-node-key="9:tool-callcall-1"] [data-dev-kit="network-call-node"]'),
    ).toBeNull()
    annotateNetworkCallRows(document, calls, nodes, fallbackText, 'badge')
    expect(document.querySelectorAll('[data-dev-kit="network-call-node"]')).toHaveLength(4)
  })
})
