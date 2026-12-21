import { describe, expect, it } from 'vitest'
import {
  collectAdvertiseCandidates,
  detectAdvertise,
  staticAdvertise,
  type AdvertiseDeps,
} from '../../src/network/advertise.js'
import type { NetworkConfig } from '../../src/network/types.js'

function config(overrides: Partial<NetworkConfig> = {}): NetworkConfig {
  return {
    enabled: true,
    nodeId: 'node-a',
    displayName: 'Node A',
    token: '0123456789abcdef0123456789abcdef',
    advertiseUrl: '',
    hubUrl: '',
    bindHost: '0.0.0.0',
    port: 39871,
    peers: [],
    ...overrides,
  }
}

function interfaces(): NonNullable<AdvertiseDeps['networkInterfaces']> {
  return () => ({
    lo: [
      {
        address: '127.0.0.1',
        family: 'IPv4',
        internal: true,
        netmask: '255.0.0.0',
        mac: '',
        cidr: '127.0.0.1/8',
      } as never,
    ],
    eth0: [
      { address: '192.0.2.21', family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '', cidr: '' } as never,
      { address: '2001:db8::1', family: 'IPv6', internal: false, netmask: '', mac: '', cidr: '' } as never,
    ],
    'en-p2p': [{ address: '169.254.10.2', family: 'IPv4', internal: false, netmask: '', mac: '', cidr: '' } as never],
    docker0: [{ address: '172.17.0.1', family: 4, internal: false, netmask: '', mac: '', cidr: '' } as never],
    eth1: [{ address: '192.0.2.22', family: 'IPv4', internal: false, netmask: '', mac: '', cidr: '' } as never],
  })
}

describe('advertise resolution', () => {
  it('keeps a manual https origin and prefers explicit concrete bindHost', () => {
    const manual = staticAdvertise(config({ advertiseUrl: 'https://node.example:8443/' }))
    expect(manual).toMatchObject({ url: 'https://node.example:8443', host: 'node.example', source: 'manual' })
    const bound = staticAdvertise(config({ bindHost: '192.0.2.20' }))
    expect(bound).toMatchObject({ url: 'http://192.0.2.20:39871', source: 'bind' })
    const wildcard = staticAdvertise(config())
    expect(wildcard).toMatchObject({ url: 'http://127.0.0.1:39871', source: 'loopback' })
  })

  it('collects plain interfaces before virtual ones and skips loopback, IPv6 and link-local', () => {
    expect(collectAdvertiseCandidates({ networkInterfaces: interfaces() })).toEqual([
      '192.0.2.21',
      '192.0.2.22',
      '172.17.0.1',
    ])
    expect(collectAdvertiseCandidates({ networkInterfaces: () => ({}) })).toEqual([])
  })

  it('probes the hub route before the default route when a hub is configured', async () => {
    const calls: Array<[string, number]> = []
    const probe = async (host: string, port: number): Promise<string | undefined> => {
      calls.push([host, port])
      if (host === 'hub.example') return '192.0.2.50'
      return '192.0.2.99'
    }
    const info = await detectAdvertise(config({ hubUrl: 'https://hub.example', port: 40001 }), {
      networkInterfaces: interfaces(),
      probeUdpSource: probe,
    })
    expect(info).toMatchObject({ url: 'http://192.0.2.50:40001', source: 'hub-route' })
    expect(calls).toEqual([['hub.example', 443]])
  })

  it('falls back from an unreachable hub route to the default route, then interfaces, then loopback', async () => {
    const deps: AdvertiseDeps = {
      networkInterfaces: interfaces(),
      probeUdpSource: async (host) => (host === 'hub.example' ? undefined : '192.0.2.60'),
    }
    const routed = await detectAdvertise(config({ hubUrl: 'http://hub.example:8080' }), deps)
    expect(routed).toMatchObject({ url: 'http://192.0.2.60:39871', source: 'default-route' })

    const byInterface = await detectAdvertise(config(), {
      networkInterfaces: interfaces(),
      probeUdpSource: async () => {
        throw new Error('network unreachable')
      },
    })
    expect(byInterface).toMatchObject({ url: 'http://192.0.2.21:39871', source: 'interface' })
    expect(byInterface.candidates[0]).toBe('192.0.2.21')

    const loopback = await detectAdvertise(config(), {
      networkInterfaces: () => ({}),
      probeUdpSource: async () => undefined,
    })
    expect(loopback).toMatchObject({ url: 'http://127.0.0.1:39871', source: 'loopback' })
  })

  it('recomputes automatically when the route source changes', async () => {
    let address = '192.0.2.70'
    const deps: AdvertiseDeps = {
      networkInterfaces: interfaces(),
      probeUdpSource: async (host) => (host === '192.0.2.1' ? address : undefined),
    }
    expect((await detectAdvertise(config(), deps)).url).toBe('http://192.0.2.70:39871')
    address = '192.0.2.71'
    expect((await detectAdvertise(config(), deps)).url).toBe('http://192.0.2.71:39871')
  })

  it('rejects non-usable probe answers instead of advertising loopback/link-local', async () => {
    const info = await detectAdvertise(config(), {
      networkInterfaces: () => ({}),
      probeUdpSource: async () => '169.254.1.2',
    })
    expect(info).toMatchObject({ url: 'http://127.0.0.1:39871', source: 'loopback' })
  })
})
