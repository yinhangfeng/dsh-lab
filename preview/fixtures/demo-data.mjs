#!/usr/bin/env node
/**
 * Synthetic demo data for the browser preview.
 *
 * The preview image is a public page: session text, workspace files and task
 * directory paths must all be made up. Nothing here is copied from a real DSH
 * home — the generator writes a small, deterministic tree so the fixture is
 * reviewable in a diff and reproducible in CI.
 *
 * Layout it produces (the two mounts the preview overlays understand):
 *
 *   home/      -> $HOME        storages (workspace registry, Dev Kit session
 *                              organization and task states) plus sessions
 *   workspace/ -> /dsh/workspace  three toy repositories to point sessions at
 *
 * Usage: `node preview/fixtures/demo-data.mjs <out dir>` writes the two trees.
 * `preview/pack-image.mjs` calls `stampDemoFixture()` directly.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * Demo clock: the runs sit a few days back so the session list shows recent
 * activity, and it is rounded to the hour so a rebuild inside the same hour is
 * byte-identical.
 */
const T0 = Math.floor((Date.now() - 3 * 24 * 60 * 60 * 1000) / (60 * 60 * 1000)) * 60 * 60 * 1000

const WORKSPACE_ROOT = '/dsh/workspace'

/** Workspaces are real ids because Dev Kit keys its stores by them. */
const WORKSPACES = [
  {
    id: '41d0c6c1-7f1a-4c6e-9d2e-6c1b0e1a8f01',
    slug: 'acme-web',
    title: 'acme-web · 结算与收银台',
    taskSets: [
      { name: '结算页', description: '收银台页面、支付提交流程与交互测试' },
      { name: '折扣引擎', description: '折扣规则、纯函数抽取与表驱动测试' },
    ],
  },
  {
    id: '41d0c6c1-7f1a-4c6e-9d2e-6c1b0e1a8f02',
    slug: 'acme-api',
    title: 'acme-api · 订单服务',
    taskSets: [
      { name: '订单接口', description: '创建订单路由与幂等键边界' },
      { name: '事件消费', description: '订单事件批量消费与积压告警' },
    ],
  },
  {
    id: '41d0c6c1-7f1a-4c6e-9d2e-6c1b0e1a8f03',
    slug: 'acme-infra',
    title: 'acme-infra · 部署与发版',
    taskSets: [
      { name: 'Web 发布', description: 'web 服务频道配置与灰度发布' },
      { name: '发布脚本', description: 'scripts/release.mjs 参数与帮助文案维护' },
    ],
  },
]

const taskSetId = (workspace, name) =>
  `2f4d0a55-0000-4000-8000-${workspace.id.slice(-12)}${String(workspace.taskSets.findIndex((set) => set.name === name)).padStart(2, '0')}`

