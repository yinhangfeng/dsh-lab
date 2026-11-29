import type {
  Candidate,
  LocalPreset,
  ManagerView,
  Namespace,
  PresetSpec,
  Skill,
  SkillsView,
  SourceConfig,
  SourceStatus,
  Views,
} from './types.ts'
export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')
const nullableString = (value: unknown): value is string | null => value === null || typeof value === 'string'
function array<T>(value: unknown, guard: (value: unknown) => value is T): value is T[] {
  return Array.isArray(value) && value.every(guard)
}
function config(value: unknown): value is SourceConfig {
  return (
    record(value) &&
    ['repository', 'branch', 'cacheRoot', 'manifestPath', 'presetManifestPath'].every(
      (key) => typeof value[key] === 'string',
    ) &&
    typeof value.autoSync === 'boolean' &&
    typeof value.checkIntervalMinutes === 'number' &&
    Number.isFinite(value.checkIntervalMinutes)
  )
}
function skill(value: unknown): value is Skill {
  return (
    record(value) &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    typeof value.valid === 'boolean' &&
    (value.selected === undefined || typeof value.selected === 'boolean') &&
    (value.core === undefined || typeof value.core === 'boolean') &&
    (value.error === undefined || typeof value.error === 'string')
  )
}
function status(value: unknown): value is SourceStatus {
  return (
    record(value) &&
    typeof value.state === 'string' &&
    ['unavailable', 'syncing', 'stale', 'ready'].includes(value.state) &&
    nullableString(value.commit) &&
    nullableString(value.lastAttempt) &&
    nullableString(value.lastSuccess) &&
    (value.error === null || (record(value.error) && typeof value.error.message === 'string'))
  )
}
export function skillsView(value: unknown): value is SkillsView {
  return (
    record(value) &&
    config(value.config) &&
    config(value.effectiveConfig) &&
    typeof value.pending === 'boolean' &&
    status(value.status) &&
    record(value.status) &&
    nullableString(value.status.nextCheck) &&
    (value.status.operation === null ||
      (record(value.status.operation) &&
        typeof value.status.operation.id === 'string' &&
        value.status.operation.state === 'syncing')) &&
    (value.pendingStatus === null || status(value.pendingStatus)) &&
    Array.isArray(value.skills) &&
    array(value.available, skill) &&
    (value.effectiveAvailable === undefined || array(value.effectiveAvailable, skill))
  )
}
function spec(value: unknown): value is PresetSpec {
  return (
    record(value) &&
    ['id', 'name', 'description', 'prompt'].every((key) => typeof value[key] === 'string') &&
    (value.toolset === 'standard' || value.toolset === 'ptc') &&
    strings(value.skills) &&
    Array.isArray(value.plugins) &&
    value.plugins.every((item) => record(item) && typeof item.component === 'string')
  )
}
function candidate(value: unknown): value is Candidate {
  return (
    record(value) &&
    typeof value.id === 'string' &&
    typeof value.runtimeId === 'string' &&
    typeof value.commit === 'string' &&
    typeof value.valid === 'boolean' &&
    typeof value.selected === 'boolean' &&
    typeof value.status === 'string' &&
    ['available', 'ready', 'invalid', 'needs-confirmation', 'retained'].includes(value.status) &&
    (value.spec === undefined || spec(value.spec)) &&
    (value.diagnostic === undefined || typeof value.diagnostic === 'string') &&
    (value.error === undefined || typeof value.error === 'string')
  )
}
function local(value: unknown): value is LocalPreset {
  return (
    record(value) &&
    typeof value.id === 'string' &&
    typeof value.enabled === 'boolean' &&
    spec(value.spec) &&
    typeof value.status === 'string' &&
    ['ready', 'disabled', 'retained', 'error'].includes(value.status) &&
    (value.diagnostic === undefined || typeof value.diagnostic === 'string') &&
    (value.provenance === undefined ||
      (record(value.provenance) &&
        typeof value.provenance.repositoryId === 'string' &&
        typeof value.provenance.commit === 'string'))
  )
}
export function managerView(value: unknown): value is ManagerView {
  return (
    record(value) &&
    typeof value.revision === 'number' &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 0 &&
    array(value.candidates, candidate) &&
    array(value.localPresets, local) &&
    (value.imports === undefined ||
      (Array.isArray(value.imports) &&
        value.imports.every(
          (item) =>
            record(item) &&
            typeof item.runtimeId === 'string' &&
            typeof item.repositoryId === 'string' &&
            (item.extraSkills === undefined || strings(item.extraSkills)),
        ))) &&
    nullableString(value.catalogError) &&
    typeof value.coldResumeLimitation === 'string'
  )
}
export const readers: { [K in Namespace]: (value: unknown) => Views[K] } = {
  presetSource(value) {
    if (!skillsView(value)) throw new Error('Invalid Preset source response')
    return value
  },
  presetManager(value) {
    if (!managerView(value)) throw new Error('Invalid Preset preset response')
    return value
  },
}
