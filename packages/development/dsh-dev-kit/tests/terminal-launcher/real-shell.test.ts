import { afterEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { mkdtemp, mkdir, realpath, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { nativeModule, view, frame } from './harness.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
async function fixture() {
  const require = createRequire(
    process.env.DSH_TERMINAL_TEST_HOST ?? fileURLToPath(new URL('../../../../../package.json', import.meta.url)),
  )
  const { Context } = require('@deepseek-ai/cordis'),
    { LocalSubprocessRuntime } = require('@deepseek-ai/dsh-subprocess-local')
  const ctx = new Context(),
    runtime = new LocalSubprocessRuntime(ctx)
  cleanups.push(() => ctx.fiber.dispose())
  const root = await mkdtemp(join(tmpdir(), 'dev-kit-native-'))
  cleanups.push(async () => {
    const target = resolve(root)
    if (!target.startsWith(join(tmpdir(), 'dev-kit-native-'))) throw new Error('Unexpected cleanup path')
    await rm(target, { recursive: true, force: true })
  })
  const { module } = await nativeModule()
  return { runtime, root, module }
}
describe.runIf(process.env.DSH_TERMINAL_E2E === '1')(
  'native Bash/Zsh public PTY readiness and quoted initialization (explicit opt-in)',
  () => {
    it.each(['bash', 'zsh'])(
      'uses %s actual editor readiness, changes only the new shell and confirms with non-echo OSC marker',
      async (name) => {
        const f = await fixture(),
          shell = await f.runtime.resolveExecutable(name)
        const malicious = join(f.root, "space ' quote $(touch EVIL); `touch EVIL2` -end")
        await mkdir(malicious)
        const handle = await f.runtime.spawnTerminal({
          argv: [shell, '-i'],
          cwd: f.root,
          cols: 80,
          rows: 24,
          terminalType: 'xterm-256color',
          shellActivity: true,
          graceMs: 500,
        })
        cleanups.push(() => handle.terminate())
        const target = view('test-fresh', {
          info: { id: 'test-fresh', state: 'running', shell: { path: shell, args: ['-i'], name } },
        })
        let revision = 0,
          output = ''
        handle.output.on('data', (chunk: Buffer) => {
          const data = chunk.toString()
          output += data
          frame(target, data, ++revision)
        })
        let writeFailure: unknown
        target.write.mockImplementation((data: string) => {
          void handle.write(data).catch((error: unknown) => {
            writeFailure = error
          })
        })
        const nonce = 'a'.repeat(32)
        await f.module.__pure.observe(target, target.id, malicious, nonce, new AbortController().signal, 5000)
        expect(writeFailure).toBeUndefined()
        expect(target.write).toHaveBeenCalledTimes(1)
        expect(target.acknowledge).not.toHaveBeenCalled()
        expect(output).toContain(`\x1b]777;dev-kit;${nonce};ok\x07`)
        await handle.write('builtin printf "__REAL_PWD__%s\\n" "$PWD"\r')
        const started = Date.now()
        while (!output.includes(`__REAL_PWD__${await realpath(malicious)}`) && Date.now() - started < 5000)
          await new Promise((resolve) => setTimeout(resolve, 20))
        expect(output).toContain(`__REAL_PWD__${await realpath(malicious)}`)
        await expect(access(join(f.root, 'EVIL'))).rejects.toThrow()
        await expect(access(join(f.root, 'EVIL2'))).rejects.toThrow()
        expect(target.close).not.toHaveBeenCalled()
        expect(target.write.mock.calls[0]?.[0]).toContain('builtin cd -- ')
      },
      10000,
    )
  },
)