/** Session catalogue: enough spread to show categories, task states and handoff. */
const SESSIONS = [
  {
    id: 'demo-checkout-retry',
    workspace: 'acme-web',
    title: '结算页弱网重复下单',
    taskSet: '结算页',
    state: 'unviewed',
    turns: [
      {
        user: '结算页在弱网下会重复提交：用户点两次「支付」，后端收到两笔订单。看一下 acme-web 的提交链路，把重复提交拦住。',
        tools: [
          {
            name: 'read',
            arguments: { file_path: `${WORKSPACE_ROOT}/acme-web/src/checkout/submit.ts` },
            result: `<path>${WORKSPACE_ROOT}/acme-web/src/checkout/submit.ts</path>\n<content>\n1: export async function submitOrder(input: CheckoutInput) {\n2:   const order = await api.createOrder(input)\n3:   return api.payOrder(order.id)\n4: }\n</content>`,
          },
          {
            name: 'grep',
            arguments: { pattern: 'idempotency', path: `${WORKSPACE_ROOT}/acme-web/src` },
            result: `${WORKSPACE_ROOT}/acme-web/src/checkout/submit.ts:7:  // TODO: 幂等键由服务端补，前端先不加\n`,
          },
        ],
        todos: [
          { content: '定位重复提交的入口', status: 'completed' },
          { content: '提交时带上幂等键', status: 'in_progress' },
          { content: '补一条弱网重试的单测', status: 'pending' },
        ],
        assistant:
          '链路清楚了：`submit.ts` 里 `createOrder` 和 `payOrder` 是两次独立请求，第二次点击没有做互斥，也没有幂等键。\n\n改法：在 `submit.ts` 里用 `crypto.randomUUID()` 生成请求级幂等键，随 `createOrder` 一起发出，服务端命中同一个键就直接返回首单；同时在按钮侧加提交锁，双击只在第一次真正发请求。',
      },
      {
        user: '按这个改，顺便补单测。',
        tools: [
          {
            name: 'bash',
            arguments: { command: 'cd acme-web && npx vitest run tests/checkout.test.ts' },
            result: 'RUN  v3.2.4\n\n ✓ tests/checkout.test.ts (6 tests) 412ms\n\n Test Files  1 passed (1)\n      Tests  6 passed (6)',
          },
        ],
        assistant:
          '改完了：`submitOrder` 现在接收一个幂等键，重复调用时复用同一个键；按钮加 300ms 锁。`tests/checkout.test.ts` 新增「弱网重试只产生一笔订单」，六个用例全绿。',
      },
    ],
  },
  {
    id: 'demo-vitest-flake',
    workspace: 'acme-web',
    title: '收银台单测偶发超时',
    taskSet: '结算页',
    state: 'waiting',
    turns: [
      {
        user: 'CI 上 `checkout.test.ts` 大概五次里挂一次，报 5000ms timeout，本地复现不了。',
        tools: [
          {
            name: 'read',
            arguments: { file_path: `${WORKSPACE_ROOT}/acme-web/tests/checkout.test.ts` },
            result: `<path>${WORKSPACE_ROOT}/acme-web/tests/checkout.test.ts</path>\n<content>\n12:   await page.click('[data-testid=pay]')\n13:   await expect(page.getByText('支付成功')).toBeVisible()\n</content>`,
          },
        ],
        todos: [
          { content: '复现超时', status: 'in_progress' },
          { content: '判断是等待条件还是竞态', status: 'pending' },
        ],
        assistant:
          '大概率不是慢，是等错了东西：`getByText(\'支付成功\')` 在弱网下要等两跳网络，CI 的 5000ms 默认超时刚好压线。先把断言收紧到「按钮进入 loading 后消失」，再给这条用例单独放宽到 15s，观察一周。',
      },
    ],
  },
  {
    id: 'demo-discount-pure',
    workspace: 'acme-web',
    title: '把折扣计算抽成纯函数',
    taskSet: '折扣引擎',
    state: 'idle',
    turns: [
      {
        user: '折扣规则现在散在三个组件里，逻辑还不一致。抽成一个纯函数，配表驱动测试。',
        tools: [
          {
            name: 'read',
            arguments: { file_path: `${WORKSPACE_ROOT}/acme-web/src/checkout/discount.ts` },
            result: `<path>${WORKSPACE_ROOT}/acme-web/src/checkout/discount.ts</path>\n<content>\n1: export function discountFor(items: Item[]) {\n2:   const total = items.reduce((sum, item) => sum + item.price, 0)\n3:   return total > 300 ? 30 : 0\n4: }\n</content>`,
          },
        ],
        assistant:
          '抽好了：`discountFor(items, rules)` 只吃数据和规则表，不碰 React 状态。规则表放在 `src/checkout/rules.ts`，测试用 12 组表驱动用例覆盖满减、阶梯和上限。三个组件都改成调用它。',
      },
    ],
  },
  {
    id: 'demo-idempotency-key',
    workspace: 'acme-api',
    title: '幂等键的边界用例',
    taskSet: '订单接口',
    state: 'unacknowledged',
    turns: [
      {
        user: '订单创建接口加了幂等键，想确认边界：并发同键、超时重发、键过期之后重放，分别是啥行为。',
        tools: [
          {
            name: 'read',
            arguments: { file_path: `${WORKSPACE_ROOT}/acme-api/src/routes/orders.ts` },
            result: `<path>${WORKSPACE_ROOT}/acme-api/src/routes/orders.ts</path>\n<content>\n24:   const seen = await idempotency.get(key)\n25:   if (seen) return seen.response\n26:   return createOrder(input)\n</content>`,
          },
          {
            name: 'bash',
            arguments: { command: 'cd acme-api && npx vitest run tests/idempotency.test.ts' },
            result: 'RUN  v3.2.4\n\n ✓ tests/idempotency.test.ts (9 tests) 1.02s\n\n Test Files  1 passed (1)\n      Tests  9 passed (9)',
          },
        ],
        todos: [
          { content: '并发同键只会落一单', status: 'completed' },
          { content: '超时重发返回首单响应', status: 'completed' },
          { content: '键过期后的重放语义写成文档', status: 'in_progress' },
        ],
        assistant:
          '三种边界都跑过了：并发同键只有一个请求真正落单（`createOrder` 外面套了 `SELECT ... FOR UPDATE`），超时重发命中缓存直接回首单，键 24 小时过期后再重放会被当成新单——这个行为现在写进了接口文档，避免调用方误以为永久幂等。',
      },
    ],
  },
  {
    id: 'demo-consumer-lag',
    workspace: 'acme-api',
    title: '消费位移积压告警',
    taskSet: '事件消费',
    state: 'idle',
    turns: [
      {
        user: '昨晚订单事件消费积压到 4 万条，看下 `consumer/batch.ts` 是不是批量策略的问题。',
        tools: [
          {
            name: 'read',
            arguments: { file_path: `${WORKSPACE_ROOT}/acme-api/src/consumer/batch.ts` },
            result: `<path>${WORKSPACE_ROOT}/acme-api/src/consumer/batch.ts</path>\n<content>\n8:   const batch = await consumer.poll({ maxRecords: 50, maxWaitMs: 1000 })\n9:   await handle(batch)\n</content>`,
          },
        ],
        assistant:
          '不是策略问题，是单批处理时间太长：`maxRecords: 50` 下每条都要打一次库存服务，一批要 2.4s，吞吐被压到不足 25 条/秒。改成按 10 条切片并发、批量查库存，压测吞吐到 600 条/秒；另外把积压量接到告警上，超过 1 万条就报。',
      },
    ],
  },
  {
    id: 'demo-rc-channel',
    workspace: 'acme-infra',
    title: 'rc 频道灰度发布',
    taskSet: 'Web 发布',
    state: 'unacknowledged',
    turns: [
      {
        user: '这周要把 web 发到 rc 频道，先 10% 灰度。用仓库里的发布脚本，别手工点。',
        tools: [
          {
            name: 'read',
            arguments: { file_path: `${WORKSPACE_ROOT}/acme-infra/deploy/web.yaml` },
            result: `<path>${WORKSPACE_ROOT}/acme-infra/deploy/web.yaml</path>\n<content>\n1: channel: stable\n2: replicas: 6\n3: canary: 0\n</content>`,
          },
          {
            name: 'bash',
            arguments: { command: 'cd acme-infra && node scripts/release.mjs --channel rc --canary 10' },
            result: 'release: 0.4.4-rc.1 -> rc 频道\ncanary: 10% (2/20 pods)\nhealth: 20/20 ready\n',
          },
        ],
        todos: [
          { content: '把 web.yaml 的 canary 提到 10%', status: 'completed' },
          { content: '观察 30 分钟错误率', status: 'in_progress' },
        ],
        assistant:
          '已发到 rc 频道：`0.4.4-rc.1`，10% 灰度（20 个 pod 里 2 个）。前 10 分钟错误率 0.02%、P95 保持 180ms，和 stable 持平；再盯 20 分钟没问题就把比例提到 50%。',
      },
    ],
  },
  {
    id: 'demo-release-cleanup',
    workspace: 'acme-infra',
    title: '清理旧版发布脚本参数',
    taskSet: '发布脚本',
    state: 'idle',
    turns: [
      {
        user: '`scripts/release.mjs` 里已经没人用的 `--legacy` 分支可以删了吧？删完顺手把帮助文案也更新掉。',
        tools: [
          {
            name: 'grep',
            arguments: { pattern: 'legacy', path: `${WORKSPACE_ROOT}/acme-infra` },
            result: `${WORKSPACE_ROOT}/acme-infra/scripts/release.mjs:14:  // TODO: legacy 参数等待下线\n`,
          },
        ],
        todos: [
          { content: '删除 legacy 分支', status: 'completed' },
          { content: '补一条无参数默认 stable 的检查', status: 'completed' },
        ],
        assistant:
          '删完了：`scripts/release.mjs` 去掉了 `--legacy` 分支和旧提示，默认频道仍是 `stable`、canary 默认 0。确认没有脚本再传这个参数，变更已合入并随 `0.4.4` 发布。',
      },
    ],
  },
]

