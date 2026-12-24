import { describe, expect, it } from 'vitest'
import {
  collectAdvertiseCandidates,
  detectAdvertise,
  isLoopbackHost,
  isVirtualInterfaceName,
  staticAdvertise,
} from '../../src/network/advertise.js'
import type { NetworkInterfaceInfo } from 'node:os'
import type { NetworkConfig } from '../../src/network/types.js'

const base: NetworkConfig = {
  enabled: true,
  displayName: 'gw',
  description: '',
  role: 'gateway',
  gatewayUrl: '',
  networkId: '0123456789abcdef0123456789abcdef',
  joinKey: 'A'.repeat(43),
  gatewayBindHost: '0.0.0.0',
  gatewayPort: 39871,
  pendingApproval: false,
}

function ifaces(addresses: Array<{ name: string; address: string; internal?: boolean; family?: string | number }>) {
  const result: Record<string, Array<{ address: string; family: string | number; internal: boolean }>> = {}
  for (const item of addresses) {
    const list = result[item.name] ?? []
    list.push({ address: item.address, family: item.family ?? 'IPv4', internal: item.internal ?? false })
    result[item.name] = list
  }
  return result as unknown as NodeJS.Dict<NetworkInterfaceInfo[]>
}

describe('gateway advertise resolution', () => {
  it('collects usable IPv4 candidates, plain before virtual', () => {
    expect(
      collectAdvertiseCandidates({
        networkInterfaces: () =>
          ifaces([
            { name: 'eth0', address: '192.168.1.2' },
            { name: 'docker0', address: '172.17.0.1' },
            { name: 'lo', address: '127.0.0.1', internal: true },
            { name: 'eth1', address: '169.254.1.1' },
            { name: 'eth2', address: '10.0.0.1', family: 4 },
            { name: 'eth3', address: 'fe80::1', family: 'IPv6' },
            { name: 'eth4', address: '192.168.1.2' },
          ]),
      }),
    ).toEqual(['192.168.1.2', '10.0.0.1', '172.17.0.1'])
    expect(collectAdvertiseCandidates({ networkInterfaces: () => undefined })).toEqual([])
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost('localhost')).toBe(true)
    expect(isLoopbackHost('10.0.0.1')).toBe(false)
    expect(isVirtualInterfaceName('docker0')).toBe(true)
    expect(isVirtualInterfaceName('eth0')).toBe(false)
  })

  it('prefers manual override, then explicit bind, then loopback placeholder', () => {
    const manual = staticAdvertise({ ...base, gatewayUrl: 'https://gw.example:8443/' })
    expect(manual).toMatchObject({ url: 'https://gw.example:8443', host: 'gw.example', source: 'manual' })
    const bind = staticAdvertise({ ...base, gatewayBindHost: '192.168.1.5' })
    expect(bind).toMatchObject({ url: 'http://192.168.1.5:39871', host: '192.168.1.5', source: 'bind' })
    expect(staticAdvertise(base)).toMatchObject({ url: 'http://127.0.0.1:39871', source: 'loopback' })
  })

  it('detects default route, falls back to interface then loopback', async () => {
    const manual = await detectAdvertise(
      { ...base, gatewayUrl: 'http://gw.example' },
      { probeUdpSource: async () => '1.1.1.1' },
    )
    expect(manual.source).toBe('manual')
    const bind = await detectAdvertise({ ...base, gatewayBindHost: '10.0.0.2' })
    expect(bind.source).toBe('bind')
    const routed = await detectAdvertise(base, {
      probeUdpSource: async () => '192.168.1.9',
      networkInterfaces: () => ifaces([{ name: 'eth0', address: '192.168.1.2' }]),
    })
    expect(routed).toMatchObject({ url: 'http://192.168.1.9:39871', source: 'default-route' })
    const badRoute = await detectAdvertise(base, {
      probeUdpSource: async () => '169.254.1.1',
      networkInterfaces: () => ifaces([{ name: 'eth0', address: '192.168.1.2' }]),
    })
    expect(badRoute).toMatchObject({ url: 'http://192.168.1.2:39871', source: 'interface' })
    const rejected = await detectAdvertise(base, {
      probeUdpSource: async () => {
        throw new Error('no route')
      },
      networkInterfaces: () => ({}),
    })
    expect(rejected).toMatchObject({ url: 'http://127.0.0.1:39871', source: 'loopback' })
  })
})
