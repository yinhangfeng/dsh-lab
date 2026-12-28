/**
 * Types for the row generator, which stays plain ESM so it can run straight from `node` without a
 * build step (`pnpm gen:host-rows`).
 */
export declare const GENERATIONS: readonly string[]
export declare const TOOLSETS: readonly string[]
/** Rendered `src/host-rows.generated.ts` for the vendored snapshots on disk. */
export declare function render(): string
