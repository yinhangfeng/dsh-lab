import { createHash } from 'node:crypto'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  PROXY_BINARY_BLOBS_MAX,
  PROXY_BINARY_TOTAL_MAX_BYTES,
  PROXY_CONTENT_BLOCKS_MAX,
  PROXY_FILE_MAX_BYTES,
  PROXY_IMAGE_MAX_BYTES,
  PROXY_IMAGES_MAX,
  PROXY_RESULT_MAX_BYTES,
  isJsonValue,
  isNetworkImageMediaType,
  jsonByteLength,
  parseNetworkBinaryMetas,
  validAttachmentName,
} from './proxy-policy.js'
import type {
  NetworkBinaryMeta,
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
  /** Optional compensation hooks used to roll back a partially persisted admission. */
  deleteImages?: (refs: readonly unknown[]) => Promise<void> | void
  deleteFile?: (ref: unknown) => Promise<void> | void
}

/** One prepared RPC outcome: JSON metadata plus raw binary blobs in content order. */
export interface PreparedRemoteToolOutcome {
  outcome: NodeToolExecutionOutcome
  binary: NetworkBinaryMeta[]
  blobs: Uint8Array[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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

function digestBytes(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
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
    ...(parts === undefined ? {} : { content: parts }),
  })
}

/** Recursively drop payload fields already carried as content blocks for an attached object. */
function projectRemoteValue(value: unknown, attachedIds: ReadonlySet<string>): unknown {
  if (attachedIds.size === 0) return value
  if (Array.isArray(value)) return value.map((item) => projectRemoteValue(item, attachedIds))
  if (!isRecord(value)) return value
  const attachment = isRecord(value.attachment) ? value.attachment : undefined
  const attachmentId =
    typeof attachment?.attachmentId === 'string'
      ? attachment.attachmentId
      : typeof value.attachmentId === 'string'
        ? value.attachmentId
        : undefined
  const carriesAttachment = attachmentId !== undefined && attachedIds.has(attachmentId)
  const projected: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (carriesAttachment && (key === 'data' || key === 'attachment' || key === 'attachmentId')) continue
    projected[key] = projectRemoteValue(item, attachedIds)
  }
  return projected
}

export interface PrepareRemoteToolOutcomeInput {
  ctx: unknown
  blocks: readonly unknown[]
  value: unknown
  signal?: AbortSignal
}

/**
 * Prepare one local tools.execute result as metadata plus raw binary blobs.
 * Image/file content is read from the local attachment store, bounded and hashed with SHA-256.
 * Wire content parts reference blobs by index; no base64 is ever produced.
 * Raw binary payloads embedded in `value` for attachments already carried as content
 * blocks are projected out before sizing metadata.
 */
