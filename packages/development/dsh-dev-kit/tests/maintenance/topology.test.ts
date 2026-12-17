import { describe, expect, it } from 'vitest'
import {
  cgroupIsScope,
  cgroupUnit,
  classifyTopology,
  describeTopology,
  macosAppBundle,
  type TopologyInput,
} from '../../src/maintenance/topology.js'

function input(overrides: Partial<TopologyInput> = {}): TopologyInput {
  return {
    cgroup: '0::/user.slice/user-1001.slice/user@1001.service/app.slice/dsh.service',
    env: {},
    parentComm: 'systemd',
    pid: 1234,
    containerized: false,
    ...overrides,
  }
}

describe('cgroupUnit', () => {
  it('reads the leaf service of the last cgroup line', () => {
    expect(cgroupUnit('0::/user.slice/user-1001.slice/dsh.service')).toBe('dsh.service')
    expect(cgroupUnit('12:pids:/a/b/c.service\n0::/user.slice/c.service')).toBe('c.service')
  })

  it('ignores scopes and empty input', () => {
    expect(cgroupUnit('0::/user.slice/session-1.scope')).toBeUndefined()
    expect(cgroupUnit('')).toBeUndefined()
    expect(cgroupUnit('0::/')).toBeUndefined()
  })
})

describe('cgroupIsScope', () => {
  it('detects scope leaves', () => {
    expect(cgroupIsScope('0::/user.slice/session-1.scope')).toBe(true)
    expect(cgroupIsScope('0::/user.slice/dsh.service')).toBe(false)
  })
})

describe('macosAppBundle', () => {
  it('extracts the bundle that owns a Contents/MacOS executable', () => {
    expect(macosAppBundle('/Applications/Acme.app/Contents/MacOS/Acme')).toBe('/Applications/Acme.app')
    expect(macosAppBundle('/Users/u/Apps/My Tool.app/Contents/MacOS/My Tool')).toBe('/Users/u/Apps/My Tool.app')
  })

  it('does not invent a bundle for a bare executable', () => {
    expect(macosAppBundle('/usr/bin/node')).toBeUndefined()
    expect(macosAppBundle('.app/Contents/MacOS/Acme')).toBeUndefined()
    expect(macosAppBundle('')).toBeUndefined()
  })
})

