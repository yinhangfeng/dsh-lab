# Agent file tree: better-sidebar sync

DevKit's Agent file tree tab reuses `dsh-better-sidebar`'s explorer. `src/client/tree/upstream/`
is a **verbatim copy** of that explorer's runtime closure, plus a small set of anchor patches.

That copy does not update itself. **A better-sidebar upgrade is a manual sync**, and unlike
the official sidebar shell there is no baseline test that fails for you — the copy is
regenerated from whatever version `package.json` pins, so a stale pin is silent. This
document is the procedure that failure used to be.

The `PATCHES` table below is the authoritative record.

## Baseline

| Field | Value |
| --- | --- |
| Upstream package | `dsh-better-sidebar` |
| Baseline version | `0.37.0` |
| **Baseline commit** | `ede7f7dc2fe9ea822af932f53b7f925e0de3c03d` (tag `v0.37.0`) |
| Pinned in | `devDependencies['dsh-better-sidebar']` of `packages/development/dsh-dev-kit/package.json` |
| Commit recorded in | `UPSTREAM_COMMITS` in `scripts/sync-better-sidebar-tree.mjs`; every vendored file header names it |
| Upstream source | <https://github.com/omdsh-dev/DSH-better-sidebar> |
| Local copy | `src/client/tree/upstream/` (53 files) |
| Generator | `scripts/sync-better-sidebar-tree.mjs` |
| Licence | MIT, attribution in `THIRD-PARTY-NOTICES.md` |

The pin is the only declaration of the baseline. Nothing asserts it at test time, which is
why the CI check below exists.

### Why the commit is recorded by hand

The published package carries **no `gitHead`**, and the npm registry metadata has none either
(`npm view dsh-better-sidebar@0.37.0 gitHead` is empty), so a version number alone cannot be
traced back to a commit. `UPSTREAM_COMMITS` closes that gap. Each entry was established by
shallow-cloning the tag and diffing its `src/` against the installed package:

```sh
git clone --depth 1 --branch v0.37.0 https://github.com/omdsh-dev/DSH-better-sidebar /tmp/bs-037
diff -rq --exclude='*.generated.ts' /tmp/bs-037/src \
  node_modules/.pnpm/dsh-better-sidebar@0.37.0*/node_modules/dsh-better-sidebar/src
```

For `0.33.0` and `0.37.0` the two trees are identical apart from `*.generated.ts`, which is
produced at build time and never committed upstream. **When the pin moves, resolve the new tag
the same way and add its commit** — otherwise the next person is back to guessing.

### Baseline history

The copy was forked from `0.33.0` and re-synced to `0.37.0` (`29` → `53` files; upstream moved
the explorer into `client/explorer/`, the shell adapters into `client/shell/`, and split out
`client/ui/`, `client/editor/` and `shared/`). `verify:vendored` only proves that the vendored
copy equals **the installed 0.37.0 plus this repo's patches** — it does not track upstream at
all, so a green check says nothing about being current.

## Why vendored, not imported

Both reasons are structural, not stylistic:

1. `scripts/css-modules.ts` resolves stylesheets with `node:path` only, so a file of ours
   cannot import the package's CSS modules (`explorer/explorer.module.css`, …) by name.
2. Upstream sources do not satisfy this repo's `exactOptionalPropertyTypes`, so typechecking
   them out of `node_modules` fails with errors we cannot fix in a dependency.

The copy **mirrors upstream's `src/` layout**, so every relative import inside upstream code
keeps working untouched — no import rewriting to keep in sync.

## What is vendored, and what is not

| Vendored (copied + patched) | Not vendored (still the installed plugin) |
| --- | --- |
| `client/explorer/file-tree.tsx`, `client/explorer/tree-panel.tsx` | the `betterSidebar` service and its stores |
| `client/explorer/open-in-app.ts`, `client/explorer/open-with.ts` | Host routes (`fs.trees`, `fs.read`, `fs.search`, upload) |
| `client/shell/plugin-settings.ts` | settings persistence and the settings popup |
| the rest of the runtime closure (`client/ui/`, `client/editor/`, `client/locales/`, `client/shell/`, `shared/`, CSS modules) | every other tab type the plugin ships |

At runtime the vendored copy talks to the **installed** `betterSidebar` service through the
`service` prop. That service is the compatibility boundary; see "Vendored version vs
installed version" below.

## Intentional deltas from upstream

The `PATCHES` array in `scripts/sync-better-sidebar-tree.mjs` is the authoritative list.
Every entry is an exact anchor that must match **once**; the generator fails loudly otherwise.
Porting an upstream change means re-applying it **around** these, not reverting them.

| Area | DevKit delta | Why |
| --- | --- | --- |
| Row filter | `filter` prop threaded into `TreePanel` and the tree | The tab filters rows by the usage filter without copying the explorer |
| Fail-closed body | `bodyNotice` prop keeps the toolbar mounted while the body refuses | A blocked tab must not lose its own controls |
| Directory picker | `directoryPicker` suppresses upload and directory-reference affordances | The same explorer also serves a picker where those actions make no sense |
| Row metadata | `rowMeta` injected per row | DevKit's branch/status line rides the upstream row instead of a second component |
| Toolbar seat | `toolbarExtra` rendered inside the search row | DevKit's own toolbar controls live in the explorer's row |
| Search | Global name-search hits run through the same predicate as the visible tree | Search must not offer a path the filter hides |
| Action scoping | File actions are generation-fenced against scope/unmount | A late callback must not act on a different directory |
| Specifiers | `alphaClientSpecifiers()` rewrites bare Client package names to `/client` | See "Host-line specifiers" below |

