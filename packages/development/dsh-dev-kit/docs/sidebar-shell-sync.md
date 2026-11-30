# Sidebar shell: upstream sync

DevKit owns the left sidebar shell. `src/client/sidebar-shell/` is a **controlled
adaptation** of `@deepseek-ai/dsh-client-ui-sidebar`, vendored because rc.5 exposes no
public seat for a second sidebar view: the shell is the only place a view tab can live.

That copy does not update itself. **A DSH upgrade is a manual sync.**

## Baseline

| Field | Value |
| --- | --- |
| Upstream package | `@deepseek-ai/dsh-client-ui-sidebar` |
| Baseline version | `0.2.2-rc.5` |
| Upstream source | <https://github.com/deepseek-ai/deepseek-harness/tree/9c2670d3bce5275e0d1610272958121af87787bb/packages/client/ui-sidebar> |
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
| Browser seat | `BrowserViewsFrame.tsx` replaces the single browser outlet with a fixed native pane plus keyed extension panes | The whole point: a second view without copying the browser |
| View seats | `contract/views.ts` declares `sidebar.workspaces.view.tab` and `.view` | Public registration surface for other plugins |
| Tab strip | Rendered only while `views.tabs.length > 0` | With no extension view the shell must be indistinguishable from official |
| Tab strip geometry | The strip carries no top padding, is one 32px row tall and publishes that height; while `[data-view-strip]` is present the shell's 8px gap above the region tightens to 4px | The strip is DevKit-only, so its own gap doubled the shell's and read as a hole between two stacked controls; the published height must equal the room every body subtracts. It is view chrome that stays visible while a list scrolls, so it spends a row, not a toolbar |
| Pane room | `.frame[data-wide] .pane` is `height: calc(100cqh - var(--dev-kit-view-strip))` and `container-type: size`, so a body's `100cqh` is the room under the strip | The official browser sizes itself against the shell viewport and cannot know about the strip; without the pane owning the subtraction it was one strip taller than its room and scrolled the tab strip away |
| Scrollers | `scroller-broker.ts` arbitrates two section-scroller binders, active pane only | Two panes cannot both own the wheel handoff |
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
   `tests/sidebar-shell/baseline.test.ts`, `engines.dsh`, the `@deepseek-ai/*` peer
   versions and the baseline table above. Keep them in one commit with the port.
4. **Re-check the contract surface.** Confirm the official `ui-sidebar` still declares
   the seats this shell re-declares (`sidebar.workspaces`, `sidebar.settings`,
   `sidebar.footer.action`, `sidebar.session.action`, `sidebar.panel.icon`,
   `sidebar.panellist*`, `sidebar.brand.*`, `sidebar.toggle.badge`). A removed or
   retyped seat is a breaking change for the shell and for `ui-workspace`.
5. **Run the gates.** `pnpm check`, then pack, then the preview matrix below.
6. **Update the attribution** in `THIRD-PARTY-NOTICES.md` (new baseline version and
   commit) in the same commit.

## Verification matrix

Run on the preview Host after any sync; all of it, not a subset.

| Case | Expectation |
| --- | --- |
| Classification off | No tab strip at all; sidebar renders; no page errors |
| Classification on | `会话` / `分类` tabs; rows render; no page errors |
| Collapsed rail | Rail width, icon order, fade settle unchanged |
| Phone drawer | Full-width drawer, no tab strip inside it |
| Scroll | Wheel handoff continues from the shell into the list; the tab strip stays visible in both views; the classified toolbar, Workspace row and category header stay pinned under it; no stray scrollbar on hover |
| Compatibility | An `engines.dsh` mismatch skips the whole bundle and leaves the official sidebar |

## Failure behaviour, stated plainly

- **Incompatible DSH**: the launcher skips the bundle before composing, so its patch
  contributes nothing and the official sidebar stays. DevKit is simply absent.
- **Version exemption** (`dsh plugin allow-version`): the shell loads against an
  unverified DSH. The shell has no error boundary above it — a render failure takes the
  left column with it. Grant exemptions for this package only deliberately.
- **Upstream drift**: silent. Nothing warns you that `SidebarRoot` changed shape
  upstream; only the baseline test at upgrade time does.
