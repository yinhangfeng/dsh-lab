import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  PROXY_BINARY_TOTAL_MAX_BYTES,
  PROXY_FILE_MAX_BYTES,
  PROXY_IMAGE_MAX_BYTES,
  PROXY_IMAGES_MAX,
  PROXY_RESULT_MAX_BYTES,
  parseNodeToolExecutionOutcome,
} from '../../src/network/proxy-policy.js'
import {
  admitRemoteToolOutcome,
  prepareRemoteToolOutcome,
  ToolResultContentError,
} from '../../src/network/tool-result-wire.js'
import type { NetworkBinaryMeta, NodeToolContentPart } from '../../src/network/types.js'

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function imageRef(overrides: Record<string, unknown> = {}) {
  return {
    attachmentId: 'remote-image',
    mediaType: 'image/png',
    bytes: 3,
    width: 1,
    height: 1,
    name: 'shot.png',
    ...overrides,
  }
}

function fileRef(overrides: Record<string, unknown> = {}) {
  return {
    attachmentId: 'remote-file',
    name: 'report.txt',
    bytes: 4,
    ...overrides,
  }
}

function attachmentStore(options: { imageData?: Uint8Array; fileChunks?: Uint8Array[] } = {}) {
  const imageData = options.imageData ?? new Uint8Array([1, 2, 3])
  const fileChunks = options.fileChunks ?? [new Uint8Array([4, 5]), new Uint8Array([6, 7])]
  const store = {
    readImage: vi.fn(async (ref: { name?: string; mediaType?: string }) => ({ ref, data: imageData })),
    readFileStream: vi.fn(async function* () {
      for (const chunk of fileChunks) yield chunk
    }),
    saveImages: vi.fn(
      async (inputs: readonly { data: Uint8Array; mediaType: string; name?: string }[]): Promise<unknown[]> =>
        inputs.map((input, index) => ({
          attachmentId: `local-image-${String(index)}`,
          mediaType: input.mediaType,
          bytes: input.data.byteLength,
          width: 10,
          height: 10,
          ...(input.name === undefined ? {} : { name: input.name }),
        })),
    ),
    saveFile: vi.fn(async (input: { data: Uint8Array; name?: string }) => ({
      attachmentId: 'local-file',
      name: input.name ?? 'file',
      bytes: input.data.byteLength,
    })),
  }
  return store
}

function ctx(store: ReturnType<typeof attachmentStore> | undefined) {
  return {
    get: (name: string) => (name === 'attachments' ? store : undefined),
  }
}

function wireOutcome(
  content: NodeToolContentPart[],
  binary: NetworkBinaryMeta[],
  blobs: Uint8Array[],
  value: unknown = null,
  text = 'captured',
) {
  return {
    outcome: { isError: false as const, value, text, content },
    binary,
    blobs,
  }
}

