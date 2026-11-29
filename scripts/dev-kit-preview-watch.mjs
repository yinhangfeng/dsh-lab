/* Disposable one-shot fixture: drive real directory-watch evidence, no product writes. */
import { writeFile, access } from 'node:fs/promises'
export const name = 'dev-kit-preview-watch'
export function apply(ctx) {
  ctx.effect(() => {
    const timer = setTimeout(() => {
      if (process.env.DSH_HOME !== '/tmp/dsh-dev-kit-rc1-home') return
      void access('/tmp/dsh-dev-kit-preview-workspace/api/endpoint.txt').then(() =>
        writeFile(
          '/tmp/dsh-dev-kit-preview-workspace/api/watch-observed.txt',
          'Created in isolated checkout to verify Files directory watch.\n',
        ),
      )
    }, 10000)
    return () => clearTimeout(timer)
  })
}
