import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// Static source contracts belong to the default Node suite, not Client tests.
// These assertions do not certify computed browser layout, sticky behavior or motion.
const organizationStyles = readFileSync(
  resolve(import.meta.dirname, '../src/client/organization/organization.module.css'),
  'utf8',
)
const workspaceStyles = readFileSync(
  resolve(import.meta.dirname, '../src/client/organization/workspace-header.module.css'),
  'utf8',
)
const sessionRowStyles = readFileSync(
  resolve(import.meta.dirname, '../src/client/organization/session-row.module.css'),
  'utf8',
)
const organizationView = readFileSync(
  resolve(import.meta.dirname, '../src/client/organization/OrganizationView.tsx'),
  'utf8',
)
const rule = (stylesheet: string, name: string) =>
  stylesheet.match(new RegExp(`\\.${name}\\s*\\{([^}]+)\\}`))?.[1] ?? ''

describe('workspace hierarchy stylesheet contracts', () => {
  it('declares native 32px density, ellipsis, always-visible actions and reduced-motion triangle styling', () => {
    expect(workspaceStyles).toMatch(/height:\s*32px/)
    // One step above the 14px category rows: without their indent the type step is the
    // only remaining marker of the Workspace level.
    expect(workspaceStyles).toMatch(/font-size:\s*15px/)
    expect(workspaceStyles).not.toMatch(/font-size:\s*14px/)
    expect(workspaceStyles).toMatch(/text-overflow:\s*ellipsis/)
    expect(workspaceStyles).toMatch(/white-space:\s*nowrap/)
    expect(workspaceStyles).toMatch(/transform:\s*rotate\(90deg\)/)
    expect(workspaceStyles).toMatch(/prefers-reduced-motion:\s*reduce/)
    expect(workspaceStyles).toMatch(/transition:\s*none/)
    // Native rule: the trailing strip is hover chrome, not a permanent second column, so it
    // hides by default and appears on hover, while its menu is open, on keyboard focus and
    // always on touch.
    expect(rule(workspaceStyles, 'actions')).toMatch(/display:\s*none/)
    expect(workspaceStyles).toMatch(/\.row:hover \.actions\s*\{\s*display:\s*inline-flex/)
    expect(workspaceStyles).toMatch(/\.row\[data-menu-open\] \.actions/)
    expect(workspaceStyles).toMatch(/data-input-modality='keyboard'[^}]*\.row:focus-within \.actions/)
    expect(workspaceStyles).toMatch(/@media \(hover: none\)[^}]*\{[^}]*\.actions\s*\{\s*display:\s*inline-flex/)
    expect(workspaceStyles).not.toMatch(/#[0-9a-f]{3,8}\b/i)
  })

  it('uses native hover/focus icon replacement and moves only the category header out', () => {
    expect(workspaceStyles).toMatch(/\.iconSlot\[data-folder\] \.arrow\s*\{\s*display:\s*none/)
    expect(workspaceStyles).toMatch(/hover:\s*hover/)
    expect(workspaceStyles).toMatch(/\.row:hover \.iconSlot\[data-folder\] \.arrow/)
    expect(workspaceStyles).toMatch(/\.row:hover \.folder/)
    expect(workspaceStyles).toMatch(/\.disclosure:focus-visible \.iconSlot\[data-folder\] \.arrow/)
    // The category header takes the Workspace row's inset; its Sessions keep the step the
    // header gave up, so the tree still nests without the header spending the room.
    expect(rule(organizationStyles, 'workspaceContents')).toMatch(/padding-inline-start:\s*0/)
    expect(organizationStyles).not.toMatch(/padding-inline-start:\s*[1-9]\d*px/)
    expect(rule(organizationStyles, 'rows')).toMatch(/margin-inline-start:\s*6px/)
    expect(organizationStyles).toMatch(/max-width:\s*640px/)
    expect(organizationStyles).toMatch(/@media \(max-width: 640px\) \{\s*\.rows \{\s*margin-inline-start:\s*4px/)
    // The seat, not the tree, owns the horizontal paint room: rows keep the official inset.
    expect(rule(organizationStyles, 'workspaceTree')).toMatch(/padding:\s*0 0 16px/)
  })
  it('paints the current Workspace folder with the official business color', () => {
    // The official ProjectRow turns its folder into `state-business-primary` while the row
    // holds the Session the main view is showing; DevKit's folder must use the same token
    // instead of staying on the tertiary label step.
    expect(rule(workspaceStyles, 'folder\\[data-current\\]')).toMatch(
      /color:\s*var\(--dsw-alias-state-business-primary\)/,
    )
    // Chevrons ride the caption step, one step lighter than the folder glyph.
    expect(rule(organizationStyles, 'groupArrow')).toMatch(/color:\s*var\(--dsw-alias-label-caption\)/)
  })
  it('never paints a horizontal scrollbar and keeps the header inside the scroller', () => {
    expect(rule(organizationStyles, 'scroller')).toMatch(/overflow-x:\s*hidden/)
    expect(rule(organizationStyles, 'scroller')).toMatch(/overflow-y:\s*auto/)
    // The strip is reserved so the list cannot shift when it starts scrolling.
    expect(rule(organizationStyles, 'scroller')).toMatch(/scrollbar-gutter:\s*stable/)
    // Reading the reserved width is fine; overriding the scrollbar's own presentation is not.
    expect(rule(organizationStyles, 'scroller')).not.toMatch(/scrollbar-width:\s*(none|thin|auto|inherit)/)
    expect(rule(organizationStyles, 'scroller')).not.toMatch(/overflow:\s*auto/)
    expect(rule(organizationStyles, 'workspaceTree')).toMatch(/box-sizing:\s*border-box/)
  })
  it('adopts the native list seat so rows land on the official inline edges', () => {
    // The official list area reaches 4px past the content edge on the left and 2px short
    // of the sidebar's own edge on the right, then cancels both with padding: rows and the
    // section header start at the content edge while insert markers still paint outside.
    expect(rule(organizationStyles, 'scroller')).toMatch(/margin-left:\s*-4px/)
    expect(rule(organizationStyles, 'scroller')).toMatch(
      /margin-right:\s*calc\(2px - var\(--dsh-sidebar-inline-padding, 8px\)\)/,
    )
    expect(rule(organizationStyles, 'scroller')).toMatch(/padding-left:\s*4px/)
    expect(rule(organizationStyles, 'scroller')).toMatch(
      /padding-right:\s*calc\(var\(--dsh-sidebar-inline-padding, 8px\) - var\(--dsh-scrollbar-width, 5px\) - 2px\)/,
    )
    // The native cluster ends 1px inside the list's own right edge.
    expect(rule(organizationStyles, 'sectionHeader')).toMatch(/padding-right:\s*1px/)
    expect(rule(organizationStyles, 'sectionHeader')).not.toMatch(/margin-right:\s*-/)
    expect(rule(organizationStyles, 'sectionHeader')).toMatch(/padding-left:\s*var\(--dsh-sidebar-row-padding, 12px\)/)
    // An expanded search drops the overhang, exactly like the native header.
    expect(rule(organizationStyles, 'sectionHeader\\[data-expanded\\]')).toMatch(/margin-right:\s*0/)
  })
  it('gives the category the same hover strip as the native Workspace row', () => {
    // The new-session button is an action, not permanent chrome: it lives inside the strip
    // that hover, keyboard focus, an open menu and touch reveal.
    const groupHeader = readFileSync(resolve(import.meta.dirname, '../src/client/organization/GroupHeader.tsx'), 'utf8')
    const strip = groupHeader.slice(groupHeader.indexOf('className={css.groupActions}'))
    expect(strip).toContain("t('newSessionHere'")
    expect(rule(organizationStyles, 'groupActions')).toMatch(/display:\s*none/)
    expect(organizationStyles).toMatch(/\.groupRow:hover \.groupActions\s*\{\s*display:\s*inline-flex/)
    expect(organizationStyles).toMatch(/@media \(hover: none\)[^}]*\{[^}]*\.groupActions\s*\{\s*display:\s*inline-flex/)
  })
  it('makes the category a band above its Sessions without spending inline room', () => {
    // A category must never read as a peer row, and never smaller than its own contents: it
    // keeps the Session size and takes the weight step instead.
    expect(rule(organizationStyles, 'disclosure')).toMatch(/font-size:\s*14px/)
    expect(rule(organizationStyles, 'disclosure')).toMatch(/font-weight:\s*600/)
    // The Workspace row above it takes the same weight step, so the category cannot outweigh
    // the level that contains it; its larger size stays the Workspace marker.
    expect(rule(workspaceStyles, 'disclosure')).toMatch(/font-weight:\s*600/)
    expect(rule(workspaceStyles, 'disclosure')).toMatch(/font-size:\s*15px/)
    // The band is mixed rather than aliased: the light theme resolves both surface layers to
    // #fff, lighter than its own sidebar, so a token band would vanish there.
    expect(rule(organizationStyles, 'groupHeader')).toMatch(
      /background:\s*color-mix\(in srgb, var\(--dsw-alias-label-primary\) 4%, var\(--dsw-specific-sidebar-fill\)\)/,
    )
    // It fills the scroller's paint box by mirroring the seat — 4px past the content edge on
    // the left, the scrollbar gutter on the right — so the band adds no scrollable overflow.
    expect(rule(organizationStyles, 'groupHeader')).toMatch(
      /margin-inline:\s*-4px calc\(2px - var\(--dsh-sidebar-inline-padding, 8px\)\)/,
    )
    expect(rule(organizationStyles, 'groupHeader')).toMatch(
      /padding-inline:\s*4px calc\(var\(--dsh-sidebar-inline-padding, 8px\) - 2px\)/,
    )
    // The rows inside keep the official inset: the band costs no horizontal room.
    expect(rule(organizationStyles, 'groupRow')).toMatch(
      /padding-inline-start:\s*calc\(var\(--dsh-sidebar-row-padding, 12px\) - var\(--dsh-sidebar-paint-inset, 3px\)\)/,
    )
  })
  it('keeps the Workspace band one step above the category band', () => {
    // Both levels are sticky containers, so surface depth — not only type — has to say which
    // one holds which: a category may never out-shine the Workspace that contains it.
    expect(rule(workspaceStyles, 'header')).toMatch(
      /background:\s*color-mix\(in srgb, var\(--dsw-alias-label-primary\) 7%, var\(--dsw-specific-sidebar-fill\)\)/,
    )
    expect(rule(organizationStyles, 'groupHeader')).toMatch(
      /background:\s*color-mix\(in srgb, var\(--dsw-alias-label-primary\) 4%, var\(--dsw-specific-sidebar-fill\)\)/,
    )
    // Both bands mirror the same seat, so the two levels share one pair of edges.
    expect(rule(workspaceStyles, 'header')).toMatch(
      /margin-inline:\s*-4px calc\(2px - var\(--dsh-sidebar-inline-padding, 8px\)\)/,
    )
    expect(rule(workspaceStyles, 'header')).toMatch(
      /padding-inline:\s*4px calc\(var\(--dsh-sidebar-inline-padding, 8px\) - 2px\)/,
    )
  })
  it('keeps the native 32px row pitch with 2px between stacked Sessions', () => {
    // The official list leaves 2px between rows in one section, so its pitch is 34px.
    expect(rule(organizationStyles, 'rows > li \\+ li')).toMatch(/margin-top:\s*2px/)
    expect(rule(organizationStyles, 'groupRow')).toMatch(/height:\s*32px/)
  })
  it('lines the show-more label up with a Session title', () => {
    // A Session title starts after the row padding, its 16px leading slot and the label gap.
    expect(rule(sessionRowStyles, 'title')).toMatch(/margin:\s*0 6px 0 var\(--dsh-sidebar-label-gap\)/)
    expect(rule(sessionRowStyles, 'slot')).toMatch(/width:\s*16px/)
    expect(rule(sessionRowStyles, 'sessionRow')).toMatch(
      /padding-inline-start:\s*calc\(var\(--dsh-sidebar-row-padding\) - var\(--dsh-sidebar-paint-inset\)\)/,
    )
    // The preview's last row and the empty line both stand in for those rows, so their text
    // takes the same inset instead of reading as siblings of the category.
    const titleInset =
      /padding-inline-start:\s*calc\(var\(--dsh-sidebar-row-padding,\s*12px\) \+ 16px \+ var\(--dsh-sidebar-label-gap,\s*6px\)\)/
    expect(rule(organizationStyles, 'overflow')).toMatch(titleInset)
    expect(rule(organizationStyles, 'emptyGroup')).toMatch(titleInset)
  })
  it('colours only the non-zero attention and running counters', () => {
    // The header reads the same states its rows draw: completion green for what needs the
    // reader, live blue for what is running. Zero keeps the inherited grey.
    for (const stylesheet of [workspaceStyles, organizationStyles]) {
      expect(stylesheet).toMatch(
        /\[data-count='attention'\]\[data-active\]\s*\{\s*color:\s*var\(--dsw-alias-state-success-primary\)/,
      )
      expect(stylesheet).toMatch(
        /\[data-count='running'\]\[data-active\]\s*\{\s*color:\s*var\(--dsw-alias-state-business-primary\)/,
      )
    }
    // The resting colour stays the native tertiary step, so a quiet scope cannot shout.
    expect(rule(workspaceStyles, 'counts')).toMatch(/color:\s*var\(--dsw-alias-label-tertiary\)/)
    expect(rule(organizationStyles, 'groupCounts')).toMatch(/color:\s*var\(--dsw-alias-label-tertiary\)/)
    // Green-500 on the light sidebar is 2.2:1 at 10px, so the light theme mixes it toward the
    // label colour; the dark theme keeps the saturated token (7.6:1 there).
    for (const stylesheet of [workspaceStyles, organizationStyles]) {
      expect(stylesheet).toMatch(
        /body:not\(\[data-ds-dark-theme\]\)[^{]*\[data-count='attention'\]\[data-active\]\s*\{\s*color:\s*color-mix\(in srgb, var\(--dsw-alias-state-success-primary\) 60%/,
      )
    }
  })
  it('paints the section title on the native tertiary step', () => {
    expect(rule(organizationStyles, 'sectionHeader')).toMatch(/color:\s*var\(--dsw-alias-label-tertiary\)/)
    expect(rule(organizationStyles, 'sectionHeader')).not.toMatch(/--dsw-alias-label-secondary/)
  })
  it('reserves one common exit viewport rather than one viewport per Workspace', () => {
    expect(rule(organizationStyles, 'workspaceTree')).toMatch(/position:\s*relative/)
    // The pane already subtracted the view strip, so the tree must not subtract it twice.
    expect(rule(organizationStyles, 'workspaceTree')).toMatch(/min-height:\s*max\(32px,\s*calc\(100cqh - 53px\)\)/)
    expect(organizationStyles).not.toMatch(/100cqh - var\(--dev-kit-view-strip/)
    for (const name of ['list', 'treeMotion']) {
      expect(rule(organizationStyles, name)).not.toMatch(/\bposition\s*:/)
      expect(rule(organizationStyles, name)).not.toMatch(/\bmin-height\s*:/)
    }
  })

  it('pins the toolbar, the Workspace row and the category header as one band', () => {
    // The toolbar is chrome, not list content: it stays at the top of the scroller.
    expect(rule(organizationStyles, 'toolbarSeat')).toMatch(/position:\s*sticky/)
    expect(rule(organizationStyles, 'toolbarSeat')).toMatch(/top:\s*0/)
    expect(rule(organizationStyles, 'toolbarSeat')).toMatch(/z-index:\s*3/)
    expect(rule(organizationStyles, 'toolbarSeat')).toMatch(/background:\s*var\(--dsw-specific-sidebar-fill\)/)
    // The scroller publishes the offsets; the Workspace row lives in another stylesheet.
    expect(rule(organizationStyles, 'scroller')).toMatch(/--dev-kit-pinned-toolbar:\s*36px/)
    expect(rule(organizationStyles, 'scroller')).toMatch(/--dev-kit-pinned-workspace:\s*32px/)
    expect(rule(workspaceStyles, 'header')).toMatch(/position:\s*sticky/)
    expect(rule(workspaceStyles, 'header')).toMatch(/top:\s*var\(--dev-kit-pinned-toolbar,\s*36px\)/)
    expect(rule(workspaceStyles, 'header')).toMatch(/z-index:\s*2/)
    expect(rule(organizationStyles, 'groupHeader')).toMatch(/position:\s*sticky/)
    expect(rule(organizationStyles, 'groupHeader')).toMatch(
      /top:\s*calc\(var\(--dev-kit-pinned-toolbar,\s*36px\) \+ var\(--dev-kit-pinned-workspace,\s*32px\)\)/,
    )
    expect(rule(organizationStyles, 'groupHeader')).toMatch(/z-index:\s*1/)
    expect(rule(organizationStyles, 'groupRow')).toMatch(/height:\s*32px/)
    // The scroller's own height is the pane's room; reading the strip here again is what
    // made the classified view and the official view disagree.
    expect(rule(organizationStyles, 'scroller')).toMatch(/max-height:\s*100cqh/)
  })

  it('reserves the pinned band where a reveal is allowed to stop', () => {
    // A row revealed while scrolled elsewhere has to clear the band above it. `scroll-margin`
    // on the row cannot see a sibling pinned over it, so the container reserves the offsets it
    // publishes; Chromium parks the row at the scrollport edge (36) without this and under the
    // header (144 vs a header bottom at 136) with it.
    expect(rule(organizationStyles, 'scroller')).toMatch(/--dev-kit-reveal-start:\s*calc\(/)
    expect(rule(organizationStyles, 'scroller')).toMatch(
      /calc\(var\(--dev-kit-pinned-toolbar, 36px\) \+ var\(--dev-kit-pinned-workspace, 32px\) \+ 40px\)/,
    )
    expect(rule(organizationStyles, 'scroller')).toMatch(
      /scroll-padding-block-start:\s*min\(var\(--dev-kit-reveal-start\), 45%\)/,
    )
    expect(rule(organizationStyles, 'scroller')).toMatch(/scroll-padding-block-end:\s*16px/)
  })

  it('reserves the toolbar alone where the attention list reveals a row', () => {
    // The flat list draws no Workspace row and no category header, so the tree's band would
    // hold a reveal 64px short of the row for a stack that is not over it.
    const attention = rule(organizationStyles, "scroller\\[data-organization-presentation='attention'\\]")
    expect(attention).toMatch(/--dev-kit-reveal-start:\s*calc\(var\(--dev-kit-pinned-toolbar, 36px\) \+ 8px\)/)
    // Exactly two bands: the tree's full stack and the flat list's toolbar. A third would mean
    // a presentation the attribute does not pick.
    expect(organizationStyles.match(/--dev-kit-reveal-start:/g) ?? []).toHaveLength(2)
  })

  it('leaves both reveal edges to the scroller instead of stacking a row margin on top', () => {
    // `scroll-margin` and the container's `scroll-padding` add up, so a row that also carried
    // 8px/16px came to rest 24px from the bottom edge while the stylesheet above said 8px.
    expect(organizationStyles).not.toMatch(/scroll-margin[a-z-]*\s*:/)
    expect(rule(organizationStyles, 'rowItem')).not.toMatch(/scroll-margin[a-z-]*\s*:/)
  })

  it('draws the insert marker on the category section without unseating the sticky header', () => {
    // The whole category is the reorder target: a 32px header inside a category hundreds of
    // pixels tall made the drop depend on hitting the band exactly. The line therefore hangs
    // off the section, which is the positioned box.
    expect(rule(organizationStyles, 'group')).toMatch(/position:\s*relative/)
    expect(organizationStyles).toMatch(/\.group\[data-drop-edge\]::after/)
    expect(organizationStyles).toMatch(/\.group\[data-drop-edge='before'\]::after/)
    expect(organizationStyles).toMatch(/\.group\[data-drop-edge='after'\]::after/)
    // Both headers are sticky. Restating `position` on the drop target used to drop the
    // sticky offset the moment the marker appeared, so the header slid out from under the
    // pointer, the marker cleared, the header snapped back and the drop was never allowed.
    expect(rule(organizationStyles, 'groupHeader')).toMatch(/position:\s*sticky/)
    const markerRules = [...organizationStyles.matchAll(/([^{}]+)\{([^}]*)\}/g)]
      .map((match) => ({ selector: match[1] ?? '', body: match[2] ?? '' }))
      .filter((block) => /\.groupHeader\[data-drop-edge\]/u.test(block.selector) && !/::after/u.test(block.selector))
    expect(markerRules.filter((block) => /position:/u.test(block.body))).toEqual([])
  })

  it('draws the Workspace insert marker from the stylesheet that owns the row class', () => {
    // A stylesheet only styles the classes it declares: the Workspace row's `.header` lives
    // here, so a marker rule parked in the list's stylesheet matched nothing and the line
    // never rendered, leaving Workspace drags with no feedback at all.
    expect(rule(workspaceStyles, 'header')).toMatch(/position:\s*sticky/)
    expect(workspaceStyles).toMatch(/\.header\[data-drop-edge\]::after/)
    expect(workspaceStyles).toMatch(/\.header\[data-drop-edge='before'\]::after/)
    expect(workspaceStyles).toMatch(/\.header\[data-drop-edge='after'\]::after/)
    // Same trap as the category band: the row is sticky, so the marker may not restate it.
    expect(organizationStyles).not.toMatch(/\.header\[data-drop-edge\]/)
    const markerRules = [...workspaceStyles.matchAll(/([^{}]+)\{([^}]*)\}/g)]
      .map((match) => ({ selector: match[1] ?? '', body: match[2] ?? '' }))
      .filter((block) => /\.header\[data-drop-edge\]/u.test(block.selector) && !/::after/u.test(block.selector))
    expect(markerRules).toEqual([])
  })

  it('resolves every class the view names, and stacks each dialog field under its label', () => {
    // `css.missing` is undefined at runtime: the element renders unstyled instead of
    // failing, so only an explicit contract keeps a renamed selector from going silent.
    const declared = new Set([...organizationStyles.matchAll(/\.([a-z][\w-]*)/gi)].map((match) => match[1]))
    const used = [...new Set([...organizationView.matchAll(/\bcss\.([A-Za-z]\w*)/g)].map((match) => match[1]))]
    expect(used.length).toBeGreaterThan(20)
    expect(used.filter((name) => !declared.has(name))).toEqual([])
    // The label owns the column that stacks the control and stretches the Input, which
    // carries no width of its own.
    expect(rule(organizationStyles, 'field')).toMatch(/flex-direction:\s*column/)
    expect(rule(organizationStyles, 'field')).toMatch(/gap:\s*4px/)
    expect(rule(organizationStyles, 'input')).toMatch(/width:\s*100%/)
    // Modal caps no height itself; the consumer caps the card and scrolls the body.
    expect(organizationStyles).toMatch(/\.dialog\.dialog\s*\{\s*max-height:\s*100%/)
    expect(rule(organizationStyles, 'dialogContent')).toMatch(/overflow-y:\s*auto/)
  })
})
