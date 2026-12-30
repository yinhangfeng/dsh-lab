import { LlmAdapter, type LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'

/** Virtual LLM route used only to resolve CUA screenshot metadata; it never runs a model request. */
export const DEVKIT_CUA_PROVIDER = 'devkit-cua-virtual'
export const DEVKIT_CUA_MODEL = 'screenshot-target'
export const DEVKIT_CUA_SCREENSHOT_LONG_EDGE = 2048
export const DEVKIT_CUA_SCREENSHOT_MAX_BYTES = 2 * 1024 * 1024

function longEdgeDimensions(width: number, height: number, longEdge: number): { width: number; height: number } {
  if (longEdge >= Math.max(width, height)) return { width, height }
  return width >= height
    ? { width: longEdge, height: Math.max(1, Math.round((longEdge * height) / width)) }
    : { width: Math.max(1, Math.round((longEdge * width) / height)), height: longEdge }
}

/**
 * Minimal LlmAdapter for dev-kit's temporary remote-execution Agents.
 *
 * CUA's screenshot store resolves metadata and a request-image target from the temporary
 * Agent's route when no explicit screenshot target is configured. This adapter satisfies
 * that metadata contract without any model I/O; the temporary Agent never starts a turn.
 */
export class VirtualCuaRouteAdapter extends LlmAdapter {
  providerInfo(provider: string) {
    return { id: provider, name: 'DevKit Remote CUA' }
  }

  listModels() {
    return Promise.resolve([])
  }

  async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return {
      provider,
      id: model,
      name: 'DevKit Remote CUA screenshot target',
      inputModalities: ['image'],
    }
  }

  imageRequestTarget(_provider: string, _model: string, image: { readonly width: number; readonly height: number }) {
    const dimensions = longEdgeDimensions(image.width, image.height, DEVKIT_CUA_SCREENSHOT_LONG_EDGE)
    return {
      ...dimensions,
      maxImageBytes: DEVKIT_CUA_SCREENSHOT_MAX_BYTES,
      imageTargetBytes: DEVKIT_CUA_SCREENSHOT_MAX_BYTES,
    }
  }

  // eslint-disable-next-line require-yield -- this virtual route only rejects, it never yields.
  async *stream(): AsyncIterable<never> {
    throw new Error('DevKit virtual CUA route must not execute a model request')
  }
}
