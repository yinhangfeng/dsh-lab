import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RPX_LIMITS } from '../../src/rpx/types.ts'

const fs = vi.hoisted(() => ({ stat: vi.fn(), lstat: vi.fn(), open: vi.fn(), opendir: vi.fn() }))
vi.mock('node:fs/promises', () => fs)
import {
  isInside,
  parseDashboardPanel,
  parseRegistryRecord,
  readRpxState,
  rpxPath,
  servicesFor,
  type RpxRecord,
} from '../../src/rpx/inspect.ts'

const UID = 'a'.repeat(32)

describe('parseRegistryRecord', () => {
  it('accepts a record with a hostname and derives an https preview', () => {
    expect(parseRegistryRecord({ uid: UID, id: 'web', to: 'web.localhost', cwd: '/repo/app' })).toEqual({
      uid: UID,
      id: 'web',
      to: 'web.localhost',
      url: 'https://web.localhost',
      cwd: '/repo/app',
    })
  })

  it('surfaces only whitelisted kind/persistence instead of guessing them', () => {
    expect(parseRegistryRecord({ uid: UID, cwd: '/repo', kind: 'static', persistence: 'persistent' })).toMatchObject({
      kind: 'static',
      persistence: 'persistent',
    })
    // 非法或未知取值按「不知道」丢弃，但记录本身仍然有效。
    for (const kind of ['dynamic', 'STATIC', '', 42, null, {}])
      expect(parseRegistryRecord({ uid: UID, cwd: '/repo', kind })).not.toHaveProperty('kind')
    for (const persistence of ['forever', 'Persistent', '', 42, null])
      expect(parseRegistryRecord({ uid: UID, cwd: '/repo', persistence })).not.toHaveProperty('persistence')
  })

  it('falls back to the resolved dedicated listener', () => {
    const record = parseRegistryRecord({
      uid: UID,
      listen: { protocol: 'https', address: 'auto', resolvedAddress: '192.168.1.10', resolvedPort: 8200 },
      cwd: '/repo',
    })
    expect(record?.url).toBe('https://192.168.1.10:8200')
    expect(record?.to).toBeNull()
  })

  it('refuses to invent an address for unresolved or wildcard listeners', () => {
    for (const listen of [
      { address: 'auto', port: 'auto' },
      { resolvedAddress: '0.0.0.0', resolvedPort: 8200 },
      { resolvedAddress: '::', resolvedPort: 8200 },
    ]) {
      expect(parseRegistryRecord({ uid: UID, listen, cwd: '/repo' })?.url).toBeNull()
    }
  })

  it('drops records without a plausible uid instead of guessing one', () => {
    expect(parseRegistryRecord({ id: 'web', to: 'web.localhost' })).toBeUndefined()
    expect(parseRegistryRecord({ uid: 'not-a-uid' })).toBeUndefined()
    expect(parseRegistryRecord(null)).toBeUndefined()
    expect(parseRegistryRecord('x')).toBeUndefined()
  })

  it('keeps legitimate missing/null cwd but rejects explicitly malformed cwd', () => {
    expect(parseRegistryRecord({ uid: UID })?.cwd).toBeNull()
    expect(parseRegistryRecord({ uid: UID, cwd: null })?.cwd).toBeNull()
    for (const cwd of [42, {}, [], '', 'apps/web', '/repo\0secret', '/repo\nsecret', '/repo\u0085secret'])
      expect(parseRegistryRecord({ uid: UID, cwd })).toBeUndefined()
  })

  it('rejects unsafe to targets and listener ports instead of inventing clickable links', () => {
    for (const to of [
      'user:password@box',
      '@box',
      '0.0.0.0',
      '[::]',
      '*',
      '*.localhost',
      'box:0',
      'box:65536',
      'box/path',
      'box?x=1',
      'box\n',
    ])
      expect(parseRegistryRecord({ uid: UID, to })?.url).toBeNull()
    expect(parseRegistryRecord({ uid: UID, to: 'user:password@box' })?.to).toBeNull()
    for (const resolvedPort of [0, -1, 1.5, 65536, NaN, '8200'])
      expect(parseRegistryRecord({ uid: UID, listen: { resolvedAddress: 'box', resolvedPort } })?.url).toBeNull()
    for (const resolvedAddress of ['box/path', 'user@box', 'box:9000', '[::]', '::', 'box\n'])
      expect(parseRegistryRecord({ uid: UID, listen: { resolvedAddress, resolvedPort: 8200 } })?.url).toBeNull()
    expect(
      parseRegistryRecord({ uid: UID, listen: { protocol: 'ftp', resolvedAddress: 'box', resolvedPort: 8200 } })?.url,
    ).toBeNull()
  })

  it('brackets IPv6 dedicated listeners and preserves valid HTTP(S) boundaries', () => {
    for (const resolvedAddress of ['::1', '[::1]'])
      expect(
        parseRegistryRecord({ uid: UID, listen: { protocol: 'http', resolvedAddress, resolvedPort: 65535 } })?.url,
      ).toBe('http://[::1]:65535')
    expect(parseRegistryRecord({ uid: UID, to: '[::1]:8200' })?.url).toBe('https://[::1]:8200')
  })
})

