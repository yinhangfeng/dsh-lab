import { describe, expect, it } from 'vitest'
import {
  checkoutLabel,
  filterRepositories,
  newWorktreeReferenceText,
  orderCheckouts,
  orderRepositories,
  relativeRepositoryPath,
  referenceInsertionText,
  repositoryDirectoryMention,
  repositoryReferenceText,
} from '../../src/client/repository-model.ts'
import { text, type Translate } from '../../src/client/locale.ts'
import type { RepositoryCheckout, RepositoryEntry } from '../../src/repositories/types.js'

function repo(id: string, checkouts: RepositoryCheckout[] = []): RepositoryEntry {
  const [owner, name] = id.includes('/') ? id.split('/') : [null, id]
  return {
    id,
    name: name ?? id,
    owner: owner ?? null,
    host: 'git.example.com',
    origin: null,
    primary: checkouts.find((checkout) => checkout.kind === 'primary')?.path ?? null,
    checkouts,
  }
}

const primary = (path: string): RepositoryCheckout => ({ path, kind: 'primary', branch: 'main' })
const worktree = (path: string, branch: string | null): RepositoryCheckout => ({ path, kind: 'worktree', branch })

describe('repository ranking', () => {
  const repos = [repo('acme/workspace'), repo('acme/dsh-lab'), repo('acme/big-repo'), repo('acme/devkit')]

  it('keeps the index order for an empty query', () => {
    expect(filterRepositories(repos, '  ').map((entry) => entry.id)).toEqual(repos.map((entry) => entry.id))
  })

  it('ranks an exact and a name match before an owner match', () => {
    expect(filterRepositories(repos, 'dsh-lab')[0]?.id).toBe('acme/dsh-lab')
    expect(filterRepositories(repos, 'devkit')[0]?.id).toBe('acme/devkit')
    expect(filterRepositories(repos, 'acme')[0]?.id).toBe('acme/big-repo')
  })

  it('still reaches a repository through a subsequence', () => {
    expect(filterRepositories(repos, 'aws').map((entry) => entry.id)).toEqual(['acme/workspace'])
  })

  it('drops repositories the query does not name', () => {
    expect(filterRepositories(repos, 'zzz')).toEqual([])
  })

  it('keeps the recency order among equally good matches', () => {
    const owned = [repo('acme/alpha', [primary('/w/alpha')]), repo('acme/beta', [primary('/w/beta')])]
    const ordered = filterRepositories(owned, 'acme', { referencedPaths: ['/w/beta'] })
    expect(ordered.map((entry) => entry.id)).toEqual(['acme/beta', 'acme/alpha'])
  })

  it('still lets a better match outrank a reference', () => {
    const owned = [repo('acme/dsh-lab-tools', [primary('/w/tools')]), repo('acme/dsh-lab', [primary('/w/dsh-lab')])]
    const ordered = filterRepositories(owned, 'dsh-lab', { referencedPaths: ['/w/tools'] })
    expect(ordered.map((entry) => entry.id)).toEqual(['acme/dsh-lab', 'acme/dsh-lab-tools'])
  })
})

