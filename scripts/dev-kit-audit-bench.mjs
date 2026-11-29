#!/usr/bin/env node
/**
 * Dev Kit directory-activity hot-path benchmark (in-memory only).
 *
 * Reproduces the numbers in docs/reviews/2026-11-22-dev-kit-audit.md section 3.2:
 * `ActivityCollector` insert cost and `materializeHistory()` lookup cost as the
 * population grows.
 *
 * Precondition: the target package must be built (`lib/` present). From the repo
 * root run `pnpm --filter @vuact/dsh-dev-kit bundle`, or pass a package directory
 * that already contains a build:
 *
 *   node scripts/dev-kit-audit-bench.mjs
 *   node scripts/dev-kit-audit-bench.mjs ../dsh-lab@feat__dsh-outline-fork/packages/development/dsh-dev-kit
 *
 * Scope: every input uses a distinct path so nothing is compacted away. That is
 * the "unenriched burst" worst case (first hydration, many distinct checkouts),
 * not typical live traffic where adjacent same-checkout facts merge.
 */
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const packageDir = resolve(process.argv[2] ?? join(import.meta.dirname, '..', 'packages', 'development', 'dsh-dev-kit'))
const lib = join(packageDir, 'lib', 'directory-activity')
if (!existsSync(join(lib, 'activity.js'))) {
  console.error(`No build at ${lib}. Run \`pnpm --filter @vuact/dsh-dev-kit bundle\` first.`)
  process.exit(2)
}

const { ActivityCollector, initialActivity } = await import(pathToFileURL(join(lib, 'activity.js')).href)
const { materializeHistory } = await import(pathToFileURL(join(lib, 'history.js')).href)

const now = () => Number(process.hrtime.bigint()) / 1e6
const source = { sessionId: 'bench', workspaceRoot: '/w', inheritedEventCount: 0, sourceThroughSeq: 0, events: [] }

function collector() {
  return new ActivityCollector(initialActivity(source), 20000)
}

/** Feed `n` distinct-path call+result pairs; returns elapsed milliseconds. */
function feed(instance, cursor, n) {
  const started = now()
  for (let i = 0; i < n; i++) {
    const callId = `call-${cursor.seq}`
    const filePath = `/w/repo-${cursor.seq}/f.txt`
    instance.accept({
      seq: cursor.seq++,
      time: cursor.seq,
      type: 'tool/call',
      data: { callId, name: 'read', arguments: { file_path: filePath } },
    })
    instance.final(instance.calls.get(callId), { isError: false, value: { path: filePath } })
  }
  // One hydration batch settles once; compaction is no longer per event.
  instance.settle?.()
  return +(now() - started).toFixed(1)
}

function buildUp() {
  const instance = collector()
  const cursor = { seq: 0 }
  const rows = []
  for (const target of [1000, 2000, 4000, 8000, 16000]) {
    const ms = feed(instance, cursor, target - instance.state.facts.length)
    rows.push({ facts: instance.state.facts.length, ms })
  }
  return rows
}

function marginal() {
  const instance = collector()
  const cursor = { seq: 0 }
  const rows = []
  for (const population of [0, 2000, 4000, 8000, 16000]) {
    if (instance.state.facts.length < population) feed(instance, cursor, population - instance.state.facts.length)
    rows.push({ atFacts: population, msPer1000: feed(instance, cursor, 1000) })
  }
  return rows
}

const resolver = {
  async resolve(use) {
    return {
      path: use.path,
      inputPath: use.inputPath,
      presence: 'present',
      resolved: true,
      checkout: {
        id: `c-${use.path}`,
        repositoryId: `r-${use.path}`,
        repo: 'repo',
        branch: 'main',
        kind: 'primary',
        path: use.path,
        presence: 'present',
      },
    }
  },
}

/** The view a previous materialization published; the first run has no known directories. */
function previousView(n) {
  return {
    sessionId: `m-${n}`,
    label: 'seat',
    relation: 'seat',
    currentCwd: '/w',
    coverage: {
      status: 'complete',
      throughSeq: n,
      sourceThroughSeq: n,
      inheritedEventCount: 0,
      truncated: false,
      unknownExecutions: 0,
      unresolvedPaths: 0,
      notes: [],
    },
    directories: Array.from({ length: n }, (_, i) => ({
      id: `c-/w/repo-${i}`,
      repositoryId: `r-/w/repo-${i}`,
      repo: 'repo',
      branch: 'main',
      kind: 'primary',
      path: `/w/repo-${i}`,
      presence: 'present',
      firstSourceSeq: i,
      lastSourceSeq: i,
      uses: 1,
    })),
    history: [],
    unresolvedPaths: [],
    latestDirectoryIds: [],
  }
}

async function materialize() {
  const rows = []
  for (const n of [200, 400, 800, 1600, 3200]) {
    const state = initialActivity({ ...source, sessionId: `m-${n}` })
    for (let i = 0; i < n; i++) {
      state.facts.push({
        key: `k${i}`,
        sourceSeq: i,
        time: i,
        status: 'confirmed',
        incompleteShell: false,
        paths: [{ path: `/w/repo-${i}`, inputPath: `/w/repo-${i}`, evidence: 'file-path' }],
      })
    }
    // A repeated materialization carries the previous view, which is what exercises the
    // ancestor/identity lookups against a populated directory list.
    const previous = previousView(n)
    const started = now()
    const view = await materializeHistory(state, resolver, 10000, previous)
    rows.push({ facts: n, dirs: view.directories.length, ms: +(now() - started).toFixed(1) })
  }
  return rows
}

console.log(`package: ${packageDir}\n`)
console.log('accept() cumulative build-up (distinct paths, nothing compacts):')
console.table(buildUp())
console.log('accept() marginal cost of the next 1000 facts:')
console.table(marginal())
console.log('materializeHistory() over N distinct checkouts:')
console.table(await materialize())