describe('parseDashboardPanel', () => {
  it('takes the first usable management url', () => {
    expect(parseDashboardPanel({ management: { urls: ['not-a-url', 'https://box:7777'] } })).toBe('https://box:7777')
  })

  it('skips credential, control, wildcard, invalid port and non-HTTP(S) URLs', () => {
    const invalid = [
      'https://user:password@box',
      'https://@box',
      'https:////@box',
      'https:///box',
      'https://box\\path',
      'https://box\n:7777',
      'https://box\u0085',
      'https://box:0',
      'https://box:65536',
      'https://::1:7777',
      'https://[::]',
      'https://0.0.0.0',
      'https://*.localhost',
      'javascript:alert(1)',
      'ftp://box',
      ' https://box',
    ]
    for (const url of invalid) expect(parseDashboardPanel({ management: { urls: [url] } })).toBeNull()
    expect(parseDashboardPanel({ management: { urls: [...invalid, 'http://[::1]:7777/panel?x=1'] } })).toBe(
      'http://[::1]:7777/panel?x=1',
    )
    expect(parseDashboardPanel({ management: { urls: ['https://box:1', 'https://other'] } })).toBe('https://box:1')
  })

  it('returns null when the publication is missing or malformed', () => {
    expect(parseDashboardPanel(undefined)).toBeNull()
    expect(parseDashboardPanel({})).toBeNull()
    expect(parseDashboardPanel({ management: { urls: 'https://box:7777' } })).toBeNull()
  })
})

describe('isInside', () => {
  it('matches the directory itself and anything below it', () => {
    expect(isInside('/repo', '/repo')).toBe(true)
    expect(isInside('/repo/apps/web', '/repo')).toBe(true)
  })

  it('does not match a sibling that merely shares a prefix', () => {
    expect(isInside('/repo-other', '/repo')).toBe(false)
    expect(isInside('/other', '/repo')).toBe(false)
  })
})

describe('servicesFor', () => {
  const records: RpxRecord[] = [
    { uid: 'a'.repeat(32), id: 'web', to: 'web.localhost', url: 'https://web.localhost', cwd: '/repo/apps/web' },
    { uid: 'b'.repeat(32), id: 'api', to: null, url: null, cwd: '/repo/apps/api' },
    { uid: 'c'.repeat(32), id: 'other', to: null, url: null, cwd: '/elsewhere' },
  ]

  it('keeps only services whose cwd sits inside the checkout', () => {
    expect(servicesFor('/repo', records).map((service) => service.id)).toEqual(['web', 'api'])
  })

  it('does not claim services from a neighbouring checkout', () => {
    expect(servicesFor('/repo/apps/web', records).map((service) => service.id)).toEqual(['web'])
  })

  it('ignores records whose cwd is unknown', () => {
    expect(servicesFor('/repo', [{ uid: 'd'.repeat(32), id: 'x', to: null, url: null, cwd: null }])).toEqual([])
  })

  it('keeps the registry kind/persistence on the derived service', () => {
    const [service] = servicesFor('/repo', [
      { uid: UID, id: 'web', to: null, url: null, cwd: '/repo/apps/web', kind: 'static', persistence: 'ephemeral' },
    ])
    expect(service).toMatchObject({ kind: 'static', persistence: 'ephemeral' })
  })

  it('deduplicates uid and caps service count', () => {
    expect(servicesFor('/repo', [records[0]!, records[0]!])).toHaveLength(1)
    const many = Array.from({ length: 50 }, (_, index) => ({
      ...records[0]!,
      uid: index.toString(16).padStart(32, '0'),
    }))
    expect(servicesFor('/repo', many)).toHaveLength(RPX_LIMITS.servicesPerDirectory)
  })
})