## Host-line specifiers

Newer Hosts keep each Client package's root as a Client-row stub (`apply` only) and publish
the components at `/client`; `0.2.2-rc` has no `/client` subpath at all. The vendored copy is
source, so the specifier it carries decides which Host lines it can build on.

`alphaClientSpecifiers()` in the generator applies that rewrite to the vendored output, which
keeps `--check` authoritative — the copy is regenerated from the script rather than edited in
place. It lists only packages whose root is a stub on the target line.

The rewrite follows **the package shape, not the release channel**: `0.3.0-rc.1` is an rc
release and its root is still the stub, so the rewrite is required there too. Before removing
it, check the target package rather than the version string:

```bash
node -e "console.log(Object.keys(require('@deepseek-ai/dsh-client-ui-primitives/package.json').exports))"
```

## Vendored version vs installed version

The vendored baseline and the installed plugin version may differ, and usually will: the
baseline is whatever compiles on every Host line the repo supports, while the preview installs
whatever the preview needs.

That is only safe while the service surface this copy uses is unchanged. What the copy
actually consumes from `betterSidebar`:

- `service.fileIcon(path, size)` and `service.folderIcon(path, expanded, size)` — row glyphs.
- `service.getFileActions()`, `service.getTreeToolbarActions()`, `service.getTreeDocks()` and
  `service.subscribe(...)` — row menus, toolbar actions and docks (0.37's `TreePanel` snapshots
  the latter two on mount and on every registry change).
- the settings RPC reached through `plugin-settings.ts` — exclude/open-with preferences.

Check those before assuming a newer install is fine. Measured upgrade (0.33.0 → 0.37.0):

| Item | Result |
| --- | --- |
| Source layout | `FileTree`/`TreePanel`/`open-in-app`/`open-with` moved to `client/explorer/`; `api`/`prefs`/`plugin-settings` to `client/shell/`; `locales.ts` to `locales/index.ts`; `sidebar.module.css` → `explorer/explorer.module.css`; new `ui/`, `editor/`, `shared/` |
| Runtime closure | 29 → 53 files |
| `open-in-app.ts` | now resolves the DSH 0.4 `remote:desktopFiles` service; degrades to no control if absent |
| `TreePanel.tsx` | now calls `service.getTreeToolbarActions()` / `service.getTreeDocks()`; fakes must provide them |
| `PATCHES` anchors | 28 anchors needed re-alignment after the move |
| Upstream engines | DSH `>=0.4.0-rc.1 <0.5.0`, Node `^24.22.3 \|\| >=26.13.1`; DevKit declares `>=0.4.0-rc.1 <0.5.0-0` (the `-0` keeps 0.5.0 prereleases out) and the same Node range |

An additive service change is tolerable; a removed or retyped member this copy calls is not.

## Sync procedure

1. **Bump the pin.** Set `devDependencies['dsh-better-sidebar']` in the DevKit manifest to the
   target version, then `pnpm install`.
2. **Regenerate.**
   ```bash
   node scripts/sync-better-sidebar-tree.mjs
   ```
   Success prints `53 files vendored`. Failure names the first anchor that no longer matches
   exactly once and prints the anchor text — that is the signal to align by hand, not to
   loosen the anchor. The generator reports stale files instead of deleting them; remove
   those upstream-removed files before continuing.
3. **Align a failed anchor.** Open the target file in the freshly installed package
   (`node_modules/dsh-better-sidebar/src/…`), find where upstream moved the code, and update
   that `PATCHES` entry's `find`/`replace` so the delta survives the move. Re-run until clean.
   Record any anchor whose *intent* no longer applies in the delta table above.
4. **Update the baseline table** here and the version in `THIRD-PARTY-NOTICES.md` in the same
   commit as the port.
5. **Check the Host-line specifier rewrite** still lists the right packages for the Host line
   the repo targets (see above).
6. **Run the gates.** `pnpm check` (which now includes the vendored `--check`), then pack.

## CI check

CI runs:

```sh
node scripts/sync-better-sidebar-tree.mjs --check
```

It exits non-zero when the vendored copy differs from what the pinned version generates — the
same guarantee the generated file headers describe. `pnpm check` runs the same command, so a
local gate and CI agree.

## Verification matrix

The vendored tree is exercised by the DevKit × better-sidebar cases in
After a sync, at minimum:

| Case | Expectation |
| --- | --- |
| D1 | The task-directory entry injects DevKit's metadata row into the explorer: directory row plus `agent-tree-meta` (branch/status) |
| D2 | An RPX badge in the tree opens the RPX panel |
| D11 | The task directory tree renders rows and the RPX entry |
| Manual | Filter narrows rows without leaving stale hits; the fail-closed notice keeps the toolbar; the directory picker hides upload and reference affordances |

A generator that runs clean but a preview that renders wrong means the port lost a delta —
compare against the delta table, not against upstream.

## Failure behaviour, stated plainly

- **Anchor drift**: explicit. The generator refuses to write a copy whose patch no longer
  applies, so a stale tree cannot ship silently.
- **Stale pin**: silent until someone runs the generator or `--check`. That is what the CI
  step above closes.
- **Installed version ahead of the vendored baseline**: tolerated only while the service
  members listed above are unchanged; the preview matrix is the evidence.
- **Wrong Host-line specifier**: the copy resolves on one Host line and fails on the other,
  as a module-resolution error rather than a type error.