const line = (value) => `${JSON.stringify(value)}\n`

/** Build one v4 session transcript. */
function sessionTranscript(session, cwd) {
  // The physical header has no seq; the rows that follow are numbered from 0
  // and must stay gap-free or the session format decoder rejects the file.
  let seq = -1
  let time = T0
  const lines = []
  const push = (value) => {
    seq += 1
    time += 1000
    lines.push(line({ ...value, seq, time }))
  }

  lines.push(
    line({
      type: 'session',
      version: 4,
      id: session.id,
      createdAt: T0,
      cwd,
      isSeeded: false,
      delegationDepth: 0,
      agentPreset: 'standard',
    }),
  )
  push({ type: 'session/title', data: { title: session.title, messageSeqs: [], source: { kind: 'user' } } })

  session.turns.forEach((turn, index) => {
    const turnNumber = index + 1
    push({
      type: 'turn/start',
      data: { turn: turnNumber },
    })
    push({
      type: 'user/message',
      data: {
        id: `${session.id}-user-${String(turnNumber)}`,
        role: 'user',
        content: [{ type: 'text', text: turn.user }],
        source: { kind: 'user' },
      },
      surfaceOp: 'append',
    })
    const tools = (turn.tools ?? []).map((tool, toolIndex) => ({
      ...tool,
      callId: `${session.id}-call-${String(turnNumber)}-${String(toolIndex + 1)}`,
      args: JSON.stringify(tool.arguments),
    }))

    // Step 1 carries the tool work; step 2 is the reply body. Every tool/call
    // must be advertised by an assistant/message first, otherwise the session
    // format decoder rejects the transcript.
    push({ type: 'step/start', data: { turn: turnNumber, step: 1 } })
    if (tools.length > 0) {
      push({
        type: 'assistant/message',
        data: {
          turn: turnNumber,
          step: 1,
          message: {
            id: `${session.id}-assistant-${String(turnNumber)}-tools`,
            role: 'assistant',
            content: tools.map((tool) => ({
              type: 'tool-call',
              id: tool.callId,
              name: tool.name,
              arguments: tool.args,
            })),
            source: { kind: 'model', provider: 'preview-fixture', model: 'demo' },
          },
          stream: [],
        },
        surfaceOp: 'append',
      })
      for (const tool of tools) {
        push({
          type: 'tool/call',
          data: { turn: turnNumber, step: 1, callId: tool.callId, name: tool.name, arguments: tool.args },
        })
        push({
          type: 'tool/result',
          data: {
            turn: turnNumber,
            step: 1,
            message: {
              id: `${tool.callId}-result`,
              role: 'tool',
              toolCallId: tool.callId,
              source: { kind: 'tool', callId: tool.callId },
              content: [{ type: 'text', text: tool.result }],
              isError: false,
            },
          },
          surfaceOp: 'append',
        })
      }
      push({ type: 'step/end', data: { turn: turnNumber, step: 1 } })
    }

    if (turn.todos !== undefined) push({ type: 'todo/write', data: { todos: turn.todos } })

    push({ type: 'step/start', data: { turn: turnNumber, step: 2 } })
    push({
      type: 'assistant/message',
      data: {
        turn: turnNumber,
        step: 2,
        message: {
          id: `${session.id}-assistant-${String(turnNumber)}`,
          role: 'assistant',
          content: [{ type: 'text', text: turn.assistant }],
          source: { kind: 'model', provider: 'preview-fixture', model: 'demo' },
        },
        stream: [],
      },
      surfaceOp: 'append',
    })
    push({ type: 'step/end', data: { turn: turnNumber, step: 2 } })
    push({ type: 'turn/end', data: { turn: turnNumber, reason: { kind: 'completed' } } })
  })

  return lines.join('')
}

