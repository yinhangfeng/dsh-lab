import type { InvocationDescriptor, TypertCodec } from '@deepseek-ai/dsh-typert-protocol'
import type { PresetManager } from './preset-manager.js'
import { normalizeConfig } from './config.js'
import { skillNames, text } from './preset-definition.js'
import { exactKeys, plainObject, identifier } from './toolsets.js'

export const PACKAGE = '@vuact/dsh-preset-manager'
export type ManagerMethod =
  | 'setRepositorySelection'
  | 'createBlank'
  | 'copyRepository'
  | 'updateLocal'
  | 'setLocalEnabled'
  | 'removeLocal'
  | 'confirmRepositoryUpdate'
  | 'setVariants'
  | 'setExtraSkills'
export type ManagerRequest<K extends ManagerMethod> = Parameters<PresetManager[K]>[0]
const methods: readonly ManagerMethod[] = [
  'setRepositorySelection',
  'createBlank',
  'copyRepository',
  'updateLocal',
  'setLocalEnabled',
  'removeLocal',
  'confirmRepositoryUpdate',
  'setVariants',
  'setExtraSkills',
]
function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new TypeError('expectedRevision must be a nonnegative safe integer')
  return value
}
function boolean(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new TypeError(`${name} must be boolean`)
  return value
}
function localId(value: unknown): string {
  const id = text(value, 'local id', 160, false)
  if (!/^preset-local-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id))
    throw new TypeError('Invalid local id')
  return id
}
function variantsValue(value: unknown): { standard: boolean; ptc: boolean; opsPtc: boolean } {
  const variants = plainObject(value, 'toolset variants')
  exactKeys(variants, ['standard', 'ptc', 'opsPtc'], 'toolset variants')
  if (typeof variants.standard !== 'boolean' || typeof variants.ptc !== 'boolean')
    throw new TypeError('Invalid toolset variants')
  if (variants.opsPtc !== undefined && typeof variants.opsPtc !== 'boolean')
    throw new TypeError('Invalid toolset variants')
  const opsPtc = variants.opsPtc === true
  if (!variants.standard && !variants.ptc && !opsPtc)
    throw new TypeError('At least one toolset variant must stay enabled')
  return { standard: variants.standard, ptc: variants.ptc, opsPtc }
}
/** Strict wire inputs; no component trust, arbitrary plugin, or configuration override field is accepted. */
export function parseManagerRequest(method: ManagerMethod, value: unknown): Record<string, unknown> {
  const object = plainObject(value, `${method} request`)
  const fields: Record<ManagerMethod, readonly string[]> = {
    setRepositorySelection: ['expectedRevision', 'ids', 'confirmed'],
    createBlank: ['expectedRevision', 'name', 'description', 'prompt', 'skills', 'variants'],
    copyRepository: ['expectedRevision', 'repositoryId', 'name', 'description', 'prompt', 'skills', 'variants'],
    updateLocal: ['expectedRevision', 'id', 'name', 'description', 'prompt', 'skills', 'variants'],
    setLocalEnabled: ['expectedRevision', 'id', 'enabled', 'confirmed'],
    removeLocal: ['expectedRevision', 'id', 'confirmed'],
    confirmRepositoryUpdate: ['expectedRevision', 'repositoryId', 'confirmed'],
    setVariants: ['expectedRevision', 'runtimeId', 'variants', 'confirmed'],
    setExtraSkills: ['expectedRevision', 'runtimeId', 'extraSkills', 'confirmed'],
  }
  exactKeys(object, fields[method], 'request')
  const result: Record<string, unknown> = { expectedRevision: revision(object.expectedRevision) }
  if (fields[method].includes('confirmed')) result.confirmed = boolean(object.confirmed, 'confirmed')
  if (fields[method].includes('id')) result.id = localId(object.id)
  if (fields[method].includes('repositoryId')) result.repositoryId = identifier(object.repositoryId, 'repository id')
  if (method === 'setRepositorySelection') {
    if (!Array.isArray(object.ids) || object.ids.length > 128) throw new TypeError('Invalid repository ids')
    const ids = object.ids.map((id) => {
      if (typeof id === 'string' && /^preset-repo-[a-f0-9]{20}-[a-z0-9][a-z0-9-]{0,95}$/.test(id))
        return text(id, 'repository runtime id', 160, false)
      return identifier(id, 'repository id')
    })
    if (new Set(ids).size !== ids.length) throw new TypeError('Duplicate repository id')
    result.ids = ids
  }
  if (method === 'setLocalEnabled') result.enabled = boolean(object.enabled, 'enabled')
  if (method === 'setVariants' || method === 'setExtraSkills') {
    const runtime = text(object.runtimeId, 'runtime id', 160, false)
    if (!/^preset-(?:repo-[a-f0-9]{20}|local-[a-f0-9-]{36})-[a-z0-9][a-z0-9-]{0,95}$/.test(runtime))
      throw new TypeError('Invalid preset runtime id')
    result.runtimeId = runtime
  }
  if (method === 'setExtraSkills') result.extraSkills = skillNames(object.extraSkills)
  if (method === 'setVariants') result.variants = variantsValue(object.variants)
  if (method === 'createBlank' || method === 'updateLocal') result.name = text(object.name, 'preset name', 256, false)
  if (method === 'copyRepository' && object.name !== undefined)
    result.name = text(object.name, 'preset name', 256, false)
  if (method === 'createBlank' || method === 'copyRepository' || method === 'updateLocal') {
    if (object.description !== undefined) result.description = text(object.description, 'description', 4096)
    if (object.prompt !== undefined) result.prompt = text(object.prompt, 'prompt', 131072)
    if (object.skills !== undefined) result.skills = skillNames(object.skills)
    if (object.variants !== undefined) result.variants = variantsValue(object.variants)
  }
  return result
}
export function parseSyncRequest(value: unknown): Record<string, never> {
  exactKeys(plainObject(value, 'sync request'), [], 'sync request')
  return {}
}
const revisionSchema = { type: 'integer', minimum: 0 }
const nameSchema = { type: 'string', minLength: 1, maxLength: 256 }
const skillsSchema = {
  type: 'array',
  items: { type: 'string', pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$' },
  maxItems: 256,
  uniqueItems: true,
}
const variantsSchema = {
  type: 'object',
  properties: { standard: { type: 'boolean' }, ptc: { type: 'boolean' }, opsPtc: { type: 'boolean' } },
  required: ['standard', 'ptc'],
  additionalProperties: false,
}
function requestJsonSchema(method: ManagerMethod): Readonly<Record<string, unknown>> {
  const properties: Record<string, unknown> = { expectedRevision: revisionSchema }
  const required = ['expectedRevision']
  const local = method === 'createBlank' || method === 'updateLocal'
  if (local || method === 'copyRepository') {
    properties.name = nameSchema
    if (local) required.push('name')
    properties.description = { type: 'string', maxLength: 4096 }
    properties.prompt = { type: 'string', maxLength: 131072 }
    properties.skills = skillsSchema
    properties.variants = variantsSchema
  }
  if (method === 'updateLocal' || method === 'setLocalEnabled' || method === 'removeLocal') {
    properties.id = {
      type: 'string',
      pattern: '^preset-local-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$',
    }
    required.push('id')
  }
  if (method === 'copyRepository' || method === 'confirmRepositoryUpdate') {
    properties.repositoryId = { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,95}$' }
    required.push('repositoryId')
  }
  if (method === 'setRepositorySelection') {
    properties.ids = { type: 'array', items: { type: 'string', maxLength: 160 }, uniqueItems: true, maxItems: 128 }
    required.push('ids')
  }
  if (method === 'setLocalEnabled') {
    properties.enabled = { type: 'boolean' }
    required.push('enabled')
  }
  if (method === 'setVariants') {
    properties.runtimeId = { type: 'string', maxLength: 160 }
    properties.variants = variantsSchema
    required.push('runtimeId', 'variants')
  }
  if (method === 'setExtraSkills') {
    properties.runtimeId = { type: 'string', maxLength: 160 }
    properties.extraSkills = skillsSchema
    required.push('runtimeId', 'extraSkills')
  }
  if (
    method === 'setRepositorySelection' ||
    method === 'setLocalEnabled' ||
    method === 'removeLocal' ||
    method === 'confirmRepositoryUpdate' ||
    method === 'setVariants' ||
    method === 'setExtraSkills'
  ) {
    properties.confirmed = { type: 'boolean' }
    required.push('confirmed')
  }
  return { type: 'object', properties, required, additionalProperties: false }
}
function codec(
  symbol: string,
  parse: (value: unknown) => unknown,
  jsonSchema?: Readonly<Record<string, unknown>>,
): TypertCodec {
  return {
    mode: 'strict',
    typeSymbol: `${PACKAGE}#${symbol}`,
    create: () => ({ parse }),
    ...(jsonSchema ? { jsonSchema } : {}),
  }
}
const descriptions: Record<string, string> = {
  view: 'Read requested/effective Preset source, available skills and synchronization status without fetching.',
  save: 'Persist the source configuration through the Host configuration editor; source changes remain pending until validated synchronization.',
  sync: 'Fetch and validate the configured source and refresh imported presets without installing repository code.',
  cancel: 'Cancel source synchronization and await owned subprocess quiescence.',
  list: 'Read this profile’s repository candidates, independent local presets, retained versions and diagnostics without fetching.',
  setRepositorySelection:
    'Save the explicitly confirmed repository preset subset; new candidates are never imported automatically.',
  createBlank: 'Create an independent local preset with standard tools and optional prompt/skill content.',
  copyRepository: 'Copy one validated repository candidate into an independently editable local preset.',
  updateLocal:
    'Save one local preset’s name, description, prompt and repository skill names using revision compare-and-swap.',
  setLocalEnabled:
    'Enable or retire a local preset for new sessions after explicit confirmation; running Agents retain their composition.',
  removeLocal: 'Remove a local preset after explicit confirmation while retaining historical recovery records.',
  confirmRepositoryUpdate: 'User-only settings action that approves a reviewed repository capability expansion.',
  setVariants:
    'Choose which toolset variants (standard, PTC) one preset registers; each variant keeps its own stable runtime identity.',
  setExtraSkills: 'Bind extra repository skills to an imported preset; the definition keeps following its repository.',
}
export function remoteSignature(descriptor: InvocationDescriptor): string {
  const argumentsList = descriptor.parameters.map(
    (parameter) =>
      `${parameter.name}: ${parameter.codec.mode === 'strict' ? parameter.codec.typeSymbol.split('#')[1] : 'JSON'}`,
  )
  if (descriptor.cancellation) argumentsList.push('signal: AbortSignal')
  return `@Remote ${descriptor.method}(${argumentsList.join(', ')}): Promise<${descriptor.namespace === 'presetSource' ? 'SkillsView' : 'PresetManagerView'}>`
}
function descriptor(
  namespace: string,
  method: string,
  input?: TypertCodec,
  cancellation = false,
): InvocationDescriptor {
  return {
    description: descriptions[method] ?? '',
    id: `${PACKAGE}#${namespace}.${method}`,
    service: namespace,
    namespace,
    method,
    invocation: { kind: 'direct' },
    parameters: input
      ? [
          {
            name: method === 'save' ? 'config' : 'request',
            wire: method === 'save' ? 'config' : 'request',
            source: 'json',
            codec: input,
          },
        ]
      : [],
    ...(cancellation ? { cancellation: { parameter: 'signal' as const } } : {}),
    result: { mode: 'src-json' },
  }
}
export const remoteDescriptors: readonly InvocationDescriptor[] = [
  descriptor('presetSource', 'view'),
  descriptor('presetSource', 'save', codec('Config', normalizeConfig), true),
  descriptor(
    'presetSource',
    'sync',
    codec('SyncRequest', parseSyncRequest, { type: 'object', properties: {}, additionalProperties: false }),
    true,
  ),
  descriptor('presetSource', 'cancel'),
  descriptor('presetManager', 'list'),
  ...methods.map((method) =>
    descriptor(
      'presetManager',
      method,
      codec(`${method}Request`, (value) => parseManagerRequest(method, value), requestJsonSchema(method)),
    ),
  ),
]
