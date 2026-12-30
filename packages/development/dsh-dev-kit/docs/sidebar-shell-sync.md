# Sidebar shell: upstream sync

DevKit owns the left sidebar shell. `src/client/sidebar-shell/` is a **controlled
adaptation** of `@deepseek-ai/dsh-client-ui-sidebar`, vendored because rc.5 exposes no
public seat for a second sidebar view: the shell is the only place a view tab can live.

That copy does not update itself. **A DSH upgrade is a manual sync.**

## Baseline

| Field | Value |
| --- | --- |
| Upstream package | `@deepseek-ai/dsh-client-ui-sidebar` |
| Baseline version | `0.4.0-rc.2` |
| Upstream source | [`@deepseek-ai/dsh-client-ui-sidebar@0.4.0-rc.2`](https://www.npmjs.com/package/@deepseek-ai/dsh-client-ui-sidebar/v/0.4.0-rc.2); the ported upstream deltas are the 0.4.0 contract change (`SidebarSectionOwnerProps.collapsed`), the quiet-scrollbar hand-off that moved into `scroll-handoff.ts` (`data-sidebar-scrollbar-quiet`), the macOS titlebar drag guard, and rc.2's `.windowsTitlebar` root class replacing the `:global([data-windows-titlebar])` selectors (the `html:has([data-sidebar-collapsed='true'])` menu-start rule is gone upstream). |
| Local copy | `src/client/sidebar-shell/` |
| Declared requirement | `engines.dsh` and the `@deepseek-ai/*` peer range in `package.json` |
| Licence | MIT, attribution in `THIRD-PARTY-NOTICES.md` |

The baseline is asserted by `tests/sidebar-shell/baseline.test.ts`: it reads the
installed upstream package version and fails when it no longer matches. That failure is
the reminder to run this procedure, not a bug to work around.

## What is vendored, and what is not

| Vendored (adapted) | Not vendored (still the shipped plugin) |
| --- | --- |
| `SidebarRoot.tsx` + `.module.css` | `WorkspaceBrowser`, session rows, search |
| `HeaderLeadingControls.tsx` + `.module.css` | directory picker, workspace dialogs |
| `PanelIcon.tsx`, `panel-pins.ts` | session/view stores and controllers |
| `scroll-handoff.ts`, `locales.ts` | every business service |
| `index.ts` (declarations only) | |

`ui-workspace` stays enabled and registers the real, unmodified browser into
`sidebar.workspaces`. DevKit's patch disables only `ui-sidebar`.

## Intentional deltas from upstream

Porting an upstream change means re-applying it **around** these, not reverting them.

| Area | DevKit delta | Why |
| --- | --- | --- |
| Browser seat | `BrowserViewsFrame.tsx` retains the fixed official Sessions outlet and adds keyed extension panes for `dev-kit:attention` and `dev-kit:classified` | The strip is `[会话 / 待处理 / 分类]`; official rows/search/order are never replaced by an owned body |
| View seats | `contract/views.ts` declares `sidebar.workspaces.view.tab` and `.view` | Public registration surface for other plugins |
| Tab strip | Rendered only while `views.tabs.length > 0` | With no extension view the shell must be indistinguishable from official |
| Tab strip geometry | The strip carries no top padding, is one 32px row tall and publishes that height; while `[data-view-strip]` is present the shell's 8px gap above the region tightens to 4px | The strip is DevKit-only, so its own gap doubled the shell's and read as a hole between two stacked controls; the published height must equal the room every body subtracts. It is view chrome that stays visible while a list scrolls, so it spends a row, not a toolbar |
| Pane room | `.frame[data-wide] .pane` is `height: calc(100cqh - var(--dev-kit-view-strip))` and `container-type: size`, so a body's `100cqh` is the room under the strip | The official browser sizes itself against the shell viewport and cannot know about the strip; without the pane owning the subtraction it was one strip taller than its room and scrolled the tab strip away |
| Scrollers | `scroller-broker.ts` arbitrates the retained native browser and two independent extension panes, active pane only; `scroll-handoff.ts` owns the pointer-driven `data-sidebar-scrollbar-quiet` attribute the 0.4.0 shell expects on the section scroller | Hidden occurrence cleanup cannot clear the visible list's wheel handoff; the quiet scrollbar must not reflow a row |
| Native ownership and fallback | Official browser remains mounted in its original pane; only selecting another tab hides/inerts that pane. Off/body/icon failure never replaces its content | Preserve native DOM, search, shortcut and dialog ownership; isolate extension failures from each other |
| Attention body | Independent flat view leads with the state tier, so a pin only orders inside its tier; it offers real manual/recent/state, archive filters and public Add Workspace controls | Running/idle/uncategorized roots remain; do not replace official Sessions rows or add category-management child slots |
| Attention preference | Separate browser key `dev-kit.session-organization.attention-sort.v1`, state default; Classified retains its original key/manual default | Explicit order choices survive refresh without leaking between views |
| Attention counts | Read-only global attention/running/total triplet replaces the repeated toolbar title, using the same qualified roots and effective state after archive filtering but before search/preview | Counts describe the full roster, not 20 rows; query/sort/expansion do not change them, archive visibility does |
| Counts availability | Pending native membership/catalog keeps the last triplet or initial `—/—/—`; only active/ready rosters publish. Shared category colors/Tooltip/ARIA remain, and expanded search takes the label space | No fabricated zero, clickable count filter or extra Session activation; Classified keeps its Workspaces label |
| Attention subtitles | Only valid category names add the 48px second-line layout; uncategorized/unknown category is undefined and retains the compact 32px row | Hide only the wording, never the Session; Classified Uncategorized headers remain |
| Attention preview | Initial 20 eligible rows, then +10 per click; Show N more names the full remaining count; status/category updates preserve the limit, query/sort/archive-filter changes reset it | No automatic expansion by state, no overshoot and no per-Workspace preview |
| Child declarations | Only the Classified body declares organization secondary/toolbar child seats, once; AttentionBody supplies no organization child outlets | Real SlotCore rejects duplicate declaration or rendering another entry's children |
| Search and menus | Native search keeps its existing expand/focus contract and returns to Sessions; each owned occurrence closes only its exact menu target; explicit reclassification selects Classified before consumption | No search forwarding, sibling popup dismissal or attention-body consumption of category requests |
| Faults | `ViewBoundary` isolates extension view/icon assembly errors; a tab without a live body is disabled | A third-party view must not take the shell down |
| Locale | Own namespace `plugin.dev-kit.sidebar-shell`, inline `locales.ts` | DevKit's dictionaries, not the sidebar plugin's |
| Snapshot | `snapshot.ts` bare observable model | The upstream store value import is not a baseline contract |
| Styles | Comments and unused version-badge rules dropped; geometry, theme roles, reduced-motion kept | Same rendering, less dead CSS |
| Imports | Type-only references to the original slot contracts | No upstream implementation component is imported |

## Sync procedure

1. **Find the delta.** Upgrade DSH in the repo (`pnpm install`), let
   `tests/sidebar-shell/baseline.test.ts` fail, then:
   ```bash
   node scripts/sidebar-shell-diff.mjs           # per-file status against the installed package
   node scripts/sidebar-shell-diff.mjs --write   # dump upstream copies for diffing
   ```
   The dump lands in `artifacts/sidebar-shell-upstream/` (gitignored) so you can diff it
   against `src/client/sidebar-shell/` in any editor.
2. **Port upstream N→N+1 only.** Read what changed upstream between the old and new
   version for the vendored files — not the whole file. Apply each change onto our copy,
   honouring the delta table above. When an upstream change touches a delta area, the
   delta wins and the upstream intent is re-expressed inside it.
3. **Re-declare the baseline.** Update `BASELINE` in
   `tests/sidebar-shell/baseline.test.ts` and the baseline table above. The
   compatibility range (`engines.dsh` and the `@deepseek-ai/*` DSH peers) only needs
   widening when the new baseline falls outside it; keep the DSH peers equal to
   `engines.dsh` and write the next line's upper bound as `<line>-0`. Keep the port
   and any range change in one commit.
4. **Re-check the contract surface.** Confirm the official `ui-sidebar` still declares
   the seats this shell re-declares (`sidebar.workspaces`, `sidebar.settings`,
   `sidebar.footer.action`, `sidebar.session.action`, `sidebar.panel.icon`,
   `sidebar.panellist*`, `sidebar.brand.*`, `sidebar.toggle.badge`). A removed or
   retyped seat is a breaking change for the shell and for `ui-workspace`.
5. **Run the gates.** `pnpm check`, then pack, then the preview matrix below.
6. **Update the attribution** in `THIRD-PARTY-NOTICES.md` (new baseline version and
   commit) in the same commit.

## Verification matrix

Run on an authorized preview Host after any sync; all of it, not a subset. This matrix is a
required verification boundary, not evidence that the current checkout is installed in a live
profile. Local/factory, packed/Loader and browser results must be recorded separately.

| Case | Expectation |
| --- | --- |
| Classification off | No tab strip at all; sidebar renders; no page errors |
| Classification on | `[会话 / 待处理 / 分类]`; official Sessions DOM/search stays stable and unmodified; attention and category rows render; no page errors |
| Attention ordering | Every mode leads with the state tier; a pin orders inside its tier. Manual then follows scope/manual/native ranks, recent sorts updates with scope/manual tie ranks. The Classified tree keeps its own pins-first block. All modes keep running/idle roots and native root/blank qualification |
| Attention preference | Attention and Classified keys/defaults are independent; explicit attention choices survive refresh without changing Classified or official Sessions order |
| Attention subtitles | Uncategorized/unknown roots remain visible without a second line or tall-row class (32px); valid categories keep the second line/tall-row class (48px); Classified Uncategorized headers remain |
| Attention preview | With 35/45 eligible roots: 20 → 30 → 35 or 20 → 30 → 40 → 45; remaining labels decrease accurately, clicks never overshoot and states never auto-expand; status/category updates retain expansion, query/sort/archive-filter changes reset to 20 |
| Completion lifecycle | Opening retains a completion as unacknowledged; acknowledgement retains it in the idle tier; ordinary empty Sessions appears only with no eligible roots; category updates preserve row identity |
| Attention toolbar | Search includes eligible running/idle title/content hits; manual/recent/state and archived show/only/default choices affect rows; public Add Workspace success/refusal/failure is visible |
| Global counts | With 45/55 roots and only 20 displayed, totals still describe every qualified root. Waiting/unviewed/unacknowledged combine; live child activity counts as running; stale durable working states do not promote idle. Opened→seen preserves attention, acknowledgement reduces attention but not total |
| Counts interaction / readiness | Sort/query/expansion keep counts; archive visibility changes them. Counts have localized group/Tooltip labels, shared state colors, neutral zeroes and no buttons; expanded search hides them. Pending rosters retain prior counts or initial dashes, never false zero; ready-empty reports true zero |
| Registration lifecycle | Two tab/body keys mount/unmount on off/on; only Classified declares secondary/toolbar once; inactive occurrences release owned leases and only their exact menu target |
| Independent faults | A missing/failing attention body or icon disables that tab without replacing native content or breaking Classified; category failure likewise leaves attention available |
| Native search / reclassification | Native search returns to the original input, never forwards to attention; explicit reclassification selects Classified and only its active body consumes the request |
| Collapsed rail | Rail width, icon order, fade settle unchanged |
| Phone drawer | Full-width drawer, no tab strip inside it |
| Scroll | Wheel handoff continues into the active pane only; the strip stays visible in all three panes; Classified toolbar/Workspace/category headers and attention search stay pinned; hidden cleanup cannot clear the active scroller; no stray scrollbar on hover |
| Compatibility | An `engines.dsh` mismatch skips the whole bundle and leaves the official sidebar |

## Failure behaviour, stated plainly

- **Incompatible DSH**: the launcher skips the bundle before composing, so its patch
  contributes nothing and the official sidebar stays. DevKit is simply absent.
- **Version exemption** (`dsh plugin allow-version`): the shell loads against an
  unverified DSH. The shell has no error boundary above it — a render failure takes the
  left column with it. Grant exemptions for this package only deliberately.
- **Upstream drift**: silent. Nothing warns you that `SidebarRoot` changed shape
  upstream; only the baseline test at upgrade time does.