/** Session directory naming used by the JSONL persistence: `/a/b` -> `--a-b--`. */
const sessionDir = (cwd) => `-${cwd.replaceAll('/', '-')}--`

const json = (value) => `${JSON.stringify(value, null, 2)}\n`

/** Toy repositories the sessions point at, so the file tree has something to show. */
const WORKSPACE_FILES = {
  'acme-web': {
    'package.json': json({ name: 'acme-web', private: true, scripts: { test: 'vitest run' } }),
    'src/checkout/submit.ts': [
      "import { api } from '../api/client.ts'",
      '',
      'export interface CheckoutInput {',
      '  cartId: string',
      '  amount: number',
      '}',
      '',
      '/** Submit an order once per idempotency key; a retry reuses the same key. */',
      'export async function submitOrder(input: CheckoutInput, idempotencyKey: string) {',
      '  const order = await api.createOrder({ ...input, idempotencyKey })',
      '  return api.payOrder(order.id, { idempotencyKey })',
      '}',
      '',
    ].join('\n'),
    'src/checkout/discount.ts': [
      'export interface DiscountRule {',
      '  threshold: number',
      '  amount: number',
      '}',
      '',
      'export function discountFor(total: number, rules: readonly DiscountRule[]): number {',
      '  const hit = rules.filter((rule) => total >= rule.threshold).at(-1)',
      '  return hit?.amount ?? 0',
      '}',
      '',
    ].join('\n'),
    'tests/checkout.test.ts': [
      "import { expect, test } from 'vitest'",
      "import { submitOrder } from '../src/checkout/submit.ts'",
      '',
      "test('弱网重试只产生一笔订单', async () => {",
      '  const calls: string[] = []',
      "  const order = await submitOrder({ cartId: 'cart-1', amount: 199 }, 'key-1')",
      '  expect(calls).toHaveLength(1)',
      '  expect(order).toBeDefined()',
      '})',
      '',
    ].join('\n'),
  },
  'acme-api': {
    'package.json': json({ name: 'acme-api', private: true, scripts: { test: 'vitest run' } }),
    'src/routes/orders.ts': [
      "import { idempotency } from '../idempotency/store.ts'",
      '',
      'export async function createOrderRoute(input: OrderInput, key: string) {',
      '  const seen = await idempotency.get(key)',
      '  if (seen !== undefined) return seen.response',
      '  const response = await createOrder(input)',
      '  await idempotency.put(key, response)',
      '  return response',
      '}',
      '',
    ].join('\n'),
    'src/consumer/batch.ts': [
      'export async function drain(consumer: Consumer, stock: StockClient) {',
      '  const batch = await consumer.poll({ maxRecords: 10, maxWaitMs: 200 })',
      '  await Promise.all(batch.map((record) => stock.reserve(record.sku, record.quantity)))',
      '  await consumer.commit(batch.at(-1)?.offset)',
      '}',
      '',
    ].join('\n'),
  },
  'acme-infra': {
    'deploy/web.yaml': ['channel: rc', 'replicas: 20', 'canary: 10', 'healthCheck: /healthz', ''].join('\n'),
    'deploy/api.yaml': ['channel: stable', 'replicas: 8', 'canary: 0', ''].join('\n'),
    'scripts/release.mjs': [
      '#!/usr/bin/env node',
      "import { readFileSync } from 'node:fs'",
      '',
      'const channel = process.argv.includes("--channel") ? process.argv[process.argv.indexOf("--channel") + 1] : "stable"',
      'const canary = process.argv.includes("--canary") ? Number(process.argv[process.argv.indexOf("--canary") + 1]) : 0',
      'process.stdout.write(`release: ${String(canary)}% canary on ${channel}\\n`)',
      '',
    ].join('\n'),
  },
}

