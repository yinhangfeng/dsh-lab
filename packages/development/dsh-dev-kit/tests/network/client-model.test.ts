import { describe, expect, it } from 'vitest'
import {
  canChooseNode,
  canForkNode,
  nodeOptionLabel,
  parseForkResult,
  parseNetworkDiagnostics,
  notesLabel,
  parseNetworkState,
  reasonLabel,
  selectedMenuId,
  selectionPayload,
  selectorLabel,
} from '../../src/client/network-model.js'
import type { NetworkStateResponse } from '../../src/network/types.js'

const view: NetworkStateResponse = {
  schemaVersion: 3,
  enabled: true,
  sessionId: 's1',
  mode: 'fixed',
  activeNode: 'win11',
  localNode: 'win11',
  localCwd: '/home/yinhf/work/dsh-lab',
  localWorkspaceId: 'ws-local',
  sharedId: 'dsh-lab',
  targetCwd: '/home/yinhf/work/dsh-lab',
  workspaceLinked: true,
  nodes: [
    {
      id: 'win11',
      name: 'Win11 WSL',
      url: null,
      local: true,
      status: 'self',
      transport: 'local',
      workspace: '/home/yinhf/work/dsh-lab',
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
    },
    {
      id: 'mac',
      name: 'MacBook',
      url: 'http://192.168.1.3:3080',
      local: false,
      status: 'online',
      transport: 'direct',
      workspace: '/Users/yinhf/work/dsh-lab',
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
    },
  ],
  notes: [],
  calls: [],
  forks: [],
}

