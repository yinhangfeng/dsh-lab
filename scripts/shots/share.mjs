#!/usr/bin/env node
/*
 * 把演示用的工作区在节点网络上共享出去：两侧用同一个 sharedId，跨节点会话列表才有内容。
 * 用法：node scripts/shots/share.mjs <url> <token> <dsh home> [sharedId...]
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const [url, token, home, ...only] = process.argv.slice(2)
if (!url || !token || !home) throw new Error('usage: share.mjs <url> <token> <dsh home> [sharedId...]')

/** 共享的逻辑 id 就是仓库名：两台机器上同一个仓库用同一个 id 对上。 */
const workspaceRoot = process.env.SHOTS_WORKSPACE_ROOT ?? join(homedir(), 'work')
const SHARES = [
  { path: join(workspaceRoot, 'acme-web'), sharedId: 'acme-web' },
  { path: join(workspaceRoot, 'acme-api'), sharedId: 'acme-api' },
  { path: join(workspaceRoot, 'acme-infra'), sharedId: 'acme-infra' },
]

const registry = JSON.parse(await readFile(`${home}/storages/workspace.json`, 'utf8'))
const workspaces = Object.entries(registry.tables.workspaces ?? {})

const boot = await fetch(`${url}/?token=${token}`, { redirect: 'manual' })
const cookie = boot.headers
  .getSetCookie()
  .map((value) => value.split(';')[0])
  .join('; ')
if (!cookie) throw new Error(`no session cookie from ${boot.status}`)

async function call(method, path, payload) {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: { cookie, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status}: ${text.slice(0, 300)}`)
  return text === '' ? {} : JSON.parse(text)
}

for (const share of SHARES) {
  if (only.length > 0 && !only.includes(share.sharedId)) continue
  const entry = workspaces.find(([, workspace]) => workspace.path === share.path)
  if (entry === undefined) {
    console.log(`skip ${share.sharedId}: no workspace at ${share.path}`)
    continue
  }
  await call('POST', '/dev-kit/api/network/workspaces', {
    workspaceId: entry[0],
    shared: true,
    sharedId: share.sharedId,
  })
  console.log(`${share.path} → sharedId ${share.sharedId}`)
}

const state = await call('GET', '/dev-kit/api/network/workspaces')
console.log(JSON.stringify(state, null, 2))
