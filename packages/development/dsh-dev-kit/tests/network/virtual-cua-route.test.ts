import { describe, expect, it } from 'vitest'
import {
  DEVKIT_CUA_MODEL,
  DEVKIT_CUA_PROVIDER,
  DEVKIT_CUA_SCREENSHOT_LONG_EDGE,
  DEVKIT_CUA_SCREENSHOT_MAX_BYTES,
  VirtualCuaRouteAdapter,
} from '../../src/network/virtual-cua-route.js'

describe('VirtualCuaRouteAdapter', () => {
  it('exposes hidden image-capable metadata and a fixed screenshot target without model calls', async () => {
    const adapter = new VirtualCuaRouteAdapter()
    expect(adapter.providerInfo(DEVKIT_CUA_PROVIDER)).toEqual({
      id: DEVKIT_CUA_PROVIDER,
      name: 'DevKit Remote CUA',
    })
    await expect(adapter.listModels()).resolves.toEqual([])
    await expect(adapter.resolveModel(DEVKIT_CUA_PROVIDER, DEVKIT_CUA_MODEL)).resolves.toEqual({
      provider: DEVKIT_CUA_PROVIDER,
      id: DEVKIT_CUA_MODEL,
      name: 'DevKit Remote CUA screenshot target',
      inputModalities: ['image'],
    })
    expect(adapter.imageRequestTarget(DEVKIT_CUA_PROVIDER, DEVKIT_CUA_MODEL, { width: 1000, height: 500 })).toEqual({
      width: 1000,
      height: 500,
      maxImageBytes: DEVKIT_CUA_SCREENSHOT_MAX_BYTES,
      imageTargetBytes: DEVKIT_CUA_SCREENSHOT_MAX_BYTES,
    })
    expect(adapter.imageRequestTarget(DEVKIT_CUA_PROVIDER, DEVKIT_CUA_MODEL, { width: 4096, height: 2048 })).toEqual({
      width: DEVKIT_CUA_SCREENSHOT_LONG_EDGE,
      height: DEVKIT_CUA_SCREENSHOT_LONG_EDGE / 2,
      maxImageBytes: DEVKIT_CUA_SCREENSHOT_MAX_BYTES,
      imageTargetBytes: DEVKIT_CUA_SCREENSHOT_MAX_BYTES,
    })
    expect(adapter.imageRequestTarget(DEVKIT_CUA_PROVIDER, DEVKIT_CUA_MODEL, { width: 2048, height: 4096 })).toEqual({
      width: DEVKIT_CUA_SCREENSHOT_LONG_EDGE / 2,
      height: DEVKIT_CUA_SCREENSHOT_LONG_EDGE,
      maxImageBytes: DEVKIT_CUA_SCREENSHOT_MAX_BYTES,
      imageTargetBytes: DEVKIT_CUA_SCREENSHOT_MAX_BYTES,
    })
    await expect(
      (async () => {
        for await (const chunk of adapter.stream()) void chunk
      })(),
    ).rejects.toThrow(/must not execute a model request/)
  })
})
