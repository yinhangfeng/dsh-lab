import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  PROXY_BINARY_TOTAL_MAX_BYTES,
  PROXY_CONTENT_BLOCKS_MAX,
  PROXY_FILE_MAX_BYTES,
  PROXY_IMAGE_MAX_BYTES,
  PROXY_IMAGES_MAX,
  PROXY_RESULT_MAX_BYTES,
  canonicalBase64Bytes,
  isJsonValue,
  isNetworkImageMediaType,
  jsonByteLength,
  validAttachmentName,
} from './proxy-policy.js'
import type {
  NetworkImageAttachmentRef,
  NetworkImageMediaType,
  NodeToolCallErrorCode,
  NodeToolContentPart,
  NodeToolExecutionOutcome,
  NodeToolResolvedContentPart,
  NodeToolResolvedOutcome,
} from './types.js'

type ImageAttachmentRef = Extract<ContentBlock, { type: 'image' }>['attachment']
type FileAttachmentRef = Extract<ContentBlock, { type: 'file' }>['attachment']

export type ToolResultContentErrorCode = Extract<
  NodeToolCallErrorCode,
  'cancelled' | 'unavailable' | 'result-too-large' | 'result-unsupported'
>

/** Stable failure raised while converting a tool result to or from wire content blocks. */
export class ToolResultContentError extends Error {
  constructor(
    readonly code: ToolResultContentErrorCode,
    message: string = code,
  ) {
    super(message)
  }
}

interface AttachmentStoreFace {
  readImage?: (ref: ImageAttachmentRef, signal?: AbortSignal) => Promise<{ ref?: ImageAttachmentRef; data?: unknown }>
  readFileStream?: (ref: FileAttachmentRef, signal?: AbortSignal) => AsyncIterable<unknown>
  saveImages?: (
    inputs: readonly { data: Uint8Array; mediaType: NetworkImageMediaType; name?: string }[],
  ) => Promise<readonly unknown[]>
  saveFile?: (input: { data: Uint8Array; name?: string }) => Promise<unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function decodeBase64(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, 'base64'))
}

function service(ctx: unknown, name: string): unknown {
  if (typeof ctx !== 'object' || ctx === null) return undefined
  try {
    const holder = ctx as { get?: (name: string) => unknown; [key: string]: unknown }
    if (typeof holder.get === 'function') {
      const value = holder.get.call(ctx, name)
      if (value !== undefined) return value
    }
    return holder[name]
  } catch {
    return undefined
  }
}

function attachmentStore(ctx: unknown): AttachmentStoreFace | undefined {
  const value = service(ctx, 'attachments')
  return typeof value === 'object' && value !== null ? (value as AttachmentStoreFace) : undefined
}

