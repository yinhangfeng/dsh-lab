// @ts-nocheck — vendored from dsh-better-sidebar 0.33.0 (src/client/ui/index.ts).
// Regenerate with `node scripts/sync-better-sidebar-tree.mjs`; CI runs the same
// script with --check, so a manual edit fails instead of drifting. Upstream does
// not satisfy this repo's exactOptionalPropertyTypes, hence the file-level opt-out.
/**
 * The global UI kit's public face. Pages import from HERE (`./ui/index.ts`)
 * so the component set is one reviewable surface; the modules behind it stay
 * free to split further without touching call sites.
 */
export {
  Chip, ConfirmDialog, IconButton, Notice, SectionHeader, StatusBadge,
  type StatusTone,
} from './kit.tsx'
export {
  invalidateGitStatus, statusOfXY, useGitStatus,
  type GitFileStatus, type GitStatusView, type GitTone,
} from './git-status.ts'
