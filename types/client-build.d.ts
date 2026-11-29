/**
 * Values the Client build substitutes into the bundle (scripts/tsdown-preset.ts).
 *
 * A release rewrites package.json only, so anything the browser caches by version must be
 * injected here rather than hand-written, or it drifts from the published version.
 */
declare const __DSH_PACKAGE_VERSION__: string