describe('network selector model', () => {
  it('parses valid Host state and rejects malformed shapes', () => {
    expect(parseNetworkState(view)).toEqual(view)
    expect(parseNetworkState({ ...view, schemaVersion: 1 })).toBeUndefined()
    expect(parseNetworkState({ ...view, nodes: [{ id: 'x' }] })).toBeUndefined()
    expect(parseNetworkState({ ...view, forks: undefined })).toBeUndefined()
    const { protocolVersion: _protocol, ...legacyNode } = view.nodes[1]!
    expect(parseNetworkState({ ...view, nodes: [legacyNode] })).toBeUndefined()
    expect(parseNetworkState(null)).toBeUndefined()
  })

  it('maps selection ids to Host payloads and back', () => {
    expect(selectedMenuId(view)).toBe('node:win11')
    expect(selectedMenuId({ ...view, mode: 'auto', activeNode: 'mac' })).toBe('auto')
    expect(selectionPayload('auto')).toEqual({ mode: 'auto' })
    expect(selectionPayload('node:mac')).toEqual({ mode: 'fixed', activeNode: 'mac' })
    expect(selectionPayload('node:')).toBeUndefined()
    expect(selectionPayload('other')).toBeUndefined()
  })

  it('enforces optional view and node field types', () => {
    expect(parseNetworkState({ ...view, targetCwd: 42 })).toBeUndefined()
    expect(parseNetworkState({ ...view, workspaceLinked: 'yes' })).toBeUndefined()
    expect(parseNetworkState({ ...view, nodes: [{ ...view.nodes[1]!, workspace: 7 }] })).toBeUndefined()
    expect(parseNetworkState({ ...view, notes: ['node-offline', 'unknown-note', 3] })).toEqual({
      ...view,
      notes: ['node-offline'],
    })
  })

  it('renders the current node, remote target path, status and localized notes', () => {
    expect(selectorLabel(view)).toBe('Fixed · Win11 WSL')
    expect(selectorLabel({ ...view, mode: 'auto', activeNode: 'mac' })).toBe(
      'Auto · MacBook · /home/yinhf/work/dsh-lab',
    )
    expect(selectorLabel({ ...view, mode: 'auto', activeNode: 'mac', workspaceLinked: false, targetCwd: null })).toBe(
      'Auto · MacBook · no workspace match',
    )
    expect(nodeOptionLabel(view.nodes[1]!)).toBe('MacBook · online')
    expect(notesLabel(['node-offline', 'workspace-share-missing'])).toBe(
      'Network notes: selected node is offline, shared workspace missing',
    )
    expect(reasonLabel('workspace-share-missing')).toBe('shared workspace missing')
    expect(reasonLabel('something-new')).toBe('unknown error')
  })

  it('only allows the local node or an online peer', () => {
    expect(canChooseNode(view.nodes[0]!)).toBe(true)
    expect(canChooseNode(view.nodes[1]!)).toBe(true)
    expect(canChooseNode({ ...view.nodes[1]!, status: 'offline' })).toBe(false)
    expect(canChooseNode({ ...view.nodes[1]!, status: 'unconfigured' })).toBe(false)
  })

  it('only offers fork targets on another online node with a matching shared workspace', () => {
    expect(canForkNode(view.nodes[0]!)).toBe(false)
    expect(canForkNode(view.nodes[1]!)).toBe(true)
    expect(canForkNode({ ...view.nodes[1]!, status: 'offline' })).toBe(false)
    expect(canForkNode({ ...view.nodes[1]!, workspace: null })).toBe(false)
    expect(canForkNode({ ...view.nodes[1]!, workspace: '' })).toBe(false)
  })

  it('validates fork results before rendering them', () => {
    const result = {
      targetNode: 'mac',
      targetSessionId: 'session-child',
      cwd: '/Users/yinhf/work/dsh-lab',
      atSeq: 12,
    }
    expect(parseForkResult(result)).toEqual(result)
    expect(parseForkResult({ ...result, atSeq: -1 })).toBeUndefined()
    expect(parseForkResult({ ...result, targetSessionId: '' })).toBeUndefined()
    expect(parseForkResult(null)).toBeUndefined()
  })
  it('parses diagnostics snapshots defensively', () => {
    const diagnostics = {
      schemaVersion: 3,
      generatedAt: 100,
      enabled: true,
      nodeId: 'win11',
      displayName: 'Win11 WSL',
      advertiseUrl: 'http://192.0.2.20:39871',
      notes: [],
      peers: [
        {
          key: 'direct:http://192.168.1.3:3080',
          url: 'http://192.168.1.3:3080',
          source: 'config',
          transport: 'direct',
          nodeId: 'mac',
          name: 'MacBook Pro',
          status: 'online',
          known: true,
          lastAttemptAt: 100,
          lastSuccessAt: 100,
          lastError: null,
          consecutiveFailures: 0,
          execRegistered: true,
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
        },
      ],
      hub: {
        url: null,
        ttlMs: 30000,
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastError: null,
        discoveredCount: 0,
        snapshotExpiresAt: null,
      },
      listener: {
        listening: true,
        bindHost: '0.0.0.0',
        port: 39871,
        advertiseUrl: 'http://192.0.2.20:39871',
        advertiseSource: 'manual',
        advertiseCandidates: ['http://192.0.2.20:39871'],
        lastError: null,
      },
      relayMembers: [
        {
          nodeId: 'mac',
          displayName: 'MacBook Pro',
          advertiseUrl: 'http://192.0.2.30:39871',
          lastSeen: 100,
          relayPort: 40000,
        },
      ],
      relayClient: {
        connected: false,
        hubUrl: null,
        lastError: null,
        lastConnectedAt: null,
        reconnectAttempt: 0,
      },
    }
    expect(parseNetworkDiagnostics(diagnostics)).toMatchObject({ nodeId: 'win11', peers: [diagnostics.peers[0]] })
    expect(parseNetworkDiagnostics({ ...diagnostics, schemaVersion: 1 })).toBeUndefined()
    expect(parseNetworkDiagnostics({ ...diagnostics, peers: [null] })).toBeUndefined()
    const { compatible: _compatible, ...incompletePeer } = diagnostics.peers[0]!
    expect(parseNetworkDiagnostics({ ...diagnostics, peers: [incompletePeer] })).toBeUndefined()
    expect(parseNetworkDiagnostics(null)).toBeUndefined()
  })

  it('disables selection and fork for incompatible or fork-incapable nodes', () => {
    const incompatible = {
      id: 'mac',
      name: 'Mac',
      url: 'http://192.168.1.3:3080',
      local: false,
      status: 'online' as const,
      transport: 'direct' as const,
      workspace: '/Users/yinhf/work/dsh-lab',
      compatible: false,
      incompatibleReason: 'protocol-mismatch',
      protocolVersion: 99,
      pluginVersion: '9.9.9',
      capabilities: ['health'],
    }
    expect(canChooseNode(incompatible)).toBe(false)
    expect(canForkNode(incompatible)).toBe(false)
    expect(nodeOptionLabel(incompatible)).toContain('incompatible')
    const { incompatibleReason: _reason, ...compatibleNode } = incompatible
    const noFork = { ...compatibleNode, compatible: true, capabilities: ['health'] }
    expect(canChooseNode(noFork)).toBe(true)
    expect(canForkNode(noFork)).toBe(false)
    const modern = { ...noFork, capabilities: ['health', 'fork.import'] }
    expect(canForkNode(modern)).toBe(true)
    expect(parseNetworkState({ ...view, nodes: [view.nodes[0]!, modern] })?.nodes[1]).toMatchObject({
      compatible: true,
      protocolVersion: 99,
    })
    expect(parseNetworkState({ ...view, nodes: [{ ...modern, compatible: 'no' }] })).toBeUndefined()
  })

  it('parses source fork records tolerantly', () => {
    const record = {
      sourceSession: 's1',
      targetNode: 'mac',
      targetSessionId: 'child-1',
      cwd: '/Users/yinhf/work/dsh-lab',
      atSeq: 1,
      sharedId: 'dsh-lab',
      createdAt: 500,
    }
    expect(parseNetworkState({ ...view, forks: [record] })?.forks).toEqual([record])
    expect(parseNetworkState({ ...view, forks: [record, { bad: true }] })).toBeUndefined()
    expect(parseNetworkState({ ...view, forks: 'nope' })).toBeUndefined()
    expect(parseNetworkState(view)?.forks).toEqual([])
  })
})
