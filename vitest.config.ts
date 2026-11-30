import { readFileSync } from 'node:fs'
import { defineConfig } from 'vitest/config'

// The Client build injects the package version (scripts/tsdown-preset.ts). Client tests that
// import `src/client` directly need the same substitution; Dev Kit is the only package that
// reads it, so the value comes from its manifest. Extend this if another package adopts it.
const devKitVersion = JSON.parse(
  readFileSync(new URL('./packages/development/dsh-dev-kit/package.json', import.meta.url), 'utf8'),
).version as string

export default defineConfig({
  define: { __DSH_PACKAGE_VERSION__: JSON.stringify(devKitVersion) },
  test: {
    include: ['packages/**/tests/**/*.test.{ts,tsx}', 'scripts/tests/**/*.test.{ts,tsx}'],
    // Unit tests keep a tight bound. Files that drive real git, tarball or subprocess work
    // declare their own budget with `vi.setConfig({ testTimeout })`, because a loaded CI
    // runner (several Check runs share the machine) legitimately needs longer than this.
    testTimeout: 10_000,
    // Published primitives carry CSS side effects; Client tests must transform them through Vite.
    server: { deps: { inline: [/@deepseek-ai\/dsh-client-ui-primitives/] } },
    coverage: {
      provider: 'v8',
      include: ['packages/**/src/**/*.{ts,tsx}'],
      // The Agent file tree vendors better-sidebar's explorer verbatim (plus three
      // patch hunks). Its coverage belongs to upstream, not to this repo's tests;
      // counting it would only measure how much of their code we happen to mount.
      exclude: ['packages/**/src/client/tree/upstream/**'],
      thresholds: {
        statements: 80,
        branches: 70,
        functions: 80,
        lines: 80,
        // Browser clients are exercised through DOM suites; 70 is the agreed floor for them.
        'packages/**/src/client/**/*.{ts,tsx}': {
          statements: 70,
          branches: 70,
          functions: 70,
          lines: 70,
        },
        // The Dev Kit assembly state machine: a global average hid it at ~3% while it owns
        // module mounting, fault isolation and settings toggles.
        'packages/development/dsh-dev-kit/src/index.ts': {
          statements: 70,
          branches: 60,
          functions: 70,
          lines: 70,
        },
        'packages/development/dsh-dev-kit/src/maintenance/index.ts': {
          statements: 50,
          branches: 40,
          functions: 35,
          lines: 50,
        },
      },
    },
  },
})