describe('path input validation', () => {
  it('normalizes bounded absolute paths and rejects control/relative/oversized input', () => {
    expect(rpxPath('/repo/app/../')).toBe('/repo')
    expect(rpxPath('repo')).toBeUndefined()
    for (const control of ['\0', '\n', '\r', '\t', '\x1f', '\x7f', '\x85', '\x9f'])
      expect(rpxPath(`/repo${control}secret`)).toBeUndefined()
    expect(rpxPath(42)).toBeUndefined()
    expect(rpxPath('/' + 'a'.repeat(RPX_LIMITS.pathCharacters - 1))).toBeDefined()
    expect(rpxPath('/' + 'a'.repeat(RPX_LIMITS.pathCharacters))).toBeUndefined()
    expect(isInside('/repo/..safe', '/repo')).toBe(true)
    expect(isInside('/repo-other', '/repo/')).toBe(false)
  })
})

function fileHandle(text: string, reportedSize = Buffer.byteLength(text)) {
  const source = Buffer.from(text)
  return {
    stat: vi.fn(async () => ({ isFile: () => true, size: reportedSize })),
    read: vi.fn(async (target: Buffer, offset: number, length: number, position: number) => {
      const bytesRead = Math.min(length, Math.max(0, source.length - position))
      source.copy(target, offset, position, position + bytesRead)
      return { bytesRead }
    }),
    close: vi.fn(async () => {}),
  }
}
function entries(names: string[]) {
  return (async function* () {
    for (const name of names) yield { name, isFile: () => true }
  })()
}
function absent() {
  return Object.assign(new Error('absent'), { code: 'ENOENT' })
}