/**
 * Write the demo trees.
 * @param root - Directory that will receive `home/` and `workspace/`.
 * @returns The two mount directories, ready for the packer.
 */
/** Every transcript row is one event, so the last seq is the row count minus one. */
const sessionTranscriptSeq = (session) => (sessionTranscript(session, `${WORKSPACE_ROOT}/${session.workspace}`).split('\n').length - 2)

export function stampDemoFixture(root) {
  rmSync(root, { recursive: true, force: true })
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const write = (base, relative, content) => {
    const target = join(base, relative)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }

  for (const [slug, files] of Object.entries(WORKSPACE_FILES)) {
    for (const [relative, content] of Object.entries(files)) write(join(workspace, slug), relative, content)
  }

  const sessionsByWorkspace = new Map(WORKSPACES.map((entry) => [entry.slug, []]))
  for (const session of SESSIONS) {
    const cwd = `${WORKSPACE_ROOT}/${session.workspace}`
    sessionsByWorkspace.get(session.workspace).push(session.id)
    write(home, join('sessions', sessionDir(cwd), session.id, 'session.v4.jsonl'), sessionTranscript(session, cwd))
    write(
      home,
      join('storages/dev_kit_session_task_states/states', `${session.id}.json`),
      json({
        version: 1,
        record: {
          sessionId: session.id,
          state: session.state,
          updatedAt: T0,
          schemaVersion: 1,
          revision: `${session.id}-revision`,
        },
      }),
    )
  }

  // The session list reads titles from the projection cache; without it every
  // row falls back to "Untitled". Only the title row is needed here.
  write(
    home,
    'storages/session_projcache.json',
    json({
      unit: { name: 'session_projcache', version: 7 },
      global: null,
      tables: {
        sessions: Object.fromEntries(
          SESSIONS.map((session) => [
            session.id,
            {
              identity: {
                formatVersion: 4,
                createdAt: T0,
                cwd: `${WORKSPACE_ROOT}/${session.workspace}`,
                isSeeded: false,
                inheritedEventCount: 0,
              },
              rows: {
                title: { ver: 1, seq: sessionTranscriptSeq(session), val: session.title },
                sessionListMetadata: {
                  ver: 1,
                  seq: sessionTranscriptSeq(session),
                  val: { blank: false, lastPromptAt: T0 },
                },
              },
            },
          ]),
        ),
      },
    }),
  )

  write(
    home,
    'storages/workspace.json',
    json({
      unit: { name: 'workspace', version: 2 },
      global: {
        initialized: true,
        workspaceIds: WORKSPACES.map((entry) => entry.id),
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
      tables: {
        workspaces: Object.fromEntries(
          WORKSPACES.map((entry) => [
            entry.id,
            {
              path: `${WORKSPACE_ROOT}/${entry.slug}`,
              title: entry.title,
              sessionIds: sessionsByWorkspace.get(entry.slug),
              createdAt: new Date(T0).toISOString(),
              updatedAt: new Date(T0).toISOString(),
            },
          ]),
        ),
      },
    }),
  )

  for (const entry of WORKSPACES) {
    const taskSets = entry.taskSets.map(({ name, description }, index) => ({
      id: taskSetId(entry, name),
      name,
      description,
      createdAt: T0 + index,
      updatedAt: T0 + index,
    }))
    const assignments = SESSIONS.filter((session) => session.workspace === entry.slug && session.taskSet !== undefined).map(
      (session) => ({
        workspaceId: entry.id,
        sessionId: session.id,
        taskSetId: taskSetId(entry, session.taskSet),
        source: 'manual',
        locked: false,
        reason: '',
        revision: 1,
        updatedAt: T0,
      }),
    )
    write(
      home,
      join('storages/dev_kit_session_organization/workspaces', `${Buffer.from(entry.id).toString('base64url')}.json`),
      json({
        version: 1,
        record: {
          schemaVersion: 1,
          workspaceId: entry.id,
          classificationEnabled: true,
          revision: `${entry.slug}-revision`,
          rosterRevision: assignments.length,
          taskSets,
          assignments,
          sessionOrder: [],
          audit: [],
          idempotencyTail: [],
        },
      }),
    )
  }

  return { home, workspace }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = process.argv[2]
  if (out === undefined) throw new Error('usage: demo-data.mjs <out dir>')
  const trees = stampDemoFixture(out)
  process.stdout.write(`demo fixture: ${trees.home} + ${trees.workspace}\n`)
}