describe('classifyTopology', () => {
  it('recognizes a systemd user unit from this process cgroup', () => {
    expect(classifyTopology(input())).toEqual({ kind: 'systemd-unit', unit: 'dsh.service', scope: 'user' })
  })

  it('honours an explicitly probed system scope', () => {
    expect(classifyTopology(input({ systemdScope: 'system' }))).toEqual({
      kind: 'systemd-unit',
      unit: 'dsh.service',
      scope: 'system',
    })
  })

  it('recognizes orchestrators before cgroup evidence', () => {
    expect(classifyTopology(input({ env: { KUBERNETES_SERVICE_HOST: '10.0.0.1' } }))).toEqual({
      kind: 'orchestrator',
      supervisor: 'kubernetes',
    })
    expect(classifyTopology(input({ env: { SUPERVISOR_ENABLED: '1' } }))).toEqual({
      kind: 'orchestrator',
      supervisor: 'supervisord',
    })
    expect(classifyTopology(input({ env: { SUPERVISOR_PROCESS_NAME: 'dsh' } }))).toEqual({
      kind: 'orchestrator',
      supervisor: 'supervisord',
    })
    expect(classifyTopology(input({ env: { pm_id: '2' } }))).toEqual({ kind: 'orchestrator', supervisor: 'pm2' })
    expect(classifyTopology(input({ env: { PM2_HOME: '/home/u/.pm2' } }))).toEqual({
      kind: 'orchestrator',
      supervisor: 'pm2',
    })
    expect(classifyTopology(input({ containerized: true }))).toEqual({ kind: 'orchestrator', supervisor: 'docker' })
    expect(classifyTopology(input({ env: { container: 'podman' } }))).toEqual({
      kind: 'orchestrator',
      supervisor: 'docker',
    })
  })

  it('treats a shell parent without a service unit as interactive', () => {
    expect(classifyTopology(input({ cgroup: '0::/user.slice/session-3.scope', parentComm: 'bash' }))).toEqual({
      kind: 'interactive',
      parent: 'bash',
    })
    expect(classifyTopology(input({ cgroup: '', parentComm: 'tmux: server' }))).toEqual({
      kind: 'interactive',
      parent: 'tmux: server',
    })
    expect(classifyTopology(input({ cgroup: '', parentComm: 'zsh' }))).toEqual({ kind: 'interactive', parent: 'zsh' })
  })

  it('treats an init parent without a unit as unsupervised', () => {
    expect(classifyTopology(input({ cgroup: '0::/', parentComm: 'systemd' }))).toEqual({
      kind: 'unsupervised',
      parent: 'systemd',
    })
    expect(classifyTopology(input({ cgroup: '', parentComm: 'init' }))).toEqual({
      kind: 'unsupervised',
      parent: 'init',
    })
  })

  it('reports an unknown supervisor for a parent it cannot name', () => {
    expect(classifyTopology(input({ cgroup: '0::/', parentComm: 'acme' }))).toEqual({
      kind: 'unknown-supervisor',
      parent: 'acme',
    })
    expect(classifyTopology(input({ cgroup: '', parentComm: '' }))).toEqual({
      kind: 'unknown-supervisor',
      parent: 'unknown',
    })
  })

  it('recognizes a packaged macOS Desktop Host owned by its Electron main process', () => {
    const executable = '/Applications/Acme.app/Contents/MacOS/Acme'
    expect(
      classifyTopology(
        input({
          cgroup: '',
          env: { ELECTRON_RUN_AS_NODE: '1' },
          parentComm: executable,
          parentExecutable: executable,
          parentPid: 321,
          platform: 'darwin',
          execPath: executable,
          electron: true,
        }),
      ),
    ).toEqual({
      kind: 'desktop-app',
      parent: executable,
      parentPid: 321,
      appBundle: '/Applications/Acme.app',
    })
  })

  it('does not mistake other Electron Node-mode children or plain Node for the Desktop Host', () => {
    const executable = '/Applications/Acme.app/Contents/MacOS/Acme'
    const desktop = input({
      cgroup: '',
      env: { ELECTRON_RUN_AS_NODE: '1' },
      parentComm: executable,
      parentExecutable: executable,
      parentPid: 321,
      platform: 'darwin',
      execPath: executable,
      electron: true,
    })
    // Desktop CLI invoked from a terminal: the parent is the shell, not the app executable.
    expect(classifyTopology({ ...desktop, parentComm: 'zsh', parentExecutable: '/bin/zsh' })).toEqual({
      kind: 'interactive',
      parent: 'zsh',
    })
    // Plain Node with the same parent executable path is not an Electron runtime.
    expect(classifyTopology({ ...desktop, electron: false })).toEqual({
      kind: 'unknown-supervisor',
      parent: executable,
    })
    // The marker is set by the Desktop shell; without it the parent stays unknown.
    expect(classifyTopology({ ...desktop, env: {} })).toEqual({
      kind: 'unknown-supervisor',
      parent: executable,
    })
    // Only macOS packaged bundles have a relaunch target.
    expect(classifyTopology({ ...desktop, platform: 'linux' })).toEqual({
      kind: 'unknown-supervisor',
      parent: executable,
    })
    expect(
      classifyTopology({
        ...desktop,
        parentComm: '/opt/acme/acme',
        parentExecutable: '/opt/acme/acme',
        execPath: '/opt/acme/acme',
      }),
    ).toEqual({ kind: 'unknown-supervisor', parent: '/opt/acme/acme' })
  })
})

describe('describeTopology', () => {
  it('describes every kind', () => {
    expect(describeTopology({ kind: 'systemd-unit', unit: 'dsh.service', scope: 'user' })).toBe(
      'systemd user unit dsh.service',
    )
    expect(describeTopology({ kind: 'orchestrator', supervisor: 'docker' })).toBe('orchestrator docker')
    expect(describeTopology({ kind: 'interactive', parent: 'bash' })).toBe('interactive shell bash')
    expect(
      describeTopology({
        kind: 'desktop-app',
        parent: '/Applications/Acme.app/Contents/MacOS/Acme',
        parentPid: 321,
        appBundle: '/Applications/Acme.app',
      }),
    ).toBe('desktop app Acme.app')
    expect(describeTopology({ kind: 'unknown-supervisor', parent: 'x' })).toBe('unknown supervisor x')
    expect(describeTopology({ kind: 'unsupervised', parent: 'init' })).toBe('unsupervised (parent init)')
  })
})
