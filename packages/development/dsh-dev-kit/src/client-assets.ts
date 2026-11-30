import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-client-connection'

/** Fixed self-owned browser modules; never accepts arbitrary file paths. */
export function registerClientAssets(ctx: Context): void {
  // Bundled entry is lib/index.js; sources live under src/client-assets.ts.
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const assets = [
    { path: '/dev-kit/assets/terminal.js', file: 'lib/terminal-client.js', type: 'text/javascript; charset=utf-8' },
    {
      path: '/dev-kit/assets/code-server.js',
      file: 'lib/code-server-client.js',
      type: 'text/javascript; charset=utf-8',
    },
    {
      path: '/dev-kit/assets/outline.js',
      file: 'lib/outline-client.js',
      type: 'text/javascript; charset=utf-8',
    },
    {
      path: '/dev-kit/assets/session-docs.js',
      file: 'lib/session-docs-client.js',
      type: 'text/javascript; charset=utf-8',
    },
    {
      path: '/dev-kit/assets/agent-tree.js',
      file: 'lib/agent-tree-client.js',
      type: 'text/javascript; charset=utf-8',
    },
  ]
  for (const asset of assets)
    ctx.effect(
      () =>
        ctx.webServer.register({
          kind: 'exact',
          // Asset bytes are public by design; the Host's default is `required` on newer lines.
          auth: 'anonymous',
          path: asset.path,
          handler: async (request, response) => {
            const admission = ctx.connection.admit(request)
            if ('rejection' in admission) {
              response.writeHead(admission.rejection)
              response.end()
              return
            }
            if (admission.peer.principal.kind !== 'owner') {
              response.writeHead(403)
              response.end()
              return
            }
            if (request.method !== 'GET' && request.method !== 'HEAD') {
              response.writeHead(405, { Allow: 'GET, HEAD' })
              response.end()
              return
            }
            try {
              const bytes = await readFile(resolve(root, asset.file))
              response.writeHead(200, {
                'Content-Type': asset.type,
                'X-Content-Type-Options': 'nosniff',
                'Cache-Control': 'no-cache',
                'Content-Length': bytes.length,
              })
              response.end(request.method === 'HEAD' ? undefined : bytes)
            } catch {
              response.writeHead(503)
              response.end()
            }
          },
        }),
      `dev-kit: ${asset.file} asset route`,
    )
}