describe('readRpxState bounded read-only inspection', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    fs.stat.mockResolvedValue({ isDirectory: () => true })
    fs.lstat.mockResolvedValue({ isDirectory: () => true })
    fs.opendir.mockImplementation(async () => entries([]))
    fs.open.mockRejectedValue(absent())
  })

  it('distinguishes missing, invalid and unreadable state/registry directories', async () => {
    fs.stat.mockRejectedValueOnce(absent())
    await expect(readRpxState('/state')).resolves.toEqual({ present: false, records: [], panelUrl: null })
    fs.stat.mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }))
    await expect(readRpxState('/state')).rejects.toThrow('unavailable')
    fs.stat.mockResolvedValueOnce({ isDirectory: () => false })
    await expect(readRpxState('/state')).rejects.toThrow('not a directory')
    fs.lstat.mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }))
    await expect(readRpxState('/state')).rejects.toThrow('registry is unavailable')
    fs.lstat.mockResolvedValueOnce({ isDirectory: () => false })
    await expect(readRpxState('/state')).rejects.toThrow('registry is not a directory')
  })

  it('rejects invalid state paths before stat/open/opendir', async () => {
    for (const path of [
      'relative',
      '/state\0secret',
      '/state\u0085secret',
      '/' + 'a'.repeat(RPX_LIMITS.pathCharacters),
    ])
      await expect(readRpxState(path)).rejects.toThrow('Invalid RPX state directory')
    for (const probe of [fs.stat, fs.lstat, fs.open, fs.opendir]) expect(probe).not.toHaveBeenCalled()
  })

  it('marks malformed cwd records partial while preserving legal missing cwd records', async () => {
    fs.opendir.mockImplementation(async () => entries(['invalid.json', 'legacy.json']))
    fs.open.mockImplementation(async (path: string) => {
      if (path.endsWith('dashboard.json')) throw absent()
      return fileHandle(
        JSON.stringify(
          path.endsWith('invalid.json') ? { uid: UID, cwd: 42 } : { uid: 'b'.repeat(32), to: 'legacy.localhost' },
        ),
      )
    })
    expect(await readRpxState('/state')).toMatchObject({
      present: true,
      records: [{ uid: 'b'.repeat(32), cwd: null }],
      issues: ['registry-entry-invalid'],
    })
  })

  it('reads only JSON definitions, removes commands and deduplicates uid', async () => {
    fs.opendir.mockImplementation(async () => entries(['b.json', 'ignore.txt', 'a.json']))
    fs.open.mockImplementation(async (path: string) => {
      if (path.endsWith('dashboard.json')) throw absent()
      return fileHandle(JSON.stringify({ uid: UID, cwd: '/repo', command: 'SECRET NOT IN WIRE', id: 'web' }))
    })
    const summary = await readRpxState('/state')
    expect(summary.records).toHaveLength(1)
    expect(summary.records[0]?.cwd).toBe('/repo')
    expect(JSON.stringify(summary)).not.toContain('SECRET')
    expect(fs.open.mock.calls.map(([path]) => path)).toEqual([
      '/state/dashboard.json',
      '/state/registry.d/a.json',
      '/state/registry.d/b.json',
    ])
  })

  it('counts bad JSON toward the total scan budget, and does not describe failures as empty', async () => {
    let yielded = 0
    fs.opendir.mockImplementation(async () =>
      (async function* () {
        for (let index = 0; index < 10_000; index++) {
          yielded++
          yield { name: `${index}.json`, isFile: () => true }
        }
      })(),
    )
    fs.open.mockImplementation(async (path: string) => {
      if (path.endsWith('dashboard.json')) throw absent()
      return fileHandle('{broken')
    })
    const summary = await readRpxState('/state')
    expect(summary.records).toEqual([])
    expect(summary.issues).toEqual(expect.arrayContaining(['registry-entry-invalid', 'registry-limit']))
    expect(yielded).toBe(RPX_LIMITS.registryEntries + 1)
    expect(fs.open).toHaveBeenCalledTimes(RPX_LIMITS.registryEntries + 1)
  })

  it('counts non-JSON entries toward the same budget and reports opendir failure', async () => {
    fs.opendir.mockImplementationOnce(async () => entries(Array.from({ length: 2000 }, (_, index) => `${index}.txt`)))
    expect((await readRpxState('/state')).issues).toEqual(['registry-limit'])
    expect(fs.open).toHaveBeenCalledTimes(1)
    fs.opendir.mockRejectedValueOnce(new Error('EACCES'))
    await expect(readRpxState('/state')).rejects.toThrow('EACCES')
  })

  it('sizes dashboard and registry buffers to the observed file size, not the 256 KiB cap', async () => {
    const dashboard = JSON.stringify({ management: { urls: ['https://box:7777'] } })
    const record = JSON.stringify({ uid: UID, cwd: '/repo', id: 'web' })
    const dashboardHandle = fileHandle(dashboard)
    const recordHandles = Array.from({ length: 64 }, () => fileHandle(record))
    fs.opendir.mockImplementation(async () => entries(recordHandles.map((_, index) => `${index}.json`)))
    let next = 0
    fs.open.mockImplementation(async (path: string) =>
      path.endsWith('dashboard.json') ? dashboardHandle : recordHandles[next++]!,
    )
    const result = await readRpxState('/state')
    expect(result.panelUrl).toBe('https://box:7777')
    expect(result.records).toHaveLength(1)
    expect(result.issues).toBeUndefined()
    const handles = [dashboardHandle, ...recordHandles]
    const allocatedBytes = handles.reduce((total, handle) => total + handle.read.mock.calls[0]![0].byteLength, 0)
    expect(allocatedBytes).toBe(Buffer.byteLength(dashboard) + 1 + 64 * (Buffer.byteLength(record) + 1))
    for (const handle of handles) expect(handle.close).toHaveBeenCalledOnce()
  })

  it('reads a file that grows within the cap completely, including a split UTF-8 sequence', async () => {
    const text = JSON.stringify({ uid: UID, cwd: '/repo', id: '网页服务' })
    const handle = fileHandle(text, 1)
    const read = handle.read.getMockImplementation()!
    handle.read.mockImplementation((target, offset, length, position) =>
      read(target, offset, Math.min(length, 3), position),
    )
    fs.opendir.mockImplementation(async () => entries(['a.json']))
    fs.open.mockImplementation(async (path: string) => {
      if (path.endsWith('dashboard.json')) throw absent()
      return handle
    })
    const result = await readRpxState('/state')
    expect(result.records[0]?.id).toBe('网页服务')
    expect(result.issues).toBeUndefined()
    expect(handle.read.mock.calls[0]![0].byteLength).toBe(2)
    expect(handle.close).toHaveBeenCalledOnce()
  })

  it('does not accept a valid JSON prefix when a growing file adds invalid trailing data', async () => {
    const prefix = JSON.stringify({ uid: UID, cwd: '/repo' })
    const handle = fileHandle(prefix + ' '.repeat(100) + 'invalid', Buffer.byteLength(prefix))
    fs.opendir.mockImplementation(async () => entries(['a.json']))
    fs.open.mockImplementation(async (path: string) => {
      if (path.endsWith('dashboard.json')) throw absent()
      return handle
    })
    const result = await readRpxState('/state')
    expect(result.records).toEqual([])
    expect(result.issues).toEqual(['registry-entry-invalid'])
    expect(handle.close).toHaveBeenCalledOnce()
  })

  it('accepts the exact byte cap and refuses an oversized stat before reading', async () => {
    const json = JSON.stringify({ uid: UID, cwd: '/repo' })
    const handle = fileHandle(json.padEnd(RPX_LIMITS.registryBytes, ' '), 0)
    fs.opendir.mockImplementation(async () => entries(['a.json']))
    fs.open.mockImplementation(async (path: string) => {
      if (path.endsWith('dashboard.json')) throw absent()
      return handle
    })
    expect((await readRpxState('/state')).records).toHaveLength(1)
    expect(Math.max(...handle.read.mock.calls.map(([buffer]) => buffer.byteLength))).toBe(RPX_LIMITS.registryBytes + 1)
    expect(handle.close).toHaveBeenCalledOnce()
    handle.read.mockClear()
    handle.stat.mockResolvedValue({ isFile: () => true, size: RPX_LIMITS.registryBytes + 1 })
    expect((await readRpxState('/state')).issues).toEqual(['registry-entry-invalid'])
    expect(handle.read).not.toHaveBeenCalled()
    expect(handle.close).toHaveBeenCalledTimes(2)
  })

  it('bounds bytes even if file grows after stat, and always closes handles', async () => {
    const handle = fileHandle('x'.repeat(RPX_LIMITS.registryBytes + 200), 1)
    fs.opendir.mockImplementation(async () => entries(['a.json']))
    fs.open.mockImplementation(async (path: string) => {
      if (path.endsWith('dashboard.json')) throw absent()
      return handle
    })
    expect((await readRpxState('/state')).issues).toEqual(['registry-entry-invalid'])
    expect(handle.read.mock.calls[0]?.[2]).toBe(2)
    expect(handle.read.mock.calls.reduce((total, [, , requested]) => total + requested, 0)).toBe(
      RPX_LIMITS.registryBytes + 1,
    )
    expect(Math.max(...handle.read.mock.calls.map(([buffer]) => buffer.byteLength))).toBe(RPX_LIMITS.registryBytes + 1)
    expect(handle.close).toHaveBeenCalledTimes(1)
  })

  it('marks malformed dashboard and refuses non-file registry entries without opening them', async () => {
    fs.open.mockResolvedValue(fileHandle('{broken'))
    fs.opendir.mockImplementation(async () =>
      (async function* () {
        yield { name: 'symlink.json', isFile: () => false }
      })(),
    )
    const summary = await readRpxState('/state')
    expect(summary.issues).toEqual(['dashboard-invalid', 'registry-entry-invalid'])
    expect(fs.open).toHaveBeenCalledTimes(1)
  })
})
