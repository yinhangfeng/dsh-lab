import { pluginBundles } from '../../../scripts/tsdown-preset.ts'

export default await pluginBundles(import.meta.dirname, [
  { source: 'src/client/index.ts', id: '@vuact/dsh-dev-kit', file: 'client.js' },
  { source: 'src/client/terminal-launcher.ts', id: '@vuact/dsh-dev-kit/terminal-launcher', file: 'terminal-client.js' },
  { source: 'src/client/code-server.tsx', id: '@vuact/dsh-dev-kit/code-server', file: 'code-server-client.js' },
  {
    source: 'src/client/outline/index.tsx',
    id: '@vuact/dsh-dev-kit/outline',
    file: 'outline-client.js',
  },
  {
    source: 'src/client/session-docs.tsx',
    id: '@vuact/dsh-dev-kit/session-docs',
    file: 'session-docs-client.js',
  },
  {
    source: 'src/client/tree/index.ts',
    id: '@vuact/dsh-dev-kit/agent-tree',
    file: 'agent-tree-client.js',
  },
])