describe('remote tool result wire conversion', () => {
  it('keeps text-only outcomes in the legacy shape', async () => {
    await expect(
      prepareRemoteToolOutcome({
        ctx: ctx(undefined),
        blocks: [
          { type: 'text', text: 'line one' },
          { type: 'text', text: 'line two' },
        ],
        value: { ok: true },
      }),
    ).resolves.toEqual({
      outcome: { isError: false, value: { ok: true }, text: 'line one\nline two' },
      binary: [],
      blobs: [],
    })
  })

  it('prepares ordered text, image and file blocks as raw blobs with sha256 metadata', async () => {
    const store = attachmentStore()
    const prepared = await prepareRemoteToolOutcome({
      ctx: ctx(store),
      blocks: [
        { type: 'text', text: 'before' },
        { type: 'image', attachment: imageRef() },
        { type: 'file', attachment: fileRef() },
        { type: 'text', text: 'after' },
      ],
      value: { ok: true },
    })
    expect(prepared).toEqual({
      outcome: {
        isError: false,
        value: { ok: true },
        text: 'before\nafter',
        content: [
          { type: 'text', text: 'before' },
          { type: 'image', mediaType: 'image/png', blobIndex: 0, name: 'shot.png' },
          { type: 'file', name: 'report.txt', blobIndex: 1 },
          { type: 'text', text: 'after' },
        ],
      },
      binary: [
        { bytes: 3, sha256: sha256(new Uint8Array([1, 2, 3])) },
        { bytes: 4, sha256: sha256(new Uint8Array([4, 5, 6, 7])) },
      ],
      blobs: [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6, 7])],
    })
    expect(JSON.stringify(prepared.outcome)).not.toContain('AQID')
    expect(JSON.stringify(prepared.outcome)).not.toContain('BAUGBw')
    expect(store.readImage).toHaveBeenCalledWith(imageRef(), undefined)
    expect(store.readFileStream).toHaveBeenCalledWith(fileRef(), undefined)
  })

  it('projects attachment payload fields out of wire values before metadata sizing', async () => {
    const store = attachmentStore()
    const attachment = imageRef({ attachmentId: 'shot-attachment' })
    const prepared = await prepareRemoteToolOutcome({
      ctx: ctx(store),
      blocks: [
        { type: 'text', text: '{"windowId":"window-1"}' },
        { type: 'image', attachment },
      ],
      value: {
        windowId: 'window-1',
        mimeType: 'image/png',
        data: 'A'.repeat(PROXY_RESULT_MAX_BYTES + 1024),
        attachment,
        nested: { keep: true },
      },
    })
    expect(prepared.outcome).toEqual({
      isError: false,
      value: {
        windowId: 'window-1',
        mimeType: 'image/png',
        nested: { keep: true },
      },
      text: '{"windowId":"window-1"}',
      content: [
        { type: 'text', text: '{"windowId":"window-1"}' },
        { type: 'image', mediaType: 'image/png', blobIndex: 0, name: 'shot.png' },
      ],
    })
    expect(prepared.blobs).toEqual([new Uint8Array([1, 2, 3])])

    const unrelated = await prepareRemoteToolOutcome({
      ctx: ctx(store),
      blocks: [],
      value: { data: 'keep', attachment: { attachmentId: 'other' } },
    })
    expect(unrelated).toEqual({
      outcome: {
        isError: false,
        value: { data: 'keep', attachment: { attachmentId: 'other' } },
        text: '',
      },
      binary: [],
      blobs: [],
    })
  })

  it('rejects unsupported blocks, missing attachment stores and oversized content', async () => {
    await expect(
      prepareRemoteToolOutcome({
        ctx: ctx(attachmentStore()),
        blocks: [{ type: 'image', source: { data: 'AQID' } }],
        value: null,
      }),
    ).rejects.toMatchObject({ code: 'result-unsupported' })
    await expect(
      prepareRemoteToolOutcome({
        ctx: ctx(undefined),
        blocks: [{ type: 'image', attachment: imageRef() }],
        value: null,
      }),
    ).rejects.toMatchObject({ code: 'result-unsupported' })
    await expect(
      prepareRemoteToolOutcome({
        ctx: ctx(attachmentStore({ imageData: new Uint8Array(PROXY_IMAGE_MAX_BYTES + 1) })),
        blocks: [{ type: 'image', attachment: imageRef() }],
        value: null,
      }),
    ).rejects.toMatchObject({ code: 'result-too-large' })
    await expect(
      prepareRemoteToolOutcome({
        ctx: ctx(attachmentStore({ fileChunks: [new Uint8Array(PROXY_FILE_MAX_BYTES + 1)] })),
        blocks: [{ type: 'file', attachment: fileRef() }],
        value: null,
      }),
    ).rejects.toMatchObject({ code: 'result-too-large' })
  })

  it('admits remote images and files into the caller attachment store with local references', async () => {
    const remote = attachmentStore()
    const prepared = await prepareRemoteToolOutcome({
      ctx: ctx(remote),
      blocks: [
        { type: 'text', text: 'result' },
        { type: 'image', attachment: imageRef() },
        { type: 'file', attachment: fileRef() },
      ],
      value: { ok: true },
    })
    const local = attachmentStore()
    const resolved = await admitRemoteToolOutcome({
      ctx: ctx(local),
      outcome: prepared.outcome,
      binary: prepared.binary,
      blobs: prepared.blobs,
    })
    expect(resolved).toEqual({
      isError: false,
      value: { ok: true },
      text: 'result',
      content: [
        { type: 'text', text: 'result' },
        {
          type: 'image',
          attachment: {
            attachmentId: 'local-image-0',
            mediaType: 'image/png',
            bytes: 3,
            width: 10,
            height: 10,
            name: 'shot.png',
          },
        },
        {
          type: 'file',
          attachment: { attachmentId: 'local-file', name: 'report.txt', bytes: 4 },
        },
      ],
    })
    expect(local.saveImages).toHaveBeenCalledWith([
      { data: new Uint8Array([1, 2, 3]), mediaType: 'image/png', name: 'shot.png' },
    ])
    expect(local.saveFile).toHaveBeenCalledWith({
      data: new Uint8Array([4, 5, 6, 7]),
      name: 'report.txt',
    })
    expect(JSON.stringify(resolved)).not.toContain('remote-image')
    expect(JSON.stringify(resolved)).not.toContain('AQID')
  })

  it('validates metadata, hashes and descriptors before writing any caller attachments', async () => {
    const store = attachmentStore()
    const blobs = [new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])]
    const binary = [
      { bytes: 3, sha256: sha256(blobs[0]!) },
      { bytes: 3, sha256: sha256(blobs[1]!) },
    ]
    const image: NodeToolContentPart = {
      type: 'image',
      mediaType: 'image/png',
      blobIndex: 0,
      name: 'shot.png',
    }

    await expect(
      admitRemoteToolOutcome({
        ctx: ctx(store),
        ...wireOutcome(
          [{ type: 'text', text: 'captured' }, image, { type: 'file', name: '../report.txt', blobIndex: 1 }],
          binary,
          blobs,
        ),
      }),
    ).rejects.toMatchObject({ code: 'result-unsupported' })
    expect(store.saveImages).not.toHaveBeenCalled()
    expect(store.saveFile).not.toHaveBeenCalled()

    await expect(
      admitRemoteToolOutcome({
        ctx: ctx(store),
        ...wireOutcome(
          [image, { type: 'file', name: 'report.txt', blobIndex: 1 }],
          [{ ...binary[0]!, sha256: 'f'.repeat(64) }, binary[1]!],
          blobs,
        ),
      }),
    ).rejects.toMatchObject({ code: 'result-unsupported' })
    expect(store.saveImages).not.toHaveBeenCalled()

    await expect(
      admitRemoteToolOutcome({
        ctx: ctx(store),
        ...wireOutcome([image], binary, [blobs[0]!]),
      }),
    ).rejects.toMatchObject({ code: 'result-unsupported' })
    expect(store.saveImages).not.toHaveBeenCalled()

    const many = Array.from({ length: PROXY_IMAGES_MAX + 1 }, (_, index) => ({
      type: 'image' as const,
      mediaType: 'image/png' as const,
      blobIndex: index,
    }))
    const tinyBlobs = many.map(() => new Uint8Array([1]))
    await expect(
      admitRemoteToolOutcome({
        ctx: ctx(store),
        ...wireOutcome(
          many,
          tinyBlobs.map((blob) => ({ bytes: blob.byteLength, sha256: sha256(blob) })),
          tinyBlobs,
        ),
      }),
    ).rejects.toMatchObject({ code: 'result-too-large' })
    expect(store.saveImages).not.toHaveBeenCalled()
  })

  it('fails closed when the caller cannot admit binary content', async () => {
    const prepared = await prepareRemoteToolOutcome({
      ctx: ctx(attachmentStore()),
      blocks: [{ type: 'image', attachment: imageRef() }],
      value: null,
    })
    const input = { outcome: prepared.outcome, binary: prepared.binary, blobs: prepared.blobs }
    await expect(admitRemoteToolOutcome({ ctx: ctx(undefined), ...input })).rejects.toMatchObject({
      code: 'result-unsupported',
    })
    const failing = attachmentStore()
    failing.saveImages.mockRejectedValue(Object.assign(new Error('too large'), { code: 'IMAGE_TOO_LARGE' }))
    await expect(admitRemoteToolOutcome({ ctx: ctx(failing), ...input })).rejects.toMatchObject({
      code: 'result-too-large',
    })
    await expect(admitRemoteToolOutcome({ ctx: ctx(failing), ...input })).rejects.toBeInstanceOf(ToolResultContentError)
  })

  it('rejects legacy base64 content and malformed outcome shapes', () => {
    expect(parseNodeToolExecutionOutcome(null)).toBeUndefined()
    expect(parseNodeToolExecutionOutcome({ isError: 'no' })).toBeUndefined()
    expect(parseNodeToolExecutionOutcome({ isError: false, text: 'missing value' })).toBeUndefined()
    expect(parseNodeToolExecutionOutcome({ isError: false, value: null })).toBeUndefined()
    expect(parseNodeToolExecutionOutcome({ isError: false, value: Number.NaN, text: '' })).toBeUndefined()
    expect(parseNodeToolExecutionOutcome({ isError: true, error: null })).toBeUndefined()
    expect(parseNodeToolExecutionOutcome({ isError: true, error: { code: '', message: 'x' } })).toBeUndefined()
    expect(
      parseNodeToolExecutionOutcome({ isError: true, error: { code: 'E_BAD', message: 'x'.repeat(501) } }),
    ).toBeUndefined()
    expect(
      parseNodeToolExecutionOutcome({ isError: false, value: null, text: 'x'.repeat(PROXY_RESULT_MAX_BYTES + 1) }),
    ).toBeUndefined()
    expect(
      parseNodeToolExecutionOutcome(
        {
          isError: false,
          value: null,
          text: '',
          content: [{ type: 'image', mediaType: 'image/png', data: 'AQID' }],
        },
        [{ bytes: 3, sha256: sha256(new Uint8Array([1, 2, 3])) }],
      ),
    ).toBeUndefined()
  })

  it('keeps the parser-side binary bounds exported', () => {
    expect(PROXY_IMAGES_MAX).toBeGreaterThan(0)
    expect(PROXY_BINARY_TOTAL_MAX_BYTES).toBeGreaterThan(PROXY_FILE_MAX_BYTES)
  })
})
