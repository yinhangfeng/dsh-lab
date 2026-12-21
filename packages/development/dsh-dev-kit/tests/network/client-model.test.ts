import { describe, expect, it } from 'vitest'
import {
  canChooseNode,
  canForkNode,
  nodeOptionLabel,
  parseForkResult,
  notesLabel,
  parseNetworkState,
  reasonLabel,
  selectedMenuId,
  selectionPayload,
  selectorLabel,
} from '../../src/client/network-model.js'
import type { NetworkStateResponse } from '../../src/network/types.js'

const view: NetworkStateResponse = {
  schemaVersion: 1,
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
    { id: 'win11', name: 'Win11 WSL', url: null, local: true, status: 'self', workspace: '/home/yinhf/work/dsh-lab' },
    {
      id: 'mac',
      name: 'MacBook',
      url: 'http://192.168.1.3:3080',
      local: false,
      status: 'online',
      workspace: '/Users/yinhf/work/dsh-lab',
    },
  ],
  notes: [],
  calls: [],
}

describe('network selector model', () => {
  it('parses valid Host state and rejects malformed shapes', () => {
    expect(parseNetworkState(view)).toEqual(view)
    expect(parseNetworkState({ ...view, schemaVersion: 2 })).toBeUndefined()
    expect(parseNetworkState({ ...view, nodes: [{ id: 'x' }] })).toBeUndefined()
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
})