describe('repository order', () => {
  const alpha = repo('acme/alpha', [primary('/w/alpha'), worktree('/w/alpha@a', 'feat/a')])
  const beta = repo('acme/beta', [primary('/w/beta')])
  const gamma = repo('acme/gamma', [primary('/w/gamma')])

  it('leads with the repository this session is inside', () => {
    const ordered = orderRepositories([alpha, beta, gamma], { currentCwd: '/w/alpha@a' })
    expect(ordered.map((entry) => entry.id)).toEqual(['acme/alpha', 'acme/beta', 'acme/gamma'])
  })

  it('ranks the most recently used repositories next', () => {
    const ordered = orderRepositories([alpha, beta, gamma], { recentPaths: ['/w/gamma', '/w/alpha@a'] })
    expect(ordered.map((entry) => entry.id)).toEqual(['acme/gamma', 'acme/alpha', 'acme/beta'])
  })

  it('ranks an explicit pick ahead of the directories this session worked in', () => {
    const ordered = orderRepositories([alpha, beta, gamma], {
      referencedPaths: ['/w/gamma'],
      recentPaths: ['/w/alpha'],
    })
    expect(ordered.map((entry) => entry.id)).toEqual(['acme/gamma', 'acme/alpha', 'acme/beta'])
  })

  it('keeps the session cwd ahead of every reference', () => {
    const ordered = orderRepositories([alpha, beta, gamma], {
      currentCwd: '/w/alpha@a',
      referencedPaths: ['/w/gamma'],
    })
    expect(ordered.map((entry) => entry.id)).toEqual(['acme/alpha', 'acme/gamma', 'acme/beta'])
  })

  // The Host publishes one physical spelling for the cwd and for the index, so what is left
  // is only how the platform itself spells a path: a Windows drive is case-insensitive and
  // accepts either separator, and a trailing one names the same directory.
  it('matches the session cwd across the spelling differences a platform allows', () => {
    const ordered = orderRepositories([repo('acme/win', [primary('C:\\Work\\Repo')]), beta], {
      currentCwd: 'c:/work/repo/',
    })
    expect(ordered.map((entry) => entry.id)).toEqual(['acme/win', 'acme/beta'])
    const checkouts = [primary('C:\\Work\\Repo'), primary('C:\\Work\\Other')]
    expect(orderCheckouts(checkouts, { currentCwd: 'c:/work/other' })[0]?.path).toBe('C:\\Work\\Other')
    expect(orderCheckouts(checkouts, { recentPaths: ['c:/work/repo/'] })[0]?.path).toBe('C:\\Work\\Repo')
  })

  it('takes the best rank among a repository checkouts', () => {
    const ordered = orderRepositories([alpha, beta, gamma], { referencedPaths: ['/w/alpha@a'] })
    expect(ordered.map((entry) => entry.id)).toEqual(['acme/alpha', 'acme/beta', 'acme/gamma'])
  })

  it('ignores referenced paths no repository contains', () => {
    const ordered = orderRepositories([gamma, beta, alpha], { referencedPaths: ['/w/gone'] })
    expect(ordered.map((entry) => entry.id)).toEqual(['acme/alpha', 'acme/beta', 'acme/gamma'])
  })

  it('keeps identity order when nothing has been used yet', () => {
    expect(orderRepositories([gamma, beta, alpha]).map((entry) => entry.id)).toEqual([
      'acme/alpha',
      'acme/beta',
      'acme/gamma',
    ])
  })
})

describe('relative repository path', () => {
  it('names the checkout by its path inside the workspace', () => {
    expect(relativeRepositoryPath(repo('acme/devkit', [primary('/w/acme/devkit')]), '/w')).toBe('acme/devkit')
    expect(relativeRepositoryPath(repo('acme/workspace', [primary('/w/workspace')]), '/w/')).toBe('workspace')
  })

  it('falls back to the identity when the checkout lives outside the workspace', () => {
    expect(relativeRepositoryPath(repo('acme/alpha', [primary('/elsewhere/alpha')]), '/w')).toBe('acme/alpha')
    expect(relativeRepositoryPath(repo('acme/alpha', [primary('/elsewhere/alpha')]), undefined)).toBe(
      '/elsewhere/alpha',
    )
    expect(relativeRepositoryPath(repo('acme/alpha'), '/w')).toBe('acme/alpha')
  })
})

