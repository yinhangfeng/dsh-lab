/**
 * The row predicate behind the Agent file tree's "recent only" view.
 *
 * Kept free of React and of the vendored tree so it can be unit tested: the
 * predicate is the whole feature, and getting it wrong silently shows the
 * entire workspace.
 */
import { containsCwd, pathKey } from '../directory-model.ts'

/**
 * Keep a row when it belongs to a checkout this task used.
 *
 * Directories also survive as ANCESTORS of such a checkout, because the tree
 * has to be able to reach it. Only the most specific roots count: the workspace
 * root is itself a checkout and is usually in the set, and letting it through
 * would admit every sibling directory — the filter would look switched off.
 *
 * Files follow the same containment rule, so stray files beside the checkouts
 * stay hidden too.
 */
export function agentRowFilter(roots: readonly string[]): ((path: string, isDir: boolean) => boolean) | undefined {
  const keys = roots.map((root) => pathKey(root)).filter((key): key is string => key !== undefined)
  const specific = keys.filter((key) => !keys.some((other) => other !== key && containsCwd(key, other)))
  if (specific.length === 0) return undefined
  return (path, isDir) => {
    const inside = specific.some((root) => containsCwd(root, path))
    if (inside) return true
    return isDir && specific.some((root) => containsCwd(path, root))
  }
}
