import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { WorkspaceDirectoryActions, WorkspaceDirectoryListing } from './WorkspaceDirectoryDialog.tsx'

/** Only an explicit Host capability refusal authorizes the native fallback. */
function nativeCapability(reason: unknown): boolean {
  if (typeof reason !== 'object' || reason === null || !('name' in reason) || reason.name !== 'DirectoryBrowseError')
    return false
  if (!('rpcError' in reason) || typeof reason.rpcError !== 'object' || reason.rpcError === null) return false
  const failure = reason.rpcError
  return (
    'code' in failure &&
    failure.code === 'directory-picker/unavailable' &&
    'details' in failure &&
    typeof failure.details === 'object' &&
    failure.details !== null &&
    'capability' in failure.details &&
    failure.details.capability === 'native'
  )
}

function readListing(value: unknown): WorkspaceDirectoryListing {
  const entry = (row: unknown): boolean =>
    typeof row === 'object' &&
    row !== null &&
    'name' in row &&
    typeof row.name === 'string' &&
    'path' in row &&
    typeof row.path === 'string' &&
    row.path !== '' &&
    'hidden' in row &&
    typeof row.hidden === 'boolean'
  if (
    typeof value !== 'object' ||
    value === null ||
    !('path' in value) ||
    typeof value.path !== 'string' ||
    value.path === '' ||
    !('home' in value) ||
    typeof value.home !== 'string' ||
    value.home === '' ||
    !('crumbs' in value) ||
    !Array.isArray(value.crumbs) ||
    !value.crumbs.every(entry) ||
    !('entries' in value) ||
    !Array.isArray(value.entries) ||
    !value.entries.every(entry) ||
    !('truncated' in value) ||
    typeof value.truncated !== 'boolean'
  )
    throw new Error('directory-listing/invalid')
  return value as WorkspaceDirectoryListing
}

function requireCurrent(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('Directory interaction cancelled', 'AbortError')
}

/** Registration-owned adapter over public directory operations; no guessed backend or shell bridge. */
export function createWorkspaceDirectoryActions(
  ui: Pick<UiWorkspace, 'listDirectory' | 'createDirectory' | 'pickDirectory'>,
  createWorkspace: WorkspaceDirectoryActions['createWorkspace'],
): WorkspaceDirectoryActions {
  return {
    open: async (signal) => {
      requireCurrent(signal)
      try {
        const listing = await ui.listDirectory(undefined, signal)
        requireCurrent(signal)
        return { kind: 'browse', listing: readListing(listing) }
      } catch (reason) {
        requireCurrent(signal)
        if (!nativeCapability(reason)) throw reason
        // pickDirectory is native-only. It is never used for a browse or denied backend.
        // The public native call cannot abort the chooser; the owning Dialog discards late answers.
        const path = await ui.pickDirectory()
        requireCurrent(signal)
        return { kind: 'native', path }
      }
    },
    list: async (path, signal) => {
      if (signal) requireCurrent(signal)
      const listing = await ui.listDirectory(path, signal)
      if (signal) requireCurrent(signal)
      return readListing(listing)
    },
    createDirectory: (path, name) => ui.createDirectory(path, name),
    createWorkspace,
  }
}
