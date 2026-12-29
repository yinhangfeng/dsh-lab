#!/usr/bin/env node
/* 给 shots 实例的演示会话分好类：按 fixture 产出的工作区建三类任务集并归位。 */
import { readFile } from 'node:fs/promises'

const ORIGIN = 'http://127.0.0.1:3090'
const fixture = JSON.parse(await readFile('/tmp/dsh-shots-fixture.json', 'utf8'))
const [web, api, infra] = fixture.workspaces

/** 工作区 → 分类 → 会话。顺序就是分类在侧栏里的顺序。 */
const PLAN = [
  {
    workspaceId: web,
    categories: ['进行中', '待评审', '待验证'],
    sessions: {
      'shots-checkout-duplicate': '进行中',
      'shots-discount-pure': '待评审',
      'shots-vitest-timeout': '待验证',
    },
  },
  {
    workspaceId: api,
    categories: ['进行中', '待评审'],
    sessions: { 'shots-offset-regress': '进行中', 'shots-idempotency-cases': '待评审' },
  },
  { workspaceId: infra, categories: ['待验证'], sessions: { 'shots-rc-channel': '待验证' } },
]

const token = process.argv[2]
if (!token) throw new Error('usage: organize.mjs <token>')

const boot = await fetch(`${ORIGIN}/?token=${token}`, { redirect: 'manual' })
const cookie = boot.headers
  .getSetCookie()
  .map((value) => value.split(';')[0])
  .join('; ')
if (!cookie) throw new Error(`no session cookie from ${boot.status}`)

async function call(method, path, payload) {
  const response = await fetch(`${ORIGIN}${path}`, {
    method,
    headers: { cookie, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status}: ${text.slice(0, 300)}`)
  return JSON.parse(text)
}

let requestId = 0
for (const plan of PLAN) {
  let { snapshot } = await call('GET', `/dev-kit/api/session-organization?workspaceId=${plan.workspaceId}`)
  if (snapshot.classificationEnabled !== true) {
    ;({ snapshot } = await call('POST', '/dev-kit/api/session-organization', {
      requestId: `shots-classify-${++requestId}`,
      action: 'set-workspace-classification',
      workspaceId: plan.workspaceId,
      enabled: true,
      expectedRevision: snapshot.revision,
    }))
  }
  const byName = new Map(snapshot.taskSets.map((set) => [set.name, set]))
  for (const name of plan.categories) {
    if (byName.has(name)) continue
    const result = await call('POST', '/dev-kit/api/session-organization', {
      requestId: `shots-create-${++requestId}`,
      action: 'create',
      workspaceId: plan.workspaceId,
      draft: { name, description: '' },
      expectedRosterRevision: snapshot.rosterRevision,
    })
    snapshot = result.snapshot
    for (const set of snapshot.taskSets) byName.set(set.name, set)
  }
  const order = await call('POST', '/dev-kit/api/session-organization', {
    requestId: `shots-reorder-${++requestId}`,
    action: 'reorder',
    workspaceId: plan.workspaceId,
    taskSetIds: plan.categories.map((name) => byName.get(name).id),
    expectedRosterRevision: snapshot.rosterRevision,
  })
  snapshot = order.snapshot
  for (const [sessionId, category] of Object.entries(plan.sessions)) {
    const target = byName.get(category).id
    const current = snapshot.assignments.find((item) => item.sessionId === sessionId)
    if (current?.taskSetId === target) continue
    // 每次 move 前取一次最新 revision：未分类的会话也会有自动归类记录。
    for (let attempt = 0; attempt < 2; attempt++) {
      const fresh = (await call('GET', `/dev-kit/api/session-organization?workspaceId=${plan.workspaceId}`)).snapshot
      const assignment = fresh.assignments.find((item) => item.sessionId === sessionId)
      try {
        const result = await call('POST', '/dev-kit/api/session-organization', {
          requestId: `shots-move-${++requestId}`,
          action: 'move',
          workspaceId: plan.workspaceId,
          sessionId,
          taskSetId: target,
          expectedAssignmentRevision: assignment?.revision ?? 0,
        })
        snapshot = result.snapshot
        break
      } catch (error) {
        if (attempt === 1) {
          console.error(
            `move failed: workspace=${plan.workspaceId} session=${sessionId} target=${target} revision=${assignment?.revision ?? 0}`,
          )
          throw error
        }
      }
    }
  }
  console.log(`${plan.workspaceId}: ${plan.categories.join(' / ')} → ${Object.keys(plan.sessions).length} 个会话`)
}
console.log('done')