export async function prepareRemoteToolOutcome(
  input: PrepareRemoteToolOutcomeInput,
): Promise<PreparedRemoteToolOutcome> {
  const { ctx, blocks, value, signal } = input
  if (cancelled(signal)) throw new ToolResultContentError('cancelled')
  if (!Array.isArray(blocks)) throw new ToolResultContentError('result-unsupported')
  if (blocks.length > PROXY_CONTENT_BLOCKS_MAX) throw new ToolResultContentError('result-too-large')
  if (!isJsonValue(value)) throw new ToolResultContentError('result-unsupported')

  const parts: NodeToolContentPart[] = []
  const textParts: string[] = []
  const attachedIds = new Set<string>()
  const binary: NetworkBinaryMeta[] = []
  const blobs: Uint8Array[] = []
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
      if (typeof ref.attachmentId === 'string' && ref.attachmentId !== '') attachedIds.add(ref.attachmentId)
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
      if (data.byteLength === 0) throw new ToolResultContentError('result-unsupported')
      if (data.byteLength > PROXY_IMAGE_MAX_BYTES) throw new ToolResultContentError('result-too-large')
      imageCount += 1
      binaryBytes += data.byteLength
      if (
        imageCount > PROXY_IMAGES_MAX ||
        binaryBytes > PROXY_BINARY_TOTAL_MAX_BYTES ||
        binary.length >= PROXY_BINARY_BLOBS_MAX
      ) {
        throw new ToolResultContentError('result-too-large')
      }
      const name = source.name
      if (name !== undefined && !validAttachmentName(name)) throw new ToolResultContentError('result-unsupported')
      hasBinary = true
      const blobIndex = blobs.length
      const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      blobs.push(view)
      binary.push({ bytes: view.byteLength, sha256: digestBytes(view) })
      parts.push({
        type: 'image',
        mediaType,
        blobIndex,
        ...(name === undefined ? {} : { name }),
      })
      continue
    }
    if (block.type === 'file') {
      if (!isRecord(block.attachment)) throw new ToolResultContentError('result-unsupported')
      const ref = block.attachment as unknown as FileAttachmentRef
      if (typeof ref.attachmentId === 'string' && ref.attachmentId !== '') attachedIds.add(ref.attachmentId)
      if (!validAttachmentName(ref.name)) throw new ToolResultContentError('result-unsupported')
      const reader = attachments()
      if (typeof reader.readFileStream !== 'function') throw new ToolResultContentError('result-unsupported')
      const declaredBytes =
        typeof ref.bytes === 'number' && Number.isSafeInteger(ref.bytes) && ref.bytes >= 0 ? ref.bytes : undefined
      const preallocated =
        declaredBytes !== undefined &&
        declaredBytes > 0 &&
        declaredBytes <= PROXY_FILE_MAX_BYTES &&
        binaryBytes + declaredBytes <= PROXY_BINARY_TOTAL_MAX_BYTES
          ? Buffer.allocUnsafe(declaredBytes)
          : undefined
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
          if (preallocated !== undefined) {
            if (size > preallocated.length) throw new ToolResultContentError('result-unsupported')
            preallocated.set(chunk, size - chunk.byteLength)
          } else {
            chunks.push(chunk)
          }
        }
      } catch (error) {
        if (error instanceof ToolResultContentError) throw error
        throw new ToolResultContentError(failureCode(error, signal) === 'cancelled' ? 'cancelled' : 'unavailable')
      }
      if (cancelled(signal)) throw new ToolResultContentError('cancelled')
      if (binary.length >= PROXY_BINARY_BLOBS_MAX) throw new ToolResultContentError('result-too-large')
      if (size === 0 || (declaredBytes !== undefined && declaredBytes !== size)) {
        throw new ToolResultContentError('result-unsupported')
      }
      binaryBytes += size
      hasBinary = true
      const joined = preallocated ?? Buffer.concat(chunks, size)
      const view = new Uint8Array(joined.buffer, joined.byteOffset, joined.byteLength)
      const blobIndex = blobs.length
      blobs.push(view)
      binary.push({ bytes: view.byteLength, sha256: digestBytes(view) })
      parts.push({ type: 'file', name: ref.name, blobIndex })
      continue
    }
    throw new ToolResultContentError('result-unsupported')
  }

  const text = textParts.join('\n')
  const content = hasBinary ? parts : undefined
  const wireValue = projectRemoteValue(value, attachedIds)
  const size = metadataSize(wireValue, text, content)
  if (size === undefined || size > PROXY_RESULT_MAX_BYTES) throw new ToolResultContentError('result-too-large')
  return {
    outcome:
      content === undefined
        ? { isError: false, value: wireValue, text }
        : { isError: false, value: wireValue, text, content },
    binary,
    blobs,
  }
}

export interface AdmitRemoteToolOutcomeInput {
  ctx: unknown
  outcome: NodeToolExecutionOutcome
  binary?: unknown
  blobs?: readonly unknown[]
  /** True only when the transport already verified every blob's length and SHA-256. */
  blobHashesVerified?: boolean
  signal?: AbortSignal
}

