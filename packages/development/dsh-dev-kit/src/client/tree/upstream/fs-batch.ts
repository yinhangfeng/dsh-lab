// @ts-nocheck — vendored from dsh-better-sidebar 0.33.0 (src/fs-batch.ts)
// at commit 0f4b87c49dc6ae4aef7371be0a78f9d277a7b4e0 (tag v0.33.0).
// Regenerate with `node scripts/sync-better-sidebar-tree.mjs`; CI runs the same
// script with --check, so a manual edit fails instead of drifting. Upstream does
// not satisfy this repo's exactOptionalPropertyTypes, hence the file-level opt-out.
/**
 * Row bound of ONE `fs.trees` batch request.
 *
 * Shared by both halves so they cannot drift: the host refuses a larger batch
 * outright (`too many paths (max N)`), and the client splits the visible set on
 * the same number — a session whose persisted expansion set reaches the cap
 * used to blank its WHOLE file tree on every mount/refresh. Kept free of
 * runtime dependencies so the browser bundle pulls nothing in with it.
 */
export const FS_TREES_MAX_PATHS = 64
