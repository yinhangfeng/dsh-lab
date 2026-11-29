import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MaintenanceJournal, planIdFor, type MaintenanceRecord } from '../../src/maintenance/journal.js'

const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})
async function directory(): Promise<string> {
  const created = await mkdtemp(join(tmpdir(), 'dsh-idle-restart-'))
  directories.push(created)
  return created
}
function record(id: string, startedAt: string, status: MaintenanceRecord['status'] = 'planned'): MaintenanceRecord {
  return { plan_id: id, kind: 'idle-restart', started_at: startedAt, status, steps: [] }
}

describe('planIdFor', () => {
  it('is sortable, unique per pid and file-name safe', () => {
    const id = planIdFor(new Date('2026-11-21T02:30:00Z'), 4242)
    expect(id).toBe('dsh-idle-restart-20261121T023000Z-4242')
    expect(id).toMatch(/^[A-Za-z0-9-]+$/)
  })
})

describe('MaintenanceJournal', () => {
  it('reads back a written plan', async () => {
    const journal = new MaintenanceJournal(await directory())
    await journal.writePlan(record('p1', '2026-11-21T02:30:00.000Z'))
    await expect(journal.readPendingPlan()).resolves.toMatchObject({ plan_id: 'p1', status: 'planned' })
  })

  it('returns the newest plan', async () => {
    const journal = new MaintenanceJournal(await directory())
    await journal.writePlan(record('older', '2026-11-20T02:30:00.000Z'))
    await journal.writePlan(record('newer', '2026-11-21T02:30:00.000Z'))
    await expect(journal.readPendingPlan()).resolves.toMatchObject({ plan_id: 'newer' })
  })

  it('moves a completed plan into the journal and drops the intent', async () => {
    const root = await directory()
    const journal = new MaintenanceJournal(root)
    await journal.writePlan(record('p1', '2026-11-21T02:30:00.000Z'))
    await journal.completePlan(record('p1', '2026-11-21T02:30:00.000Z', 'completed'))
    await expect(journal.readPendingPlan()).resolves.toBeUndefined()
    const saved = JSON.parse(await readFile(join(root, 'journal', 'p1.json'), 'utf8')) as MaintenanceRecord
    expect(saved.status).toBe('completed')
    await expect(journal.recent()).resolves.toHaveLength(1)
  })

  it('returns the most recent outcomes first and respects the limit', async () => {
    const journal = new MaintenanceJournal(await directory())
    for (const [id, at] of [
      ['a', '2026-11-19T02:30:00.000Z'],
      ['b', '2026-11-20T02:30:00.000Z'],
      ['c', '2026-11-21T02:30:00.000Z'],
    ] as const) {
      await journal.completePlan(record(id, at, 'completed'))
    }
    await expect(journal.recent(2)).resolves.toMatchObject([{ plan_id: 'c' }, { plan_id: 'b' }])
  })

  it('treats missing directories as empty', async () => {
    const journal = new MaintenanceJournal(join(await directory(), 'absent'))
    await expect(journal.readPendingPlan()).resolves.toBeUndefined()
    await expect(journal.recent()).resolves.toEqual([])
  })

  it('ignores corrupt or foreign files', async () => {
    const root = await directory()
    await mkdir(join(root, 'plans'), { recursive: true })
    await writeFile(join(root, 'plans', 'broken.json'), '{not json', 'utf8')
    await writeFile(join(root, 'plans', 'foreign.json'), JSON.stringify({ hello: 'world' }), 'utf8')
    await writeFile(join(root, 'plans', 'notes.txt'), 'ignored', 'utf8')
    const journal = new MaintenanceJournal(root)
    await expect(journal.readPendingPlan()).resolves.toBeUndefined()
  })

  it('appends decision lines and rotates past the ceiling', async () => {
    const root = await directory()
    const journal = new MaintenanceJournal(root)
    await journal.appendDecision('2026-11-21T02:00:00.000Z wait busy:agent-running')
    const path = join(root, 'idle-restart.log')
    expect(await readFile(path, 'utf8')).toContain('wait busy:agent-running')
    await writeFile(path, 'x'.repeat(256 * 1024 + 1), 'utf8')
    await journal.appendDecision('2026-11-21T02:01:00.000Z restart idle-window')
    expect(await readFile(path, 'utf8')).toBe('2026-11-21T02:01:00.000Z restart idle-window\n')
    expect(await readFile(`${path}.1`, 'utf8')).toHaveLength(256 * 1024 + 1)
  })

  it('surfaces a write failure instead of pretending success', async () => {
    const root = await directory()
    const blocked = join(root, 'plans')
    await writeFile(blocked, 'not a directory', 'utf8')
    const journal = new MaintenanceJournal(root)
    await expect(journal.writePlan(record('p1', '2026-11-21T02:30:00.000Z'))).rejects.toBeTruthy()
  })
})
