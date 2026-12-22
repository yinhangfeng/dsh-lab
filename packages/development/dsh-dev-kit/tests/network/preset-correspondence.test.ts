import { describe, expect, it } from 'vitest'
import {
  matchPreset,
  parseNetworkPresetAds,
  presetDefinitionDigest,
  presetStatusAllowsScopedTools,
  readLocalPresetAds,
  type LocalPresetRegistryFace,
} from '../../src/network/preset-correspondence.js'
import { parsePeerPresence } from '../../src/network/protocol.js'
import { generateIdentity } from '../../src/network/crypto.js'

const DIGEST_A = 'a'.repeat(64)
const DIGEST_B = 'b'.repeat(64)

describe('network preset correspondence', () => {
  it('sanitizes peer preset advertisements and drops malformed rows individually', () => {
    expect(parseNetworkPresetAds('nope')).toEqual([])
    const parsed = parseNetworkPresetAds([
      {
        id: 'standard',
        name: 'Standard\nMode',
        isDefault: true,
        definitionDigest: DIGEST_A,
      },
      { id: 'ptc', isDefault: false, broken: 'missing module' },
      { id: 'standard', name: 'duplicate' },
      { id: '', isDefault: true },
      { id: ' bad id ', isDefault: true },
      { id: 'bad\u0000id', isDefault: true },
      { id: 'bad-digest', definitionDigest: 'XYZ' },
      null,
      ['array'],
    ])
    expect(parsed).toEqual([
      { id: 'standard', name: 'Standard Mode', isDefault: true, definitionDigest: DIGEST_A },
      { id: 'ptc', isDefault: false, broken: 'missing module' },
      { id: 'bad-digest', isDefault: false },
    ])
    expect(parseNetworkPresetAds(Array.from({ length: 80 }, (_, index) => ({ id: `p${index}` })))).toHaveLength(64)
  })

  it('computes a deterministic definition digest from module composition only', () => {
    const rows = [
      { entryId: 'one', moduleName: 'agent-loop', enabled: true, condition: null, fiberState: 'active' },
      { entryId: 'two', moduleName: 'cua', enabled: false, condition: { platform: 'darwin' }, fiberState: 'disposed' },
    ]
    const digest = presetDefinitionDigest('standard', rows)
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    expect(
      presetDefinitionDigest(
        'standard',
        rows.map((row) => ({ ...row, entryId: `other-${row.entryId}` })),
      ),
    ).toBe(digest)
    expect(presetDefinitionDigest('other', rows)).not.toBe(digest)
    expect(presetDefinitionDigest('standard', [...rows].reverse())).not.toBe(digest)
    expect(presetDefinitionDigest('standard', [{ ...rows[0], enabled: false }, rows[1]!])).not.toBe(digest)
    expect(presetDefinitionDigest('standard', [rows[0]!, { ...rows[1], fiberState: 'active' }])).not.toBe(digest)
  })

  it('reads local preset ads from composition inventory with digest and broken markers', async () => {
    const registry: LocalPresetRegistryFace = {
      compositionInventory: async () => [
        {
          id: 'standard',
          name: 'Standard',
          isDefault: true,
          rows: [{ moduleName: 'cua', enabled: true, condition: null, fiberState: 'active' }],
        },
        { id: 'ptc', name: 'PTC', isDefault: false, broken: 'plugin failed', rows: [{ moduleName: 'ptc' }] },
        { id: ' ', isDefault: false },
        { id: 'standard', isDefault: false },
      ],
    }
    const ads = await readLocalPresetAds(registry)
    expect(ads).toHaveLength(2)
    expect(ads[0]).toMatchObject({ id: 'standard', name: 'Standard', isDefault: true })
    expect(ads[0]!.definitionDigest).toBe(
      presetDefinitionDigest('standard', [{ moduleName: 'cua', enabled: true, condition: null, fiberState: 'active' }]),
    )
    expect(ads[1]).toEqual({ id: 'ptc', name: 'PTC', isDefault: false, broken: 'plugin failed' })

    expect(
      await readLocalPresetAds({
        remoteExportList: async () => ({
          presets: [{ id: 'solo', name: 'Solo', isDefault: true, definitionDigest: DIGEST_A }],
        }),
      }),
    ).toEqual([{ id: 'solo', name: 'Solo', isDefault: true, definitionDigest: DIGEST_A }])
    expect(
      await readLocalPresetAds({
        compositionInventory: async () => {
          throw new Error('not ready')
        },
      }),
    ).toEqual([])
    expect(await readLocalPresetAds(undefined)).toEqual([])
  })

  it('classifies preset matches and only allows scoped tools for matched or drifted presets', () => {
    expect(matchPreset(null, [])).toEqual({ status: 'none', localPresetId: null })
    expect(matchPreset({ id: 'standard', definitionDigest: DIGEST_A }, [])).toEqual({
      status: 'missing',
      localPresetId: 'standard',
      localDigest: DIGEST_A,
    })
    const remoteAds = [
      { id: 'standard', isDefault: true, definitionDigest: DIGEST_A },
      { id: 'drifted', isDefault: false, definitionDigest: DIGEST_A },
      { id: 'broken', isDefault: false, broken: 'failed', definitionDigest: DIGEST_A },
      { id: 'nodigest', isDefault: false },
    ]
    expect(matchPreset({ id: 'standard', definitionDigest: DIGEST_A }, remoteAds)).toEqual({
      status: 'matched',
      localPresetId: 'standard',
      localDigest: DIGEST_A,
      remotePresetId: 'standard',
      remoteDigest: DIGEST_A,
    })
    expect(matchPreset({ id: 'drifted', definitionDigest: DIGEST_B }, remoteAds)).toEqual({
      status: 'drifted',
      localPresetId: 'drifted',
      localDigest: DIGEST_B,
      remotePresetId: 'drifted',
      remoteDigest: DIGEST_A,
      warning: 'preset-drift',
    })
    expect(matchPreset({ id: 'broken', definitionDigest: DIGEST_A }, remoteAds)).toMatchObject({
      status: 'broken',
      remotePresetId: 'broken',
      remoteDigest: DIGEST_A,
    })
    expect(matchPreset({ id: 'nodigest', definitionDigest: DIGEST_B }, remoteAds)).toEqual({
      status: 'matched',
      localPresetId: 'nodigest',
      localDigest: DIGEST_B,
      remotePresetId: 'nodigest',
    })
    expect(presetStatusAllowsScopedTools('matched')).toBe(true)
    expect(presetStatusAllowsScopedTools('drifted')).toBe(true)
    for (const status of ['missing', 'broken', 'none'] as const) {
      expect(presetStatusAllowsScopedTools(status)).toBe(false)
    }
  })

  it('parses preset advertisements from peer presence defensively', () => {
    const identity = generateIdentity()
    const base = {
      nodeId: identity.nodeId,
      displayName: 'Mac',
      publicKeyHex: identity.publicKeyHex,
      protocolVersion: 11,
      pluginVersion: '0.4.4',
      capabilities: ['presets'],
      workspaces: [],
      endpoints: { udp4: null, udp6: null, lan: [] },
      natType: 'unknown',
      updatedAt: 1,
    }
    expect(parsePeerPresence(base)).toMatchObject({ presets: [] })
    expect(
      parsePeerPresence({
        ...base,
        presets: [
          { id: 'standard', name: 'Standard', isDefault: true, definitionDigest: DIGEST_A },
          { id: 'bad\u0000', isDefault: true },
          'invalid',
        ],
      }),
    ).toMatchObject({
      presets: [{ id: 'standard', name: 'Standard', isDefault: true, definitionDigest: DIGEST_A }],
    })
    expect(parsePeerPresence({ ...base, presets: 'bad' })).toMatchObject({ presets: [] })
  })
})
