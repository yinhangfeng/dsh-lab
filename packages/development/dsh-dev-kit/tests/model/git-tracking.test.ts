import { describe, expect, it } from 'vitest'
import { parseCheckoutStatus } from '../../src/directory-activity/git-status.js'

const nul = String.fromCharCode(0),
  oid = 'a'.repeat(40)
const headers = (extra: string[] = [], id = oid, head = 'main') =>
  [`# branch.oid ${id}`, `# branch.head ${head}`, ...extra].join(nul) + nul

describe('porcelain v2 branch metadata without filenames or remote contact', () => {
  it.each([
    [0, 0, 'synced'],
    [2, 0, 'ahead'],
    [0, 3, 'behind'],
    [2, 3, 'diverged'],
  ] as const)('counts +%s -%s as %s independently of dirty files', (ahead, behind, state) => {
    const text = headers(['# branch.upstream origin/main', `# branch.ab +${ahead} -${behind}`])
    expect(parseCheckoutStatus(text)).toEqual({ state: 'clean', tracking: { state, ahead, behind } })
    expect(parseCheckoutStatus(text + '? PRIVATE_FILENAME' + nul)).toEqual({
      state: 'dirty',
      tracking: { state, ahead, behind },
    })
    expect(JSON.stringify(parseCheckoutStatus(text))).not.toContain('origin/main')
  })
  it('distinguishes no upstream, detached and unborn; none implies synchronized', () => {
    expect(parseCheckoutStatus(headers()).tracking).toEqual({ state: 'no-upstream' })
    expect(parseCheckoutStatus(headers([], oid, '(detached)')).tracking).toEqual({ state: 'detached' })
    expect(parseCheckoutStatus(headers([], '(initial)')).tracking).toEqual({ state: 'unborn' })
  })
  it.each([
    '',
    '# branch.ab +1 -2 garbage',
    '# branch.ab +999999999999999999 -0',
    '# branch.ab +-1 -0',
    '# branch.ab +1 -1.5',
    '# branch.ab +1',
    '# branch.ab +NaN -0',
  ])('keeps missing/gone/malformed tracking unknown: %s', (line) => {
    expect(parseCheckoutStatus(headers(['# branch.upstream origin/main', ...(line ? [line] : [])])).tracking).toEqual({
      state: 'unknown',
    })
  })
  it('ignores unrecognized future headers and does not misread a filename resembling a header', () => {
    const value = parseCheckoutStatus(headers(['# branch.future future']) + '? # branch.ab +10 -20' + nul)
    expect(value).toEqual({ state: 'dirty', tracking: { state: 'no-upstream' } })
    expect(Object.isFrozen(value.tracking)).toBe(true)
  })
  it.each(['# branch.oid bad', '# invalid' + nul, headers(['# branch.head duplicate'])])(
    'malformed header blocks are unknown rather than fabricated clean: %s',
    (text) => {
      expect(parseCheckoutStatus(text).state).toBe('unknown')
    },
  )
  it('validates SHA256 and rejects bad oid/missing branch identity', () => {
    expect(parseCheckoutStatus(headers([], 'f'.repeat(64))).tracking?.state).toBe('no-upstream')
    expect(parseCheckoutStatus(headers([], 'invalid')).tracking?.state).toBe('unknown')
    expect(parseCheckoutStatus('# branch.oid ' + oid + nul).tracking?.state).toBe('unknown')
    expect(parseCheckoutStatus(headers(['# branch.ab +0 -0'])).tracking?.state).toBe('unknown')
  })
})
