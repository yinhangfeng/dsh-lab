import { describe, expect, it } from 'vitest'
import {
  NETWORK_SETTING_PATHS,
  networkSettingValue,
  networkSettingsErrors,
  networkSettingsValues,
} from '../../src/client/network-settings.ts'
import { normalizeNetworkConfig } from '../../src/network/config.ts'
import type { NetworkConfig } from '../../src/network/types.ts'

function config(overrides: Partial<NetworkConfig> = {}): NetworkConfig {
  return {
    enabled: true,
    displayName: 'Workstation WSL',
    description: '',
    role: 'gateway',
    gatewayUrl: 'https://gateway.example:39871',
    networkId: 'a'.repeat(32),
    joinKey: 'A'.repeat(43),
    gatewayBindHost: '0.0.0.0',
    gatewayPort: 39871,
    pendingApproval: false,
    ...overrides,
  }
}

describe('node network settings value model', () => {
  it('reads and serializes the node description on its Host path', () => {
    expect(NETWORK_SETTING_PATHS.networkDescription).toEqual(['network', 'description'])
    const values = networkSettingsValues(config({ description: 'macOS laptop with Xcode' }))
    expect(values.networkDescription).toBe('macOS laptop with Xcode')
    expect(networkSettingsValues(undefined).networkDescription).toBe('')
    expect(networkSettingValue('networkDescription', '  macOS laptop  ')).toBe('macOS laptop')
    // The draft is kept verbatim so the visible length error can fire; the Host normalizer clamps.
    expect(networkSettingValue('networkDescription', 'x'.repeat(300))).toHaveLength(300)
  })

  it('keeps the draft within the Host limit before saving', () => {
    const values = networkSettingsValues(config({ description: 'x'.repeat(201) }))
    expect(networkSettingsErrors(values, new Set(['networkDescription']))).toMatchObject({
      networkDescription: 'invalidNetworkDescription',
    })
    const ok = networkSettingsValues(config({ description: 'x'.repeat(200) }))
    expect(networkSettingsErrors(ok, new Set(['networkDescription']))).toEqual({})
    expect(networkSettingsErrors(ok, new Set())).toEqual({})
  })

  it('agrees with the Host normalizer on the saved description', () => {
    const saved = String(networkSettingValue('networkDescription', '  macOS laptop with Xcode  '))
    expect(normalizeNetworkConfig(config({ description: saved })).config.description).toBe(saved)
    expect(normalizeNetworkConfig(config({ description: saved })).notes).toEqual([])
  })

  it('leaves dirty and over-long drafts to the Host normalizer', () => {
    const dirty = String(networkSettingValue('networkDescription', '  mac\nXcode\u202e  '))
    expect(dirty).toBe('mac\nXcode\u202e')
    expect(normalizeNetworkConfig(config({ description: dirty })).config.description).toBe('mac Xcode')
    const long = String(networkSettingValue('networkDescription', 'x'.repeat(400)))
    expect(long).toHaveLength(400)
    expect(normalizeNetworkConfig(config({ description: long })).config.description).toHaveLength(200)
  })
})
