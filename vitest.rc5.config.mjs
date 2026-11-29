// Qualify the Preset package against the actual rc.5 Host installation without
// modifying the selected installation or using compatibility exemptions. Usage:
//   node node_modules/vitest/vitest.mjs run --config vitest.rc5.config.mjs
import { defineConfig } from 'vitest/config'
const runtime = process.env.DSH_RC5_PREFIX ?? '/tmp/dsh-lab-npm-runtime/node_modules/@deepseek-ai'
export default defineConfig({
  resolve: { alias: [{ find: /^@deepseek-ai\/(cordis(?:-.*)?|dsh-.*)$/, replacement: `${runtime}/$1` }] },
  test: { include: ['packages/development/dsh-preset-manager/tests/**/*.test.ts'], testTimeout: 20000 },
})