describe('checkout order', () => {
  const checkouts = [
    worktree('/w/a', 'feat/a'),
    primary('/w/primary'),
    worktree('/w/b', 'feat/b'),
    worktree('/w/c', 'feat/c'),
  ]

  it('leads with the session cwd, then recency, then the primary', () => {
    const ordered = orderCheckouts(checkouts, { currentCwd: '/w/b', recentPaths: ['/w/c', '/w/a'] })
    expect(ordered.map((checkout) => checkout.path)).toEqual(['/w/b', '/w/c', '/w/a', '/w/primary'])
  })

  it('falls back to the primary before untouched worktrees', () => {
    expect(orderCheckouts(checkouts).map((checkout) => checkout.path)).toEqual(['/w/primary', '/w/a', '/w/b', '/w/c'])
  })

  it('ranks a referenced checkout ahead of the directory activity and the primary', () => {
    const ordered = orderCheckouts(checkouts, { referencedPaths: ['/w/c'], recentPaths: ['/w/a'] })
    expect(ordered.map((checkout) => checkout.path)).toEqual(['/w/c', '/w/a', '/w/primary', '/w/b'])
  })

  it('keeps the session cwd ahead of a referenced checkout', () => {
    const ordered = orderCheckouts(checkouts, { currentCwd: '/w/b', referencedPaths: ['/w/c'] })
    expect(ordered.map((checkout) => checkout.path)).toEqual(['/w/b', '/w/c', '/w/primary', '/w/a'])
  })

  it('does not mutate the caller array', () => {
    const original = [...checkouts]
    orderCheckouts(checkouts, { currentCwd: '/w/c' })
    expect(checkouts).toEqual(original)
  })
})

const zh: Translate = (key) => text.zh[key]
const en: Translate = (key) => text.en[key]

describe.each([
  ['zh', zh, '主 checkout', '当前分支 ', '，', ' （', '）'],
  ['en', en, 'primary checkout', 'current branch ', ', ', ' (', ')'],
] as const)('editable reference text (%s)', (_language, t, primaryLabel, branchLabel, separator, open, close) => {
  it.each([
    ['/w/acme/dsh-lab@dev-kit-sidebar', 'dev-kit-sidebar', '@acme/dsh-lab@dev-kit-sidebar/'],
    ['/w/acme/dsh-lab@feat__dev-kit-common', 'feat/dev-kit-common', '@acme/dsh-lab@feat__dev-kit-common/'],
    ['/elsewhere/alpha@feat', 'feat/x', '@/elsewhere/alpha@feat/'],
    ['/w/team repos/alpha', 'feat/x', '@"team repos/alpha/"'],
  ])('references exactly %s without adding instructions', (path, branch, mention) => {
    expect(repositoryReferenceText(worktree(path, branch), '/w', t)).toBe(
      `${mention}${open}worktree${separator}${branchLabel}${branch}${close}`,
    )
  })

  it('describes the primary checkout and its actual branch', () => {
    expect(repositoryReferenceText(primary('/w/alpha'), '/w', t)).toBe(
      `@alpha/${open}${primaryLabel}${separator}${branchLabel}main${close}`,
    )
  })

  it('omits unknown branch information instead of claiming detached HEAD', () => {
    expect(repositoryReferenceText(worktree('/w/alpha@d', null), '/w', t)).toBe(`@alpha@d/${open}worktree${close}`)
    expect(checkoutLabel(worktree('/w/d', null), t)).toBe('worktree')
    expect(checkoutLabel(primary('/w/p'), t)).toBe('main')
  })
})

