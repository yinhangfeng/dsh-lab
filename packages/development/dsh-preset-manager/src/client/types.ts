import type { Context } from '@deepseek-ai/cordis'
import type { RemoteResult, TypertRemoteMap } from '@deepseek-ai/dsh-typert-protocol'

/** Only the data fields used by this browser are exposed; no Host implementations are imported. */
export interface SourceConfig {
  repository: string
  branch: string
  cacheRoot: string
  manifestPath: string
  presetManifestPath: string
  autoSync: boolean
  checkIntervalMinutes: number
}
export interface Skill {
  name: string
  description: string
  valid: boolean
  selected?: boolean
  core?: boolean
  error?: string
}
export interface SourceStatus {
  state: 'unavailable' | 'syncing' | 'stale' | 'ready'
  commit: string | null
  lastAttempt: string | null
  lastSuccess: string | null
  error: { message: string } | null
}
export interface SkillsView {
  config: SourceConfig
  effectiveConfig: SourceConfig
  pending: boolean
  status: SourceStatus & { nextCheck: string | null; operation: { id: string; state: 'syncing' } | null }
  pendingStatus: SourceStatus | null
  skills: unknown[]
  available: Skill[]
  effectiveAvailable?: Skill[]
}
export interface PresetSpec {
  id: string
  name: string
  description: string
  prompt: string
  toolset: 'standard' | 'ptc'
  skills: string[]
  plugins: Array<{ component: string }>
}
export interface ToolsetVariants {
  standard: boolean
  ptc: boolean
  opsPtc: boolean
}
export interface Candidate {
  id: string
  runtimeId: string
  variants: ToolsetVariants
  commit: string
  selected: boolean
  valid: boolean
  spec?: PresetSpec
  error?: string
  diagnostic?: string
  status: 'available' | 'ready' | 'invalid' | 'needs-confirmation' | 'retained'
}
export interface LocalPreset {
  id: string
  enabled: boolean
  variants: ToolsetVariants
  spec: PresetSpec
  status: 'ready' | 'disabled' | 'retained' | 'error'
  provenance?: { repositoryId: string; commit: string }
  diagnostic?: string
}
/** One imported repository preset and the skills the user bound on top of its definition. */
export interface ImportedPreset {
  runtimeId: string
  repositoryId: string
  extraSkills?: string[]
}
export interface ManagerView {
  revision: number
  candidates: Candidate[]
  imports?: ImportedPreset[]
  localPresets: LocalPreset[]
  catalogError: string | null
  ptcAvailable: boolean
  opsAvailable: boolean
  coldResumeLimitation: string
}
export interface Editor {
  id: string | null
  /** Repository candidate this dialog starts from when the user creates their own preset. */
  copyOf: string | null
  revision: number
  name: string
  description: string
  prompt: string
  skills: string[]
  /** Which toolset combinations the saved preset registers. */
  variants: ToolsetVariants
  original: PresetSpec | null
}
export interface Selection {
  revision: number
  ids: string[]
}
/** Open editor for the extra skills bound to one imported preset. */
export interface ExtraSkillsDraft {
  item: Candidate
  revision: number
  skills: string[]
}
export type Confirmation =
  | { kind: 'selection'; item?: undefined }
  | { kind: 'update'; revision: number; item: Candidate }
  | { kind: 'enabled' | 'remove'; revision: number; item: LocalPreset }
export interface EditorRequest {
  expectedRevision: number
  id?: string
  /** Set when the dialog creates the preset from a repository candidate. */
  repositoryId?: string
  name: string
  description: string
  prompt: string
  skills: string[]
  variants: ToolsetVariants
}
export interface Views {
  presetSource: SkillsView
  presetManager: ManagerView
}
export type Namespace = keyof Views
export interface ViewState<T> {
  view: T | null
  busy: string
  error: string
  notice: string
  conflict: boolean
  setConflict(value: boolean): void
  refresh(owner?: number): Promise<T | null>
  run(name: string, request: unknown, success: string, accept?: (view: T) => void): Promise<void>
}
export type RemoteAccess = (operation: Extract<keyof TypertRemoteMap, string>) => boolean
export interface Props {
  ctx: Context
  useRemoteAccess: RemoteAccess
}
export type RemoteOperation = (...args: unknown[]) => Promise<RemoteResult<unknown>>
type ManagerMethod =
  | 'setRepositorySelection'
  | 'createBlank'
  | 'copyRepository'
  | 'updateLocal'
  | 'setLocalEnabled'
  | 'removeLocal'
  | 'confirmRepositoryUpdate'
  | 'setVariants'
  | 'setExtraSkills'
type OwnRemoteMap = {
  [
    K in `presetManager/${ManagerMethod | 'list'}` | `presetSource/${'view' | 'save' | 'sync' | 'cancel'}`
  ]: RemoteOperation
}
// $mount installs these fixed names from this package's strict Host descriptors.
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteMap extends OwnRemoteMap {}
  interface TypertRemoteNamespaceMap {
    presetSource: Record<string, RemoteOperation>
    presetManager: Record<string, RemoteOperation>
  }
}