/**
 * Admit wire image/file content into this node's attachment store. Raw blobs are validated
 * (count, byte length, sha256, descriptor order) before any save call; accepted bytes are
 * wrapped as local attachment references and never reuse remote identifiers.
 */
export async function admitRemoteToolOutcome(input: AdmitRemoteToolOutcomeInput): Promise<NodeToolResolvedOutcome> {
  const { ctx, outcome, signal } = input
  if (outcome.isError) return outcome
  if (cancelled(signal)) throw new ToolResultContentError('cancelled')

  const binary = parseNetworkBinaryMetas(input.binary)
  if (binary === undefined) throw new ToolResultContentError('result-unsupported')
  const rawBlobs = input.blobs ?? []
  if (!Array.isArray(rawBlobs) || rawBlobs.length !== binary.length) {
    throw new ToolResultContentError('result-unsupported')
  }
  const blobs: Uint8Array[] = []
  const hashesVerified = input.blobHashesVerified === true
  for (let index = 0; index < binary.length; index += 1) {
    const raw = rawBlobs[index]
    if (!(raw instanceof Uint8Array)) throw new ToolResultContentError('result-unsupported')
    const meta = binary[index]!
    if (raw.byteLength !== meta.bytes) throw new ToolResultContentError('result-unsupported')
    if (!hashesVerified && digestBytes(raw) !== meta.sha256) {
      throw new ToolResultContentError('result-unsupported')
    }
    blobs.push(raw)
  }

  if (outcome.content === undefined) {
    if (binary.length !== 0) throw new ToolResultContentError('result-unsupported')
    return { isError: false, value: outcome.value, text: outcome.text }
  }
  if (!Array.isArray(outcome.content) || outcome.content.length === 0) {
    throw new ToolResultContentError('result-unsupported')
  }
  if (outcome.content.length > PROXY_CONTENT_BLOCKS_MAX) throw new ToolResultContentError('result-too-large')

  let hasBinary = false
  for (const part of outcome.content) {
    if (part.type === 'text') {
      if (typeof part.text !== 'string') throw new ToolResultContentError('result-unsupported')
    } else if (part.type === 'image' || part.type === 'file') {
      hasBinary = true
    } else {
      throw new ToolResultContentError('result-unsupported')
    }
  }
  if (!hasBinary) {
    if (binary.length !== 0) throw new ToolResultContentError('result-unsupported')
    const content: NodeToolResolvedContentPart[] = []
    for (const part of outcome.content) {
      if (part.type !== 'text') throw new ToolResultContentError('result-unsupported')
      content.push({ type: 'text', text: part.text })
    }
    return { isError: false, value: outcome.value, text: outcome.text, content }
  }
  if (cancelled(signal)) throw new ToolResultContentError('cancelled')

  const store = attachmentStore(ctx)
  if (store === undefined) throw new ToolResultContentError('result-unsupported')

  const imageParts = outcome.content.filter(
    (part): part is Extract<NodeToolContentPart, { type: 'image' }> => part.type === 'image',
  )
  const fileParts = outcome.content.filter(
    (part): part is Extract<NodeToolContentPart, { type: 'file' }> => part.type === 'file',
  )
  if (imageParts.length > 0 && typeof store.saveImages !== 'function') {
    throw new ToolResultContentError('result-unsupported')
  }
  if (fileParts.length > 0 && typeof store.saveFile !== 'function') {
    throw new ToolResultContentError('result-unsupported')
  }
  if (imageParts.length > PROXY_IMAGES_MAX) throw new ToolResultContentError('result-too-large')

  // Validate every descriptor against the verified binary metadata before the first write.
  let nextBlob = 0
  let imageCount = 0
  let totalBytes = 0
  const imageInputs: Array<{ data: Uint8Array; mediaType: NetworkImageMediaType; name?: string }> = []
  const fileInputs: Array<{ data: Uint8Array; name: string }> = []
  for (const part of outcome.content) {
    if (part.type === 'text') continue
    if (part.blobIndex !== nextBlob) throw new ToolResultContentError('result-unsupported')
    const meta = binary[part.blobIndex]
    if (meta === undefined) throw new ToolResultContentError('result-unsupported')
    const data = blobs[part.blobIndex]!
    if (part.type === 'image') {
      if (!isNetworkImageMediaType(part.mediaType)) throw new ToolResultContentError('result-unsupported')
      if (part.name !== undefined && !validAttachmentName(part.name)) {
        throw new ToolResultContentError('result-unsupported')
      }
      if (meta.bytes > PROXY_IMAGE_MAX_BYTES) throw new ToolResultContentError('result-too-large')
      imageCount += 1
      if (imageCount > PROXY_IMAGES_MAX) throw new ToolResultContentError('result-too-large')
      totalBytes += meta.bytes
      if (totalBytes > PROXY_BINARY_TOTAL_MAX_BYTES) throw new ToolResultContentError('result-too-large')
      imageInputs.push({
        data,
        mediaType: part.mediaType,
        ...(part.name === undefined ? {} : { name: part.name }),
      })
    } else {
      if (!validAttachmentName(part.name)) throw new ToolResultContentError('result-unsupported')
      if (meta.bytes > PROXY_FILE_MAX_BYTES) throw new ToolResultContentError('result-too-large')
      totalBytes += meta.bytes
      if (totalBytes > PROXY_BINARY_TOTAL_MAX_BYTES) throw new ToolResultContentError('result-too-large')
      fileInputs.push({ data, name: part.name })
    }
    nextBlob += 1
  }
  if (nextBlob !== binary.length) throw new ToolResultContentError('result-unsupported')
  if (cancelled(signal)) throw new ToolResultContentError('cancelled')

  const imageRefs: unknown[] = []
  const fileRefs: unknown[] = []
  const savedImageRefs: unknown[] = []
  const savedFileRefs: unknown[] = []
  const rollback = async (): Promise<void> => {
    const pending: Promise<void>[] = []
    if (typeof store.deleteImages === 'function' && savedImageRefs.length > 0) {
      try {
        const result = store.deleteImages([...savedImageRefs])
        if (result !== undefined) pending.push(Promise.resolve(result).catch(() => undefined))
      } catch {
        // Best-effort compensation only; preserve the original admission error.
      }
    }
    if (typeof store.deleteFile === 'function') {
      for (const ref of savedFileRefs) {
        try {
          const result = store.deleteFile(ref)
          if (result !== undefined) pending.push(Promise.resolve(result).catch(() => undefined))
        } catch {
          // Best-effort compensation only; preserve the original admission error.
        }
      }
    }
    await Promise.all(pending)
  }
  try {
    if (imageInputs.length > 0) {
      let saved: unknown
      try {
        saved = await store.saveImages!(imageInputs)
      } catch (error) {
        if (error instanceof ToolResultContentError) throw error
        throw new ToolResultContentError(failureCode(error, signal))
      }
      if (Array.isArray(saved)) savedImageRefs.push(...saved)
      if (!Array.isArray(saved) || saved.length !== imageInputs.length) {
        throw new ToolResultContentError('result-unsupported')
      }
      imageRefs.push(...saved)
    }
    // Once local persistence starts, finish every part even if cancellation arrives midway:
    // hosts without deletion hooks would otherwise retain orphaned earlier parts.
    for (const file of fileInputs) {
      try {
        const saved = await store.saveFile!({ data: file.data, name: file.name })
        savedFileRefs.push(saved)
        fileRefs.push(saved)
      } catch (error) {
        throw new ToolResultContentError(failureCode(error, signal))
      }
    }
  } catch (error) {
    await rollback()
    throw error instanceof ToolResultContentError ? error : new ToolResultContentError(failureCode(error, signal))
  }

  let imageIndex = 0
  let fileIndex = 0
  const content: NodeToolResolvedContentPart[] = []
  for (const part of outcome.content) {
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