describe('new-worktree intent', () => {
  const alpha = repo('acme/alpha', [primary('/w/alpha')])
  it.each([
    [zh, {}, '为 @alpha/ 新建 worktree'],
    [zh, { branch: 'feat/x' }, '为 @alpha/ 新建 worktree（分支 feat/x）'],
    [zh, { start: 'main' }, '为 @alpha/ 新建 worktree（起点 main）'],
    [zh, { branch: 'feat/x', start: 'main' }, '为 @alpha/ 新建 worktree（分支 feat/x，起点 main）'],
    [en, {}, 'Create a new worktree for @alpha/'],
    [en, { branch: 'feat/x' }, 'Create a new worktree for @alpha/ (branch feat/x)'],
    [en, { start: 'main' }, 'Create a new worktree for @alpha/ (start point main)'],
    [en, { branch: 'feat/x', start: 'main' }, 'Create a new worktree for @alpha/ (branch feat/x, start point main)'],
  ] as const)('inserts localized intent and only supplied parameters', (t, intent, expected) => {
    expect(newWorktreeReferenceText(alpha, intent, '/w', t)).toBe(expected)
  })

  it('treats blank fields as absent and does not impose a confirmation flow', () => {
    expect(newWorktreeReferenceText(alpha, { branch: '  ', start: ' ' }, '/w', zh)).toBe('为 @alpha/ 新建 worktree')
  })

  it('preserves branch and start data literally without placeholder expansion', () => {
    expect(newWorktreeReferenceText(alpha, { branch: 'feat/{start}-$&', start: 'refs/heads/main' }, '/w', en)).toBe(
      'Create a new worktree for @alpha/ (branch feat/{start}-$&, start point refs/heads/main)',
    )
  })

  it('uses a known linked checkout to locate a repository without its primary', () => {
    const linked = repo('acme/alpha', [worktree('/w/alpha@a', 'feat/a')])
    expect(newWorktreeReferenceText(linked, {}, '/w', zh)).toBe('为 @alpha@a/ 新建 worktree')
    expect(() => newWorktreeReferenceText(repo('acme/alpha'), {}, '/w', zh)).toThrow('repository-location-unavailable')
  })

  it('reads the live translation at insertion time and leaves prior text unchanged', () => {
    let language: 'en' | 'zh' = 'zh'
    const t: Translate = (key) => text[language][key]
    const previous = repositoryReferenceText(primary('/w/alpha'), '/w', t)
    language = 'en'
    expect(repositoryReferenceText(primary('/w/alpha'), '/w', t)).toBe(
      '@alpha/ (primary checkout, current branch main)',
    )
    expect(previous).toBe('@alpha/ （主 checkout，当前分支 main）')
  })

  it('keeps the English fallback and distinguishes submodules from worktrees', () => {
    expect(repositoryReferenceText({ path: '/w/module', kind: 'submodule', branch: null }, '/w')).toBe(
      '@module/ (submodule)',
    )
    expect(repositoryReferenceText({ path: '/w/module', kind: 'submodule', branch: null }, '/w', zh)).toBe(
      '@module/ （子模块）',
    )
  })
})

describe('completed directory mentions', () => {
  it.each([
    ['/w/alpha', '/w', '@alpha/'],
    ['/w/alpha/', '/w/', '@alpha/'],
    ['/w', '/w', '@./'],
    ['/w-other/alpha', '/w', '@/w-other/alpha/'],
    ['/alpha', '/', '@alpha/'],
    ['/w/team repos/alpha', '/w', '@"team repos/alpha/"'],
    ['C:\\work\\alpha', 'C:\\work', '@alpha/'],
    ['/w/name\\literal', '/w', '@name\\literal/'],
    ['/outside/alpha', undefined, '@/outside/alpha/'],
  ] as const)('completes %s as one directory token', (path, root, expected) => {
    expect(repositoryDirectoryMention(path, root)).toBe(expected)
  })

  it.each(['', '/w/bad"path', '/w/bad\npath', '/w/bad\u0000path', '/w/bad\u0085path'])(
    'refuses unrepresentable paths',
    (path) => {
      expect(() => repositoryDirectoryMention(path, '/w')).toThrow('invalid-reference-path')
    },
  )
})

describe('plain draft insertion', () => {
  it('appends a second reference without merging it into the first token', () => {
    const first = repositoryReferenceText(primary('/w/alpha'), '/w', zh)
    const second = repositoryReferenceText(worktree('/w/beta@b', 'feat/b'), '/w', zh)
    expect(first + referenceInsertionText(second, first.length)).toBe(`${first} ${second} `)
  })

  it('keeps references separated even when existing chips use different draft coordinates', () => {
    expect(referenceInsertionText('@alpha/ （主 checkout）', 2)).toBe(' @alpha/ （主 checkout） ')
    expect(referenceInsertionText('@alpha/', 0)).toBe('@alpha/ ')
    // A chip occupies one detect character but many clipboard characters. A span
    // after it cannot safely index the clipboard string to test for whitespace.
    expect(referenceInsertionText('@alpha/', 4)).toBe(' @alpha/ ')
  })
})
