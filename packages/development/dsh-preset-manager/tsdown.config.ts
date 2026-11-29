import { pluginBundles } from '../../../scripts/tsdown-preset.ts'

export default await pluginBundles(import.meta.dirname, [
  { source: 'src/client/index.ts', id: '@vuact/dsh-preset-manager', file: 'client.js' },
])
