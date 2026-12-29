import { describe, expect, it } from 'vitest'
import {
  canChooseNode,
  canForkNode,
  nodeOptionLabel,
  parseForkOrigin,
  parseForkPullResult,
  parseForkResult,
  parseRemoteWorkspaceSessions,
  parseNetworkDiagnostics,
  notesLabel,
  parseNetworkState,
  reasonLabel,
  selectedMenuId,
  selectionPayload,
  selectorLabel,
  selectorTitle,
  transportLabel,
} from '../../src/client/network-model.js'
import type { NetworkStateResponse } from '../../src/network/types.js'

const CAPS = [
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
]

const view: NetworkStateResponse = {
  schemaVersion: 10,
  enabled: true,
  sessionId: 's1',
  mode: 'fixed',
  activeNode: 'workstation',
  localNode: 'workstation',
  localCwd: '/work/dsh-lab',
  agentPreset: 'standard',
  localWorkspaceId: 'ws-local',
  sharedId: 'dsh-lab',
  targetCwd: '/work/dsh-lab',
  workspaceLinked: true,
  nodes: [
    {
      id: 'workstation',
      name: 'Workstation WSL',
      description: '',
      autoSwitch: true,
      url: null,
      local: true,
      status: 'self',
      transport: 'local',
      workspace: '/work/dsh-lab',
      sharedId: 'dsh-lab',
      protocolVersion: 11,
      pluginVersion: '0.4.3',
      capabilities: CAPS,
      compatible: true,
      preset: { status: 'matched', localPresetId: 'standard', remotePresetId: 'standard' },
    },
    {
      id: 'mac',
      name: 'MacBook',
      description: '',
      autoSwitch: true,
      url: 'http://192.168.1.3:39871',
      local: false,
      status: 'online',
      transport: 'lan',
      workspace: '/work/dsh-lab',
      sharedId: 'dsh-lab',
      protocolVersion: 11,
      pluginVersion: '0.4.3',
      capabilities: CAPS,
      compatible: true,
      preset: { status: 'matched', localPresetId: 'standard', remotePresetId: 'standard' },
    },
  ],
  notes: [],
  calls: [],
  forks: [],
  origin: null,
}

function diagnostics() {
  return {
    schemaVersion: 10,
    generatedAt: 100,
    enabled: true,
    nodeId: '0123456789abcdef',
    displayName: 'Workstation WSL',
    description: '',
    role: 'gateway' as const,
    networkId: 'a'.repeat(32),
    notes: [],
    peers: [
      {
        nodeId: 'fedcba9876543210',
        name: 'MacBook Pro',
        description: 'macOS laptop with Xcode',
        autoSwitch: true,
        transport: 'p2p' as const,
        status: 'online' as const,
        lastAttemptAt: 100,
        lastSuccessAt: 100,
        lastError: null,
        consecutiveFailures: 0,
        execRegistered: true,
        protocolVersion: 11,
        pluginVersion: '0.4.3',
        capabilities: CAPS,
        compatible: true,
        rttMs: 12,
        publicKeyFingerprint: 'ab:cd:ef:01',
        trustState: 'pinned' as const,
      },
    ],
    gateway: {
      running: true,
      bindHost: '0.0.0.0',
      port: 39871,
      url: 'http://192.0.2.20:39871',
      invite: `dsh-net://192.0.2.20/${'a'.repeat(32)}#${'A'.repeat(43)}`,
      lastError: null,
      members: [
        {
          nodeId: 'fedcba9876543210',
          displayName: 'MacBook Pro',
          publicKeyHex: 'b'.repeat(64),
          state: 'authorized' as const,
          online: true,
        },
      ],
    },
    client: {
      state: 'offline' as const,
      gatewayUrl: null,
      lastError: null,
      lastConnectedAt: null,
      reconnectAttempt: 0,
    },
    transport: {
      natType: 'cone',
      localEndpoints: ['192.168.1.2:39871'],
      publicEndpoint: '198.51.100.2:39871',
      gatewayUdpPorts: [39871, 39872],
    },
    execHost: { available: true, registeredIds: ['fedcba9876543210'], lastError: null, retryScheduled: false },
  }
}

