/* 截图专用 fixture：只在隔离的 shots profile 里造工作区、会话与目录足迹，不向模型发请求。
   启动时幂等执行一次（已有 user/message 的会话直接跳过），结果写到 /tmp/dsh-shots-fixture.json。 */
import { execFileSync } from 'node:child_process'
import { access, mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

export const name = 'dsh-shots-fixture'
export const inject = ['sessionController', 'workspaceRegistry', 'agents', 'tools', 'workingDirectory', 'sessionTitle']

const HOME = process.env.DSH_HOME ?? ''
const ROOT = process.env.DSH_SHOTS_ROOT ?? join(homedir(), 'work')
const RESULT = '/tmp/dsh-shots-fixture.json'

const req = createRequire(join(process.env.DSH_SHOTS_RUNTIME ?? '/tmp/dsh-shots-runtime', 'package.json'))
const host = join(
  process.env.DSH_SHOTS_RUNTIME ?? '/tmp/dsh-shots-runtime',
  'node_modules/@deepseek-ai/dsh/package.json',
)
const runtime = createRequire(host)
const { SessionId } = await import(pathToFileURL(runtime.resolve('@deepseek-ai/dsh-session')).href)
const { ToolCallId, createUserMessage, createAssistantMessage } = await import(
  pathToFileURL(runtime.resolve('@deepseek-ai/dsh-llm')).href
)
void req

const FILES = {
  'acme-web/package.json': `{
  "name": "acme-web",
  "private": true,
  "type": "module",
  "scripts": { "dev": "vite", "test": "vitest run" },
  "dependencies": { "vue": "^3.5.13" },
  "devDependencies": { "vite": "^6.0.0", "vitest": "^2.1.8" }
}
`,
  'acme-web/README.md': `# acme-web

结算与账户的前端应用。

## 本地开发

\`\`\`sh
pnpm install
pnpm dev        # http://localhost:5173
\`\`\`
`,
  'acme-web/src/checkout/submit.ts': `import { retryWithBackoff } from '../lib/retry'

export interface OrderDraft {
  readonly requestId: string
  readonly cartId: string
  readonly amountCents: number
}

/** 提交订单。网关偶发 504，历史上靠重试兜底。 */
export async function submitOrder(draft: OrderDraft) {
  return retryWithBackoff(() =>
    fetch('/api/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(draft),
    }),
  )
}
`,
  'acme-web/src/checkout/retry.ts': `export interface RetryOptions {
  readonly attempts?: number
  readonly baseDelayMs?: number
}

/** 指数退避重试，不区分方法与幂等性。 */
export async function retryWithBackoff<T>(run: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = options.attempts ?? 3
  const baseDelayMs = options.baseDelayMs ?? 200
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await run()
    } catch (error) {
      lastError = error
      if (attempt === attempts) break
      await new Promise((done) => setTimeout(done, baseDelayMs * 2 ** (attempt - 1)))
    }
  }
  throw lastError
}
`,
  'acme-web/src/checkout/summary.vue': `<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ subtotal: number; coupon?: { kind: 'amount' | 'percent'; value: number } }>()

// 满减、阶梯与券叠加都挤在这里，改一次要回归整个结算页。
const discount = computed(() => {
  let total = props.subtotal >= 30000 ? 4000 : props.subtotal >= 20000 ? 2000 : 0
  if (props.coupon?.kind === 'amount') total += props.coupon.value
  if (props.coupon?.kind === 'percent') total += Math.round((props.subtotal - total) * props.coupon.value)
  return Math.max(0, Math.min(total, props.subtotal))
})
</script>

<template>
  <section class="summary">
    <p>应付 {{ ((subtotal - discount) / 100).toFixed(2) }}</p>
  </section>
</template>
`,
  'acme-web/vitest.config.ts': `import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    pool: 'threads',
    testTimeout: 300_000,
  },
})
`,
  'acme-api/package.json': `{
  "name": "acme-api",
  "private": true,
  "type": "module",
  "scripts": { "dev": "node --watch src/main.ts", "test": "vitest run" }
}
`,
  'acme-api/README.md': `# acme-api

订单与支付回调服务。
`,
  'acme-api/src/consumer/offsets.ts': `const committed = new Map<string, bigint>()

/** 位点按批次提交：整批 ack 完成才推进。 */
export async function commitOffsets(partition: string, upTo: bigint) {
  const current = committed.get(partition) ?? 0n
  if (upTo <= current) return current
  committed.set(partition, upTo)
  return upTo
}

export function committedOffset(partition: string) {
  return committed.get(partition) ?? 0n
}
`,
  'acme-api/src/consumer/batch.ts': `import { commitOffsets } from './offsets'

/** 一批里的消息并发处理，成功后一次性推进位点。 */
export async function consumeBatch(partition: string, batch: readonly { offset: bigint; payload: unknown }[]) {
  const results = await Promise.allSettled(batch.map((item) => handle(item.payload)))
  const failed = results.findIndex((result) => result.status === 'rejected')
  if (failed >= 0) {
    // 失败时把位点退回到这批的开头，整批重放。
    await commitOffsets(partition, batch[failed].offset - 1n)
    throw results[failed].reason
  }
  await commitOffsets(partition, batch.at(-1)?.offset ?? 0n)
}

async function handle(payload: unknown) {
  void payload
}
`,
  'acme-api/src/routes/orders.ts': `import { Router } from 'express'

export const orders = Router()

/** 幂等键由调用方给出，重复提交直接回放第一次的结果。 */
orders.post('/orders', async (request, response) => {
  const key = request.header('idempotency-key')
  if (!key) return response.status(400).json({ error: 'idempotency-key required' })
  return response.status(201).json({ replayed: false })
})
`,
  'acme-api/test/orders.spec.ts': `import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { app } from '../src/app'

describe('POST /orders', () => {
  it('replays the first result for a repeated idempotency key', async () => {
    const first = await request(app).post('/orders').set('idempotency-key', 'k-1')
    expect(first.status).toBe(201)
  })
})
`,
  'acme-infra/README.md': `# acme-infra

发布与基础设施仓库。
`,
  'acme-infra/.github/workflows/release.yml': `name: release

on:
  push:
    branches: [main]

jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: pnpm publish --access public
`,
  'acme-infra/terraform/main.tf': `resource "aws_s3_bucket" "artifacts" {
  bucket = "acme-artifacts"
}
`,
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

async function writeTree(dir, files) {
  await mkdir(dir, { recursive: true })
  for (const [path, content] of Object.entries(files)) {
    const target = join(dir, path)
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, content)
  }
}

async function ensureRepo(name, files, branch) {
  const dir = join(ROOT, name)
  try {
    await access(join(dir, '.git'))
    return dir
  } catch {}
  await writeTree(dir, files)
  git(dir, ['init', '-b', branch])
  git(dir, ['add', '.'])
  git(dir, ['-c', 'user.name=acme', '-c', 'user.email=dev@acme.example.com', 'commit', '-m', 'init'])
  return dir
}

async function ensureWorktree(repo, target, branch) {
  try {
    await access(join(target, '.git'))
  } catch {
    git(repo, ['worktree', 'add', '-b', branch, target])
  }
}

function pick(prefix) {
  const out = {}
  for (const [path, content] of Object.entries(FILES))
    if (path.startsWith(prefix)) out[path.slice(prefix.length)] = content
  return out
}

/** 工作区里的未提交改动，让目录菜单真的有脏标记可看。 */
async function dirty(dir) {
  await writeFile(
    join(dir, 'src/checkout/retry.ts'),
    `${FILES['acme-web/src/checkout/retry.ts']}
/** 只在实验分支上保留：把写请求排除在重试之外。 */
export const retryable = (method: string) => method === 'GET' || method === 'HEAD'
`,
  )
  await writeFile(
    join(dir, 'src/checkout/idempotency.ts'),
    `/** 用草稿自带的 requestId 当幂等键，服务端已支持。 */
export const idempotencyKey = (requestId: string) => requestId
`,
  )
}

const SESSIONS = [
  {
    id: 'shots-checkout-duplicate',
    workspace: 'acme-web',
    title: '结算页弱网重复下单',
    prompt: '结算页在弱网下连点两次会生成两个订单，帮忙定位下 retry 那段，先别改。',
    calls: [
      { tool: 'read', args: (dir) => ({ file_path: join(dir, 'src/checkout/submit.ts') }) },
      { tool: 'read', args: (dir) => ({ file_path: join(dir, 'src/checkout/retry.ts') }) },
      { tool: 'bash', args: (dir) => ({ command: 'git status --short', description: '查看工作区改动', workdir: dir }) },
    ],
    answer: `问题不在超时，在重试的粒度：\`retryWithBackoff\` 对 \`POST /orders\` 也重试，而服务端已经支持幂等键，客户端却没带上。

- \`submit.ts\` 里草稿已经自带 \`requestId\`，直接当 \`Idempotency-Key\` 用最省事；
- 更稳的做法是把重试限定在 \`GET\`/\`HEAD\`，写请求只发一次，失败交给用户重试；
- 两条一起做的话，弱网下的重复单和服务端 504 都能兜住。

工作区里 \`retry.ts\` 和 \`idempotency.ts\` 还不是干净状态，要我顺着这个方向改吗？`,
  },
  {
    id: 'shots-discount-pure',
    workspace: 'acme-web',
    title: '折扣计算抽成纯函数',
    prompt: '把结算页的折扣计算从组件里抽出来，写成能单测的纯函数，行为别变。',
    calls: [
      { tool: 'read', args: (dir) => ({ file_path: join(dir, 'src/checkout/summary.vue') }) },
      { tool: 'bash', args: (dir) => ({ command: 'git log --oneline -3', description: '看最近改动', workdir: dir }) },
    ],
    answer: `现在三套规则（满减、阶梯、券叠加）都压在 \`computed\` 里，边界条件只能靠组件渲染验证。建议拆成 \`src/checkout/discount.ts\`：

1. \`discountFor({ subtotal, coupon })\` 返回分单位整数，保持现有的 \`Math.max/min\` 夹取顺序；
2. 组件只负责取值和格式化，不再带业务判断；
3. 先补三条用例固定行为：满 20000/30000 两档、百分比券与满减叠加、券面额超过应收时夹到 0。

要我按这个顺序动手吗？`,
  },
  {
    id: 'shots-vitest-timeout',
    workspace: 'acme-web',
    title: 'CI 上 vitest 偶发超时',
    prompt: 'CI 上 vitest 每次跑到 400 多秒就挂，本地 90 秒能过，帮我看看是不是并发没限住。',
    calls: [{ tool: 'read', args: (dir) => ({ file_path: join(dir, 'vitest.config.ts') }) }],
    answer: `配置里 \`pool: 'threads'\` 没限 \`maxWorkers\`，CI 机器核数少，32 个 worker 抢 2 个核，单测里的定时器全被拖慢；\`testTimeout: 300_000\` 又把真实原因盖住了。

建议：CI 上 \`maxWorkers: 4\`、\`testTimeout\` 降到 30s，再给慢用例单独放宽。这样超时重新变成信号，而不是常态。`,
  },
  {
    id: 'shots-offset-regress',
    workspace: 'acme-api',
    title: 'webhook 位点回退导致重复扣款',
    prompt: '支付回调消费位点偶发回退，出现重复扣款。位点是按批次提交的，帮我确认下 ack 的语义。',
    calls: [
      { tool: 'read', args: (dir) => ({ file_path: join(dir, 'src/consumer/batch.ts') }) },
      { tool: 'read', args: (dir) => ({ file_path: join(dir, 'src/consumer/offsets.ts') }) },
    ],
    answer: `问题在 \`consumeBatch\` 的失败分支：整批里任一条失败就把位点改写成 \`batch[failed].offset - 1\`，这一批里已经处理成功、也真的扣过款的回调会被整批重放，而扣款接口没有幂等键，于是重复扣。

两条都要落：

- 位点只能单调前进，失败时不能回退，改为把失败消息单独重投；
- 扣款按回调自带的 \`eventId\` 做幂等，重放也只会生效一次。

这是会动钱的地方，我建议先补一条「同批一半失败」的回归，再改逻辑。`,
  },
  {
    id: 'shots-idempotency-cases',
    workspace: 'acme-api',
    title: '补幂等键回归用例',
    prompt: '给 /orders 的幂等键补两条回归：并发同键只落一单，不同键不互相影响。',
    calls: [{ tool: 'read', args: (dir) => ({ file_path: join(dir, 'test/orders.spec.ts') }) }],
    answer: `现有用例只覆盖了串行重放，并发和不同键都空着。两条用例可以直接挂在同一个 describe 下：

- 同键并发两次 \`Promise.all\`，断言两次都 201 且 \`replayed\` 一次为 \`true\`；
- 不同键并发，断言两条各自落库、互不覆盖。

需要我补上吗？顺便把 \`replayed\` 的语义在 README 里写清楚。`,
  },
  {
    id: 'shots-rc-channel',
    workspace: 'acme-infra',
    title: '发布流程加 rc 预发通道',
    prompt: '现在 CI 只发 latest，想加一条 rc 预发通道，tag 触发，不要动 main 的版本号。',
    calls: [{ tool: 'read', args: (dir) => ({ file_path: join(dir, '.github/workflows/release.yml') }) }],
    answer: `现在的 workflow 只认 \`main\` 的 push，直接发 latest。加 rc 通道可以完全独立：

- 触发改成 \`push: tags: ['v*-rc.*']\`，版本号只在 tag 里出现，main 的 \`package.json\` 不动；
- 发布时 \`pnpm publish --tag rc\`，避免覆盖 latest；
- tag 一旦发布不移动，重发要换 \`rc.N\`。

这样 latest 依旧只由 main 决定，预发线可回滚。`,
  },
]

export function apply(ctx) {
  if (!/(^|\/)\.dsh-shots/u.test(HOME)) return
  ctx.effect(() => () => {})
  void (async () => {
    const web = await ensureRepo('acme-web', pick('acme-web/'), 'feat/checkout-retry')
    const api = await ensureRepo('acme-api', pick('acme-api/'), 'main')
    const infra = await ensureRepo('acme-infra', pick('acme-infra/'), 'main')
    const branch = join(ROOT, 'acme-web@feat-discount')
    await ensureWorktree(web, branch, 'feat/discount')
    await dirty(web)

    const dirs = { 'acme-web': web, 'acme-api': api, 'acme-infra': infra }
    const workspaces = {}
    for (const [key, path] of Object.entries(dirs)) {
      const name = `acme · ${key}`
      const existing = ctx.workspaceRegistry.list?.()?.find((item) => item.path === path || item.name === name)
      workspaces[key] = existing ?? (await ctx.workspaceRegistry.create(path, name))
    }

    const report = []
    for (const spec of SESSIONS) {
      const sessionId = SessionId(spec.id)
      const workspace = workspaces[spec.workspace]
      const dir = spec.id === 'shots-discount-pure' ? branch : dirs[spec.workspace]
      // 已存在的会话不要再 create 一次：重复 create 会留下一个空的影子会话。
      let agent
      try {
        agent = (await ctx.sessionController.resolveAgent(sessionId)).agent
      } catch {
        await ctx.sessionController.create({ sessionId, workspaceId: workspace.id })
        agent = (await ctx.sessionController.resolveAgent(sessionId)).agent
      }
      const seen = agent.session.snapshotEvents().some((e) => e.type === 'user/message')
      report.push({ id: spec.id, reused: seen })
      if (seen) continue
      ctx.sessionTitle.rename(agent.session, spec.title)
      agent.session.append('turn/start', { turn: 1 })
      agent.session.append(
        'user/message',
        { turn: 1, ...createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: spec.prompt }] }) },
        { surfaceOp: 'append' },
      )
      let step = 0
      for (const call of spec.calls) {
        step++
        const calls = [
          {
            type: 'tool-call',
            id: ToolCallId(`${spec.id}-${step}`),
            name: call.tool,
            arguments: JSON.stringify(call.args(dir)),
          },
        ]
        agent.session.append('step/start', { turn: 1, step })
        agent.session.append(
          'assistant/message',
          {
            turn: 1,
            step,
            message: createAssistantMessage({
              source: { kind: 'model', provider: 'shots-fixture', model: 'deterministic' },
              content: calls,
            }),
            stream: [],
          },
          { surfaceOp: 'append' },
        )
        try {
          await ctx.tools.execute({ agent, calls, signal: AbortSignal.timeout(20_000), log: { turn: 1, step } })
        } catch (error) {
          report.push({ id: spec.id, toolError: String(error) })
        }
        agent.session.append('step/end', { turn: 1, step })
      }
      if (spec.answer) {
        step++
        agent.session.append('step/start', { turn: 1, step })
        agent.session.append(
          'assistant/message',
          {
            turn: 1,
            step,
            message: createAssistantMessage({
              source: { kind: 'model', provider: 'shots-fixture', model: 'deterministic' },
              content: [{ type: 'text', text: spec.answer }],
            }),
            stream: [],
          },
          { surfaceOp: 'append' },
        )
        agent.session.append('step/end', { turn: 1, step })
      }
      agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    }
    await writeFile(
      RESULT,
      JSON.stringify({ root: ROOT, workspaces: Object.values(workspaces).map((w) => w.id), sessions: report }, null, 2),
    )
  })().catch(async (error) => {
    await writeFile(RESULT, JSON.stringify({ error: String(error), stack: error?.stack }))
    ctx.logger?.warn?.('shots fixture failed; inspect /tmp/dsh-shots-fixture.json')
  })
}