function cancelled(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function failureCode(error: unknown, signal: AbortSignal | undefined): ToolResultContentErrorCode {
  if (cancelled(signal)) return 'cancelled'
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : ''
  if (code === 'ABORTED') return 'cancelled'
  if (/TOO_LARGE|TOO_BIG|TOO_MANY|EXCEEDS/i.test(code)) return 'result-too-large'
  return 'result-unsupported'
}

function metadataSize(
  value: unknown,
  text: string,
  parts: readonly NodeToolContentPart[] | undefined,
): number | undefined {
  return jsonByteLength({
    isError: false,
    value,
    text,
    ...(parts === undefined
      ? {}
      : { content: parts.map((part) => (part.type === 'text' ? part : { ...part, data: '' })) }),
  })
}

export interface EncodeRemoteToolOutcomeInput {
  ctx: unknown
  blocks: readonly unknown[]
  value: unknown
  signal?: AbortSignal
}

/**
 * Encode one local tools.execute result into the peer wire outcome.
 * Text-only results keep the legacy `{ value, text }` shape; image/file content is
 * read from the local attachment store, bounded, base64-encoded and kept in order.
 */
export async function encodeRemoteToolOutcome(input: EncodeRemoteToolOutcomeInput): Promise<NodeToolExecutionOutcome> {
  const { ctx, blocks, value, signal } = input
  if (cancelled(signal)) throw new ToolResultContentError('cancelled')
  if (!Array.isArray(blocks)) throw new ToolResultContentError('result-unsupported')
  if (blocks.length > PROXY_CONTENT_BLOCKS_MAX) throw new ToolResultContentError('result-too-large')
  if (!isJsonValue(value)) throw new ToolResultContentError('result-unsupported')

  const parts: NodeToolContentPart[] = []
  const textParts: string[] = []
  let hasBinary = false
  let imageCount = 0
  let binaryBytes = 0
  let store: AttachmentStoreFace | undefined
  const attachments = (): AttachmentStoreFace => {
    store ??= attachmentStore(ctx)
    if (store === undefined) throw new ToolResultContentError('result-unsupported')
    return store
  }

  for (const block of blocks) {
    if (cancelled(signal)) throw new ToolResultContentError('cancelled')
    if (!isRecord(block)) throw new ToolResultContentError('result-unsupported')
    if (block.type === 'text') {
      if (typeof block.text !== 'string') throw new ToolResultContentError('result-unsupported')
      textParts.push(block.text)
      parts.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type === 'image') {
      if (!isRecord(block.attachment)) throw new ToolResultContentError('result-unsupported')
      const ref = block.attachment as unknown as ImageAttachmentRef
      const reader = attachments()
      if (typeof reader.readImage !== 'function') throw new ToolResultContentError('result-unsupported')
      let stored: { ref?: ImageAttachmentRef; data?: unknown }
      try {
        stored = await reader.readImage(ref, signal)
      } catch (error) {
        throw new ToolResultContentError(failureCode(error, signal) === 'cancelled' ? 'cancelled' : 'unavailable')
      }
      if (cancelled(signal)) throw new ToolResultContentError('cancelled')
      const data = stored?.data
      if (!(data instanceof Uint8Array)) throw new ToolResultContentError('result-unsupported')
      const source = stored.ref ?? ref
      const mediaType = source.mediaType
      if (!isNetworkImageMediaType(mediaType)) throw new ToolResultContentError('result-unsupported')
      if (data.byteLength > PROXY_IMAGE_MAX_BYTES) throw new ToolResultContentError('result-too-large')
      imageCount += 1
      binaryBytes += data.byteLength
      if (imageCount > PROXY_IMAGES_MAX || binaryBytes > PROXY_BINARY_TOTAL_MAX_BYTES) {
        throw new ToolResultContentError('result-too-large')
      }
      const name = source.name
      if (name !== undefined && !validAttachmentName(name)) throw new ToolResultContentError('result-unsupported')
      hasBinary = true
      parts.push({
        type: 'image',
        mediaType,
        data: Buffer.from(data).toString('base64'),
        ...(name === undefined ? {} : { name }),
      })
      continue
    }
    if (block.type === 'file') {
      if (!isRecord(block.attachment)) throw new ToolResultContentError('result-unsupported')
      const ref = block.attachment as unknown as FileAttachmentRef
      if (!validAttachmentName(ref.name)) throw new ToolResultContentError('result-unsupported')
      const reader = attachments()
      if (typeof reader.readFileStream !== 'function') throw new ToolResultContentError('result-unsupported')
      const chunks: Uint8Array[] = []
      let size = 0
      try {
        for await (const chunk of reader.readFileStream(ref, signal)) {
          if (cancelled(signal)) throw new ToolResultContentError('cancelled')
          if (!(chunk instanceof Uint8Array)) throw new ToolResultContentError('result-unsupported')
          size += chunk.byteLength
          if (size > PROXY_FILE_MAX_BYTES || binaryBytes + size > PROXY_BINARY_TOTAL_MAX_BYTES) {
            throw new ToolResultContentError('result-too-large')
          }
          chunks.push(chunk)
        }
      } catch (error) {
        if (error instanceof ToolResultContentError) throw error
        throw new ToolResultContentError(failureCode(error, signal) === 'cancelled' ? 'cancelled' : 'unavailable')
      }
      if (cancelled(signal)) throw new ToolResultContentError('cancelled')
      binaryBytes += size
      hasBinary = true
      parts.push({ type: 'file', data: Buffer.concat(chunks).toString('base64'), name: ref.name })
      continue
    }
    throw new ToolResultContentError('result-unsupported')
  }

  const text = textParts.join('\n')
  const content = hasBinary ? parts : undefined
  const size = metadataSize(value, text, content)
  if (size === undefined || size > PROXY_RESULT_MAX_BYTES) throw new ToolResultContentError('result-too-large')
  return content === undefined ? { isError: false, value, text } : { isError: false, value, text, content }
}

export interface AdmitRemoteToolOutcomeInput {
  ctx: unknown
  outcome: NodeToolExecutionOutcome
  signal?: AbortSignal
}

/**
 * Admit wire image/file content into this node's attachment store and replace base64 with
 * local durable references. Never reuses the remote node's attachment identifiers.
 */
export async function admitRemoteToolOutcome(input: AdmitRemoteToolOutcomeInput): Promise<NodeToolResolvedOutcome> {
  const { ctx, outcome, signal } = input
  if (outcome.isError) return outcome
  if (outcome.content === undefined) return { isError: false, value: outcome.value, text: outcome.text }
  if (cancelled(signal)) throw new ToolResultContentError('cancelled')

  const hasBinary = outcome.content.some((part) => part.type !== 'text')
  const content: NodeToolResolvedContentPart[] = []
  if (!hasBinary) {
    for (const part of outcome.content) {
      if (part.type !== 'text') throw new ToolResultContentError('result-unsupported')
      content.push({ type: 'text', text: part.text })
    }
    return { isError: false, value: outcome.value, text: outcome.text, content }
  }

  const store = attachmentStore(ctx)
  if (store === undefined) throw new ToolResultContentError('result-unsupported')

  const wireParts = outcome.content
  let binaryBytes = 0
  const imageParts = wireParts.filter(
    (part): part is Extract<NodeToolContentPart, { type: 'image' }> => part.type === 'image',
  )
  const imageRefs: unknown[] = []
  if (imageParts.length > 0) {
    if (typeof store.saveImages !== 'function') throw new ToolResultContentError('result-unsupported')
    if (imageParts.length > PROXY_IMAGES_MAX) throw new ToolResultContentError('result-too-large')
    const inputs = imageParts.map((part) => {
      if (!isNetworkImageMediaType(part.mediaType)) throw new ToolResultContentError('result-unsupported')
      if (part.name !== undefined && !validAttachmentName(part.name)) {
        throw new ToolResultContentError('result-unsupported')
      }
      const bytes = canonicalBase64Bytes(part.data)
      if (bytes === undefined) throw new ToolResultContentError('result-unsupported')
      if (bytes > PROXY_IMAGE_MAX_BYTES) throw new ToolResultContentError('result-too-large')
      binaryBytes += bytes
      if (binaryBytes > PROXY_BINARY_TOTAL_MAX_BYTES) throw new ToolResultContentError('result-too-large')
      return {
        data: decodeBase64(part.data),
        mediaType: part.mediaType,
        ...(part.name === undefined ? {} : { name: part.name }),
      }
    })
    try {
      const saved = await store.saveImages(inputs)
      if (!Array.isArray(saved) || saved.length !== imageParts.length) {
        throw new ToolResultContentError('result-unsupported')
      }
      imageRefs.push(...saved)
    } catch (error) {
      if (error instanceof ToolResultContentError) throw error
      throw new ToolResultContentError(failureCode(error, signal))
    }
  }

  const fileParts = wireParts.filter(
    (part): part is Extract<NodeToolContentPart, { type: 'file' }> => part.type === 'file',
  )
  const fileRefs: unknown[] = []
  if (fileParts.length > 0) {
    if (typeof store.saveFile !== 'function') throw new ToolResultContentError('result-unsupported')
    for (const part of fileParts) {
      if (cancelled(signal)) throw new ToolResultContentError('cancelled')
      if (!validAttachmentName(part.name)) throw new ToolResultContentError('result-unsupported')
      const bytes = canonicalBase64Bytes(part.data)
      if (bytes === undefined) throw new ToolResultContentError('result-unsupported')
      if (bytes > PROXY_FILE_MAX_BYTES) throw new ToolResultContentError('result-too-large')
      binaryBytes += bytes
      if (binaryBytes > PROXY_BINARY_TOTAL_MAX_BYTES) throw new ToolResultContentError('result-too-large')
      try {
        fileRefs.push(await store.saveFile({ data: decodeBase64(part.data), name: part.name }))
      } catch (error) {
        throw new ToolResultContentError(failureCode(error, signal))
      }
    }
  }

  let imageIndex = 0
  let fileIndex = 0
  for (const part of wireParts) {
    if (part.type === 'text') {
      content.push({ type: 'text', text: part.text })
    } else if (part.type === 'image') {
      content.push({ type: 'image', attachment: imageRefs[imageIndex++] as NetworkImageAttachmentRef })
    } else {
      content.push({
        type: 'file',
        attachment: fileRefs[fileIndex++] as Extract<NodeToolResolvedContentPart, { type: 'file' }>['attachment'],
      })
    }
  }
  return { isError: false, value: outcome.value, text: outcome.text, content }
}