describe('network selector model', () => {
  it('parses valid Host state and rejects malformed shapes', () => {
    expect(parseNetworkState(view)).toEqual(view)
    const withCatalog = {
      ...view,
      nodes: [
        view.nodes[0]!,
        {
          ...view.nodes[1]!,
          toolCatalog: { version: 'v1', scope: 'default', toolCount: 7, tags: ['computer-use'], updatedAt: 12 },
        },
      ],
    }
    expect(parseNetworkState(withCatalog)).toEqual(withCatalog)
    const degraded = parseNetworkState({
      ...view,
      nodes: [
        { ...view.nodes[1]!, toolCatalog: { version: '', scope: 'default', toolCount: 1, tags: [], updatedAt: 1 } },
      ],
    })
    expect(degraded?.nodes).toHaveLength(1)
    expect(degraded?.nodes[0]).toMatchObject({ id: view.nodes[1]!.id })
    expect(degraded?.nodes[0]?.toolCatalog).toBeUndefined()
    expect(parseNetworkState({ ...view, schemaVersion: 3 })).toBeUndefined()
    expect(parseNetworkState({ ...view, nodes: [{ id: 'x' }] })).toBeUndefined()
    expect(parseNetworkState({ ...view, forks: undefined })).toBeUndefined()
    expect(parseNetworkState({ ...view, forks: [] })).toEqual(view)
    const { protocolVersion: _protocol, ...legacyNode } = view.nodes[1]!
    expect(parseNetworkState({ ...view, nodes: [legacyNode] })).toBeUndefined()
    expect(parseNetworkState(null)).toBeUndefined()
    expect(parseNetworkState({ ...view, localCwd: undefined })).toBeUndefined()
    expect(parseNetworkState({ ...view, sharedId: 1 })).toBeUndefined()
    expect(parseNetworkState({ ...view, calls: [null] })).toBeUndefined()
  })

  it('maps selection ids to Host payloads and back', () => {
    expect(selectedMenuId(view)).toBe('node:workstation')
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
    expect(parseNetworkState({ ...view, nodes: [{ ...view.nodes[1]!, transport: 'direct' }] })).toBeUndefined()
    expect(parseNetworkState({ ...view, nodes: [{ ...view.nodes[1]!, rttMs: 'fast' }] })).toBeUndefined()
    expect(parseNetworkState({ ...view, nodes: [{ ...view.nodes[1]!, capabilities: [1] }] })).toBeUndefined()
    expect(parseNetworkState({ ...view, nodes: [{ ...view.nodes[1]!, incompatibleReason: 2 }] })).toBeUndefined()
    expect(parseNetworkState({ ...view, nodes: [{ ...view.nodes[1]!, description: 2 }] })).toBeUndefined()
    expect(parseNetworkState({ ...view, nodes: [{ ...view.nodes[1]!, autoSwitch: 'yes' }] })).toBeUndefined()
    expect(parseNetworkState({ ...view, notes: ['node-offline', 'unknown-note', 3] })).toEqual({
      ...view,
      notes: ['node-offline'],
    })
  })

  it('renders the current node, remote target path, transport, status and localized notes', () => {
    expect(selectorLabel(view)).toBe('Fixed · Workstation WSL')
    expect(selectorLabel({ ...view, mode: 'auto', activeNode: 'mac' })).toBe('Auto · MacBook')
    expect(selectorTitle({ ...view, mode: 'auto', activeNode: 'mac' })).toBe('Auto · MacBook · /work/dsh-lab')
    expect(selectorTitle({ ...view, mode: 'auto', activeNode: 'mac', workspaceLinked: false, targetCwd: null })).toBe(
      'Auto · MacBook · no workspace match',
    )
    expect(nodeOptionLabel(view.nodes[0]!)).toBe('Workstation WSL · This machine')
    expect(nodeOptionLabel(view.nodes[1]!)).toBe('MacBook · online · LAN')
    expect(nodeOptionLabel({ ...view.nodes[1]!, transport: 'p2p' })).toBe('MacBook · online · P2P')
    expect(nodeOptionLabel({ ...view.nodes[1]!, transport: 'none' })).toBe('MacBook · online')
    expect(nodeOptionLabel({ ...view.nodes[1]!, autoSwitch: false })).toBe('MacBook · online · LAN · auto off')
    expect(
      nodeOptionLabel({
        ...view.nodes[1]!,
        autoSwitch: false,
        preset: { status: 'drifted', localPresetId: 'standard', warning: 'preset-drift', remoteDigest: 'b'.repeat(64) },
      }),
    ).toBe('MacBook · online · LAN · auto off · preset differs · calls allowed')
    expect(nodeOptionLabel({ ...view.nodes[1]!, autoSwitch: false, status: 'offline' })).toBe(
      'MacBook · offline · LAN · auto off',
    )
    expect(nodeOptionLabel({ ...view.nodes[1]!, autoSwitch: false, compatible: false })).toBe(
      'MacBook · online · LAN · incompatible · align versions · auto off',
    )
    expect(
      nodeOptionLabel({
        ...view.nodes[1]!,
        toolCatalog: { version: 'v1', scope: 'default', toolCount: 7, tags: [], updatedAt: 1 },
      }),
    ).toBe('MacBook · online · LAN · 7 tools')
    expect(transportLabel('p2p')).toBe('P2P')
    expect(transportLabel('relay')).toBe('relay')
    expect(transportLabel('none')).toBe('no path')
    expect(transportLabel('local')).toBe('local')
    expect(transportLabel('lan')).toBe('LAN')
    expect(notesLabel(['node-offline', 'workspace-share-missing'])).toBe(
      'Network notes: selected node is offline, shared workspace missing',
    )
    expect(notesLabel([])).toBe('')
    expect(reasonLabel('workspace-share-missing')).toBe('shared workspace missing')
    expect(reasonLabel('preset-mismatch')).toBe('preset scope does not match the caller')
    expect(reasonLabel('scoped-execution-unavailable')).toBe('preset-scoped execution is unavailable on the node')
    expect(reasonLabel('gateway-action-unknown')).toBe('gateway action not found')
    expect(reasonLabel('node-excluded')).toBe('the owner excluded this node from auto switch')
    expect(notesLabel(['node-excluded'])).toBe('Network notes: the node is excluded from auto switch')
    expect(reasonLabel('something-new')).toBe('unknown error')
  })

  it('only allows the local node or an online compatible peer', () => {
    expect(canChooseNode(view.nodes[0]!)).toBe(true)
    expect(canChooseNode(view.nodes[1]!)).toBe(true)
    expect(canChooseNode({ ...view.nodes[1]!, status: 'offline' })).toBe(false)
    expect(canChooseNode({ ...view.nodes[1]!, status: 'unconfigured' })).toBe(false)
    expect(canChooseNode({ ...view.nodes[1]!, compatible: false })).toBe(false)
  })

  it('only offers fork targets on another online node with a matching shared workspace', () => {
    expect(canForkNode(view.nodes[0]!)).toBe(false)
    expect(canForkNode(view.nodes[1]!)).toBe(true)
    expect(canForkNode({ ...view.nodes[1]!, status: 'offline' })).toBe(false)
    expect(canForkNode({ ...view.nodes[1]!, workspace: null })).toBe(false)
    expect(canForkNode({ ...view.nodes[1]!, workspace: '' })).toBe(false)
    expect(canForkNode({ ...view.nodes[1]!, capabilities: ['health'] })).toBe(false)
  })

  it('validates fork results before rendering them', () => {
    const result = {
      targetNode: 'mac',
      targetSessionId: 'session-child',
      cwd: '/work/dsh-lab',
      atSeq: 12,
    }
    expect(parseForkResult(result)).toEqual(result)
    expect(parseForkResult({ ...result, atSeq: -1 })).toBeUndefined()
    expect(parseForkResult({ ...result, targetSessionId: '' })).toBeUndefined()
    expect(parseForkResult(null)).toBeUndefined()
  })

  it('parses diagnostics snapshots defensively', () => {
    const valid = diagnostics()
    expect(parseNetworkDiagnostics(valid)).toMatchObject({
      nodeId: '0123456789abcdef',
      peers: [valid.peers[0]],
      gateway: { port: 39871, members: valid.gateway.members },
      transport: { natType: 'cone' },
      execHost: { available: true },
    })
    expect(parseNetworkDiagnostics({ ...valid, schemaVersion: 3 })).toBeUndefined()
    expect(parseNetworkDiagnostics({ ...valid, peers: [null] })).toBeUndefined()
    const { compatible: _compatible, ...incompletePeer } = valid.peers[0]!
    expect(parseNetworkDiagnostics({ ...valid, peers: [incompletePeer] })).toBeUndefined()
    expect(
      parseNetworkDiagnostics({ ...valid, gateway: { ...valid.gateway, members: [{ nodeId: 'x' }] } }),
    ).toBeUndefined()
    const { autoSwitch: _autoSwitch, ...peerWithoutPreference } = valid.peers[0]!
    expect(parseNetworkDiagnostics({ ...valid, peers: [peerWithoutPreference] })).toBeUndefined()
    expect(parseNetworkDiagnostics({ ...valid, peers: [{ ...valid.peers[0]!, autoSwitch: 'on' }] })).toBeUndefined()
    expect(parseNetworkDiagnostics({ ...valid, peers: [{ ...valid.peers[0]!, description: 3 }] })).toBeUndefined()
    expect(parseNetworkDiagnostics({ ...valid, client: { ...valid.client, state: 'wrong' } })).toBeUndefined()
    expect(
      parseNetworkDiagnostics({ ...valid, transport: { ...valid.transport, gatewayUdpPorts: ['x'] } }),
    ).toBeUndefined()
    expect(parseNetworkDiagnostics({ ...valid, execHost: { available: 'yes' } })).toBeUndefined()
    expect(parseNetworkDiagnostics({ ...valid, peers: [{ ...valid.peers[0]!, trustState: 'bad' }] })).toBeUndefined()
    expect(parseNetworkDiagnostics({ ...valid, notes: ['peer-untrusted', 'unknown-note'] })).toMatchObject({
      notes: ['peer-untrusted'],
    })
    expect(parseNetworkDiagnostics({ ...valid, notes: ['x', 3] })).toBeUndefined()
    expect(parseNetworkDiagnostics(null)).toBeUndefined()
  })

  it('disables selection and fork for incompatible nodes and requires fork capability', () => {
    const incompatible = {
      id: 'mac',
      name: 'Mac',
      description: '',
      autoSwitch: true,
      url: 'http://192.168.1.3:39871',
      local: false,
      status: 'online' as const,
      transport: 'lan' as const,
      workspace: '/work/dsh-lab',
      compatible: false,
      incompatibleReason: 'protocol-mismatch',
      protocolVersion: 99,
      pluginVersion: '9.9.9',
      capabilities: ['health'],
      preset: { status: 'missing' as const, localPresetId: 'standard' },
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

  it('parses source fork records strictly', () => {
    const record = {
      sourceSession: 's1',
      targetNode: 'mac',
      targetSessionId: 'child-1',
      cwd: '/work/dsh-lab',
      atSeq: 1,
      sharedId: 'dsh-lab',
      createdAt: 500,
    }
    expect(parseNetworkState({ ...view, forks: [record] })?.forks).toEqual([record])
    expect(parseNetworkState({ ...view, forks: [record, { bad: true }] })).toBeUndefined()
    expect(parseNetworkState({ ...view, forks: 'nope' })).toBeUndefined()
    expect(parseNetworkState({ ...view, forks: [{ ...record, createdAt: 1.5 }] })).toBeUndefined()
    expect(parseNetworkState(view)?.forks).toEqual([])
  })

  it('parses persisted fork origin metadata and rejects malformed records', () => {
    const origin = {
      sessionId: 'child-1',
      source: { nodeId: 'mac', nodeName: 'MacBook', sessionId: 's1', title: 'Remote', atSeq: 2 },
      ancestors: [{ nodeId: 'win', nodeName: 'Win', sessionId: 'root', title: 'Root', atSeq: 1 }],
      sharedId: 'dsh-lab',
      sourceCwd: '/work/mac',
      targetCwd: '/work/win',
      sourceCategory: '网络',
      sourcePreset: 'coding',
      createdAt: 500,
      noticeInjected: false,
    }
    expect(parseForkOrigin(origin)).toEqual(origin)
    expect(parseForkOrigin(null)).toBeNull()
    expect(parseForkOrigin(undefined)).toBeNull()
    expect(parseNetworkState({ ...view, origin })?.origin).toEqual(origin)
    expect(parseForkOrigin({ ...origin, source: { ...origin.source, atSeq: -1 } })).toBeUndefined()
    expect(parseForkOrigin({ ...origin, ancestors: [origin.source, null] })).toBeUndefined()
    expect(parseForkOrigin({ ...origin, targetCwd: '' })).toBeUndefined()
    expect(parseForkOrigin({ ...origin, noticeInjected: 'no' })).toBeUndefined()
    expect(parseForkOrigin('origin')).toBeUndefined()
    expect(parseNetworkState({ ...view, origin: { sessionId: 'x' } })).toBeUndefined()
  })

  it('parses remote workspace session summaries defensively', () => {
    const remote = {
      schemaVersion: 10,
      enabled: true,
      workspaceId: 'ws-win',
      sharedId: 'dsh-lab',
      nodes: [
        {
          id: 'mac',
          name: 'MacBook',
          status: 'online',
          transport: 'lan',
          compatible: true,
          sessions: [
            {
              sessionId: 's1',
              title: 'Remote',
              category: { id: 'rc', name: '网络' },
              agentPreset: 'coding',
              route: { provider: 'deepseek', model: 'v3' },
              updatedAt: 20,
              forkable: true,
              forkSeq: 2,
            },
            {
              sessionId: 's2',
              title: '',
              category: null,
              agentPreset: null,
              route: null,
              updatedAt: 10,
              forkable: false,
              forkSeq: null,
              reason: 'fork-no-completed-turn',
            },
          ],
        },
      ],
      categories: [{ id: 't1', name: '网络' }],
      presets: {
        available: true,
        presets: [{ id: 'coding', name: 'Coding', isDefault: true }],
      },
    }
    expect(parseRemoteWorkspaceSessions(remote)).toEqual(remote)
    expect(parseRemoteWorkspaceSessions({ ...remote, schemaVersion: 4 })).toBeUndefined()
    expect(parseRemoteWorkspaceSessions({ ...remote, enabled: 'yes' })).toBeUndefined()
    expect(
      parseRemoteWorkspaceSessions({ ...remote, nodes: [{ ...remote.nodes[0]!, status: 'weird' }] }),
    ).toBeUndefined()
    expect(
      parseRemoteWorkspaceSessions({
        ...remote,
        nodes: [{ ...remote.nodes[0]!, sessions: [{ ...remote.nodes[0]!.sessions[0]!, forkSeq: 1.5 }] }],
      }),
    ).toBeUndefined()
    expect(
      parseRemoteWorkspaceSessions({
        ...remote,
        nodes: [
          {
            ...remote.nodes[0]!,
            sessions: [{ ...remote.nodes[0]!.sessions[0]!, route: { provider: 'deepseek' } }],
          },
        ],
      }),
    ).toBeUndefined()
    expect(
      parseRemoteWorkspaceSessions({
        ...remote,
        nodes: [{ ...remote.nodes[0]!, sessions: [{ ...remote.nodes[0]!.sessions[0]!, reason: 'other' }] }],
      }),
    ).toBeUndefined()
    expect(
      parseRemoteWorkspaceSessions({ ...remote, presets: { available: true, presets: [{ id: 'coding' }] } }),
    ).toBeUndefined()
    expect(parseRemoteWorkspaceSessions({ ...remote, categories: [{ id: 't1' }] })).toBeUndefined()
  })

  it('validates pull-fork results including origin and idempotency markers', () => {
    const base = {
      targetNode: 'workstation',
      targetSessionId: 'child-1',
      cwd: '/work/win',
      atSeq: 2,
      sourceNode: 'mac',
      sourceSessionId: 's1',
    }
    expect(parseForkPullResult(base)).toEqual(base as never)
    const rich = {
      ...base,
      alreadyExisted: true,
      categoryApplied: true,
      categoryId: 't1',
      agentPreset: null,
      origin: {
        sessionId: 'child-1',
        source: { nodeId: 'mac', nodeName: 'MacBook', sessionId: 's1', title: 'Remote', atSeq: 2 },
        ancestors: [],
        sharedId: 'dsh-lab',
        sourceCwd: null,
        targetCwd: '/work/win',
        sourceCategory: null,
        sourcePreset: null,
        createdAt: 1,
        noticeInjected: false,
      },
    }
    expect(parseForkPullResult(rich)).toEqual(rich)
    expect(parseForkPullResult({ ...base, sourceNode: '' })).toBeUndefined()
    expect(parseForkPullResult({ ...base, alreadyExisted: 'yes' })).toBeUndefined()
    expect(parseForkPullResult({ ...rich, origin: null })).toBeUndefined()
    expect(parseForkPullResult({ ...rich, categoryId: 3 })).toBeUndefined()
  })
})

describe('network preset state model', () => {
  it('parses preset correspondence on nodes and the local Session preset', () => {
    const drifted = {
      ...view,
      agentPreset: 'standard',
      presetDigest: 'a'.repeat(64),
      nodes: [
        view.nodes[0]!,
        {
          ...view.nodes[1]!,
          preset: {
            status: 'drifted',
            localPresetId: 'standard',
            localDigest: 'a'.repeat(64),
            remotePresetId: 'standard',
            remoteDigest: 'b'.repeat(64),
            warning: 'preset-drift',
          },
        },
      ],
    }
    expect(parseNetworkState(drifted)).toMatchObject({
      agentPreset: 'standard',
      presetDigest: 'a'.repeat(64),
      nodes: [
        { preset: { status: 'matched', localPresetId: 'standard', remotePresetId: 'standard' } },
        { preset: { status: 'drifted', warning: 'preset-drift', remoteDigest: 'b'.repeat(64) } },
      ],
    })
    expect(parseNetworkState({ ...view, agentPreset: null })).toMatchObject({ agentPreset: null })
    expect(parseNetworkState({ ...view, agentPreset: undefined })).toBeUndefined()
    expect(parseNetworkState({ ...view, presetDigest: 1 })).toBeUndefined()
    expect(
      parseNetworkState({ ...view, nodes: [{ ...view.nodes[0]!, preset: undefined }, view.nodes[1]!] }),
    ).toBeUndefined()
    expect(
      parseNetworkState({
        ...view,
        nodes: [{ ...view.nodes[0]!, preset: { status: 'weird', localPresetId: null } }, view.nodes[1]!],
      }),
    ).toBeUndefined()
    expect(
      parseNetworkState({
        ...view,
        nodes: [{ ...view.nodes[0]!, preset: { status: 'missing', localPresetId: 5 } }, view.nodes[1]!],
      }),
    ).toBeUndefined()
    expect(
      parseNetworkState({
        ...view,
        nodes: [
          { ...view.nodes[0]!, preset: { status: 'matched', localPresetId: null, warning: 'other' } },
          view.nodes[1]!,
        ],
      }),
    ).toBeUndefined()
  })

  it('labels online preset drift/missing/broken states without misleading offline nodes', () => {
    const t = ((key: string) => key) as never
    const baseNode = view.nodes[1]!
    expect(nodeOptionLabel(baseNode, t)).not.toContain('networkPreset')
    expect(
      nodeOptionLabel(
        {
          ...baseNode,
          preset: { status: 'drifted', localPresetId: 'standard', remotePresetId: 'standard' },
        },
        t,
      ),
    ).toContain('networkPresetDrifted')
    expect(nodeOptionLabel({ ...baseNode, preset: { status: 'missing', localPresetId: 'standard' } }, t)).toContain(
      'networkPresetMissing',
    )
    expect(nodeOptionLabel({ ...baseNode, preset: { status: 'broken', localPresetId: 'standard' } }, t)).toContain(
      'networkPresetBroken',
    )
    expect(
      nodeOptionLabel({ ...baseNode, status: 'offline', preset: { status: 'missing', localPresetId: 'standard' } }, t),
    ).not.toContain('networkPresetMissing')
  })
})
