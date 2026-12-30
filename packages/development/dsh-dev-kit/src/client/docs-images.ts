/**
 * Resolve a Session document's Markdown image destinations.
 *
 * The official document preview rewrites a local image destination into the
 * Host's authenticated `api/file` route, which needs the document's absolute
 * host path. This module repeats that URL shape without importing the official
 * helper: client bundles may only reach the shared module table, so the util
 * package that owns the original is not available here.
 */

/** Whether a path is absolute in either spelling the Host accepts. */
function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\\\')
}

/** The directory prefix of a path, keeping its trailing separator. */
function directoryOf(path: string): string {
  const trimmed = path.replace(/[/\\]+$/, '')
  if (trimmed === '') return ''
  return trimmed.slice(0, Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1)
}

/**
 * Address an absolute host path through the authenticated file route.
 * @param base - HTTP(S) application base, including its deployment prefix, or `dsh-app://app/`.
 * @param path - Native absolute file path, already decoded.
 * @returns the file URL, or undefined for unsupported transports and non-absolute paths.
 */
export function fileMediaUrl(base: string, path: string): string | undefined {
  if (
    (!/^https?:/u.test(base) && !base.startsWith('dsh-app://app/')) ||
    !isAbsolutePath(path) ||
    /^[/\\]{2}/u.test(path) ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/u.test(path)
  )
    return undefined
  return new URL(`api/file?path=${encodeURIComponent(path)}`, base).href
}

/**
 * Resolve one authored image destination beside the document that contains it.
 * @param base - document base URI, including any deployment prefix.
 * @param documentPath - absolute host path of the document, when the Host reported one.
 * @param destination - authored Markdown image URL; query and fragment are not filename components.
 * @returns a displayable file URL, or undefined when the destination names no local image.
 */
export function markdownImageUrl(
  base: string,
  documentPath: string | undefined,
  destination: string,
): string | undefined {
  const suffix = destination.search(/[?#]/u)
  let path: string
  try {
    path = decodeURIComponent(suffix === -1 ? destination : destination.slice(0, suffix))
  } catch {
    // Malformed percent escapes do not identify a local file.
    return undefined
  }
  if (path.length === 0) return undefined
  const windowsDrive = /^[a-z]:[/\\]/iu.test(path)
  if (!windowsDrive && /^[a-z][a-z\d+.-]*:/iu.test(path)) return undefined
  if (!isAbsolutePath(path)) {
    if (documentPath === undefined) return undefined
    path = directoryOf(documentPath) + path
  }
  return fileMediaUrl(base, path)
}
