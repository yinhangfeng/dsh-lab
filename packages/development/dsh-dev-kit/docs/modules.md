# Dev Kit · 模块手册

每个模块的开关、选项、路由与边界。首次上手看 [README](../README.md)，英文见 [README.en.md](../README.en.md)。

## DevKit settings

A single **DevKit** entry in DSH Settings owns one group per feature module. Every
group opens with its own switch, so any module can be turned off without touching
the others:

| Module | Switch | Module options |
| --- | --- | --- |
| Task directories | `directoryMenu` (default true) | `menuInHeader` (false), `menuInSessionMenu` (false), `menuInComposer` (true), `workspaceOnly` (true), `showTerminalAction` (true), `gitStatus` (true), `agentMarkers` (true), `agentFileTree` (true) |
| code-server | `showCodeServerAction` (true) | `codeServer.origin`, `codeServer.port`, `codeServer.basePath` |
| Quick commands | `quickCommands` (true) | — |
| Repository references | `repositories` (true) | — |
| Session documents | `sessionDocs` (true) | `docsSkill` (true) |
| Outline | `outline` (true) | — |
| Default sidebar | `sidebarDefault.enabled` (false) | `sidebarDefault.autoOpen` (true), `sidebarDefault.tab` (empty keeps the guide) |
| 常用模型 | `modelFavorites` (true) | `modelFavoritesCount` (8; dropdown 3/5/8) |
| Phone side-panel gestures | `mobileNav` (true) | `mobileDrawerWidth` (true), `mobileSideCardClose` (true) |
| Turn navigation | `questionJump` (true) | `turnRail` (true) |
| Session task state | owned by the same switch | Host-owned `running`/`waiting`/`unviewed`/`unacknowledged`/`idle`; a turn that ends while its Session is engaged becomes `unacknowledged`, otherwise it stays `unviewed` until the reader acts in it or leaves it, and explicit confirmation clears either finished state. Route `GET|POST /dev-kit/api/session-organization/states` |
| Session handoff | `handoff` (true) | Composer-tail button, Session-menu row and one frame-level dialog: a side fork of the source Session writes a self-contained brief (the reader's own words are the only prompt), the reader edits it, then delivers it as a draft into a new Session, into an existing one, or into a fork. The source Session records nothing; the generator is archived after a successful delivery and cancelled on a tool approval or after 180 s |
| Session organization | `sessionOrganization` (false) | `sessionOrganizationDetails` (false), `sessionOrganizationAutomatic` (false), `sessionOrganizationAllowCreate` (false), `sessionOrganizationModel` (target Session's main route); category and Workspace entry prompts and presets ride this switch with no extra one, and so do the Session menu's move and reclassify entries; the read-only preset roster is `GET /dev-kit/api/session-organization/presets`; uses the bundled sidebar shell |
| GWM | `gwm.enabled` (true) | `gwm.source`, `gwm.globalExecutable` |
| RPX (read-only) | `rpx.enabled` (true) | `rpx.stateDirectory` (empty uses `~/.stacks/rpx`) |
| Idle-window restart | `idleRestart.enabled` (false) | schedule, limits and the explicit restart control |

Each switch is a `.volatile()` leaf, so a saved change applies to the running Host
without a plugin reload. Finite vocabularies (`idleRestart.method`,
`idleRestart.timing.kind`, the time zone, the weekdays) render as dropdowns or
toggles rather than free text, and the idle schedule shows only the fields the chosen
timing kind reads. A switched-off module is **not mounted**: it costs no timer,
no subprocess, no storage open and, for the separately loaded bundles, no script.

- **Task directories** — the composer strip, the header button, the Session "More" entry and the
  shared dialog disappear, and the Host observer suspends: it drops its in-memory
  index, ignores Session events and stops writing, while the persisted index stays on
  disk. Re-enabling rehydrates from that index and the Session log, so the first
  snapshot after a re-enable rebuilds instead of appearing instantly. The file tree
  switch is an option of this module, so the sidebar tab is unregistered with it; a
  Host without better-sidebar never had the tab and keeps the menu.
- **Git status** — no Git probe runs at all; the rows keep their other metadata.
- **Agent tags** — only the row badges disappear; the shared observer keeps folding
  the activity the menu itself needs.
- **Terminal action** — a row action of the menu module, so it sits in that group and
  greys out with it: the menu action disappears and its launcher bundle is not
  loaded. Terminals that are already open keep running.
- **code-server** — the link action and sidebar guide entry disappear, its tab type/body
  are unregistered and its launcher bundle is not loaded. Existing tab records and saved
  connection fields stay; frames are released and the connection fields grey out. Re-enabling
  restores the entry and allows retained tab records to render again.
- **Quick commands** — the composer entry disappears, and the command store is closed
  and its five routes unregistered. Saved commands stay in storage for the next enable.
- **Session documents / Outline** — the tab type is unregistered, the tab leaves the
  guide, and neither bundle is loaded. The document routes are unregistered too.
- **常用模型** — the model menu's quick picks disappear, the Host stops counting
  model calls, and the owner-only usage routes are unregistered. The saved counters stay
  in storage, so re-enabling continues the same ranking instead of starting over. Each
  pick also carries a row-level remove button that clears that pair's counters (and the
  remembered reasoning effort) after a confirmation; the model stays in the full list and
  reappears in the ranking once it is used again.
- **Session organization** — both Needs attention and Classified tabs/bodies and the classified
  secondary-row/toolbar seats are unregistered,
  declaration waits and UI polling stop, and the owned data route withdraws before its KV drains.
  Saved task sets and assignments remain. The bundled sidebar shell keeps
  the unchanged official browser. Owned model and batch work is cancelled and drained before the
  audit/data units close; no Session Agent or acknowledged assignment is rolled back.
- **GWM** — the `gwm` shim and its PATH entry are removed, and the status route and
  skill provider are unregistered, so the integration leaves the skill catalog.
- **RPX** — the authenticated discovery route unregisters and the tree immediately hides
  RPX badges and dialogs, and the panel's refresh stops re-reading registrations. Pending
  browser reads are cancelled and any embedded rpx frame is destroyed. rpx itself, its
  services and any page already open in another tab are not stopped or modified.
- **Phone side-panel gestures** — the swipe listener is removed (not just ignored) and
  both options below grey out. Nothing else changes: the frame's own top-corner openers,
  the drawer and the side card keep working exactly as before.
- **Widen the session drawer** — the attribute that gates the width override is dropped,
  so the frame draws its own width again. Nothing else changes.
- **Show the side card's close button** — the corner control disappears and the closing
  drag is detached, so the card is closed from its own strip control again; the drawer's
  scrim still works.
- **Turn navigation** — the phone control is not drawn and everything it owns is detached:
  the scroll and resize listeners, the content observer, the Session-switch watcher and the
  settle timer; and the body attribute that holds the Host's desktop rail open is dropped,
  so the rail returns to the shipped rule and disappears once the conversation column is
  narrower than 900px. Nothing then observes the conversation, and the rail's own marks,
  placement and vertical band are never touched. The rail switch inside the group is an
  option of this module: it greys out with it and controls only whether the rail is held
  open, never whether the phone control is drawn.
- **Idle-window restart** — the poll timer stops. The status route and the
  `dev_kit_maintenance_status` tool stay registered so a disabled configuration can
  still report `enabled: false`; they cost nothing until called.

The main DevKit browser bundle loads with the plugin (`immediately: true`) and carries
the settings page and the menu code itself, so that one file is present whether or not
its modules are on. Everything a module would do at runtime is gated as listed above.

The panel is built from the official settings primitives: `SettingsForm` draws the
frame (unavailable and read-only notices, the save failure, the save control), and
`SettingsValueField` draws every value field with its label, hint, invalid message and
reset-to-default affordance. Switches use `Checkbox`, the GWM source uses
`SegmentedControl`, and the restart confirmation uses `Modal`. Two local pieces remain
on purpose: a native `<select>` for finite vocabularies, because the primitives export
no select control, and a discard control plus a saved line, because the official frame
offers neither.

One group per module makes this page long, so every group **starts collapsed**. The header
row keeps the module's own switch — a collapsed page still turns any module on or off, and
only that module's options wait behind the click — and the whole title row is the disclosure
target (`aria-expanded` on the button, the body mounted only while open). Expansion is a
browser-local reading preference: it is remembered in `localStorage` per group and never
enters the settings document, so it does not follow the profile to another device; a blocked
storage costs the memory, not the page. A group holding an invalid draft reopens itself,
because a hidden field that blocks the save would leave a disabled button with no visible
reason. The docked save row below keeps saving reachable while the page is scrolled.

The frame's save row is docked to the bottom of the settings scroll column instead of
sitting at the end of the form: the row stays visible while any group is edited, and it is
still the only save control on the page. The dock is a stylesheet rule on the frame's last
row — the primitives expose neither a sticky footer nor a footer seat — so
`tests/client/settings.client.test.tsx` asserts that shape and
`tests/settings-styles.test.ts` pins the rule. Fields also carry `scroll-margin-bottom`
so keyboard focus stops above the docked row rather than under it.

Settings apply across conversations in the current profile. A draft saves only its
edited leaves with a revision fence, retaining unrelated settings; clearing a field
stages an `unset`, so the field re-inherits the composition layer instead of being
rewritten with a copy of it. Invalid connection fields are explained before saving;
refusal/read-only state is explicit. Saved code-server connection changes may reload
existing DevKit editor frames; DevKit does not start code-server, probe it
automatically, or collect/manage its credentials. Future feature settings join this
same page as required by [the package guide](AGENTS.md).

## GWM integration

Dev Kit ships `@vuact/gwm` as a runtime dependency, so a workspace whose root contains
`.gwm-config.json` can use `gwm` without a global installation. **Settings → DevKit → GWM**
owns the switch and shows the resolved versions.

- `gwm.enabled` (default true), `gwm.source` (`builtin` by default, or `global`) and
  `gwm.globalExecutable` (optional absolute path; empty finds `gwm` on PATH).
- Built-in mode writes `$DSH_HOME/dev-kit/bin/gwm`, a two-line shim pinning this Host's
  Node executable and the packaged `dist/cli.js`, then prepends that directory to this Host
  process's `PATH`. Model shell calls, quick commands and Host-spawned terminals inherit it;
  disposing the plugin or switching to `global` removes exactly that entry.
- The built-in skill is contributed through `ctx.skills.registerProvider` and is listed only
  for a workspace root that contains `.gwm-config.json`. Its rank (300) outranks a
  user-installed global gwm skill but not project-level skills. `global` mode contributes no
  skill, so an installed one keeps winning.
- `GET /dev-kit/api/gwm` (owner-only) reports enabled/source, PATH injection and both
  versions. The settings row renders it read-only; probing a global install runs
  `gwm --version` with a 3-second timeout and caches the answer for 60 seconds.

Limitations: `PATH` is process-wide, so the binary resolves in every Session of this Host,
not only in gwm workspaces; the workspace gate applies to the skill and to later UI work.
Built-in and global gwm must not mutate the same workspace concurrently — their on-disk locks
and checkout metadata are only compatible within one version — so the settings row shows both
versions and uninstalling the global CLI after switching is recommended. The Windows shim is
not implemented. This module does not create or remove worktrees, run `gwm gc`, or install the
skill into a workspace directory.

### Menu locations

On desktop (at least 768px), all three directory seats open the **Task directories**
sidebar tab rather than a dropdown. On mobile they reuse the existing shared Modal:
its main content is `AgentTreeView`, initially filtered to directories this task used.
The upper-right **Open in the sidebar** action docks that same view. Both seats use
one workspace-rooted `TreePanel`, not separate checkout cards or a recent-list forest.
Its global search, refresh, original name/type/folders-first sorting, upload controls
and folder creation remain available; with RPX enabled that one refresh button also
re-reads the RPX registrations decorating the rows, so the toolbar never carries two
refresh icons. Directory rows are compact single lines with
`@branch`, Git state, a `cwd` pill on the directory the Session's own shell stands in and
compact agent-ownership chips (the existing Agent-marker switch hides the chips) immediately
after the name; the original context menu retains file operations, external editors,
native terminal and both code-server open modes, plus **Copy branch name** for the checkout
containing the clicked row (a row without a branch reports that instead of copying). While the
recent filter is on, only the
ancestors of the used checkouts are expanded automatically, so those checkouts are visible
without opening their contents; the checkouts themselves stay closed and a manual collapse
is respected. With nothing used yet the filter is reported as unavailable and the workspace
tree stays browsable instead of showing an empty panel.
A small compact-sparkle icon (no visible text, with a localized accessible name and a shared hover/focus Tooltip) marks only the first directory from the existing aggregate
MRU list (workspace fixed rows, pins, cwd and composer leading rules are not MRU).
It also identifies an exact target inside a compact folder chain. Activity updates
only change metadata/filtering, never sort, auto-expand or navigate. A removed first
MRU target is not replaced with a badge on the next row. There is no recent sort option,
second recent-directory list or auxiliary list placeholder. No-use/loading/failed reads
fail closed, with empty/loading/retry states beneath the retained toolbar. Scope changes
cannot paint another Session's rows. The dialog's recent-only switch starts on
independently of the tab's saved filter preference.
On mobile the Modal closes only after an accepted native terminal, code-server's
**sidebar** leaf, a file open (including a file-search hit), or the upper-right dock.
Submenu parents, directory browsing/search, new browser tabs, external editors/reveal,
copy/download/ZIP, upload and file-management actions leave it open. Failures remain
visible. An instance-owned navigation context prepares the matching Session's public
rendered sidebar scope before launching; close/reopen, scope changes and disposal fence
late results by the original Modal key. Closing after terminal acceptance does not abort
its launcher-owned shell-directory initialization. Desktop and the original explorer do
not receive that close callback.
The dialog reads exclude/open-with preferences through better-sidebar's public settings
RPC, using an owned adapter rather than reaching into its private sidebar store. Exclude
preferences must load successfully before files are shown; failure has an explicit retry.
Open-with pin writes are serialized, re-read the latest document and use its revision fence,
so closing/reopening a view cannot discard another queued pin. The sidebar supplies its
public file-reference callback; the mobile Modal cannot acquire a Session-scoped composer
facade. Its unavailable reference buttons are hidden without an inline reminder by a component-owned, hashed-class selector scoped only to this tree
wrapper (a local exception because the vendored tree has no availability prop); the original
better-sidebar explorer is unaffected.

Three seats open the same directory view: the conversation header (`menuInHeader`), each
Session's More menu (`menuInSessionMenu`), and the ambient strip below the composer
(`menuInComposer`). All entry/title/ARIA names use **Task directories / 任务目录**, matching
the sidebar tab; the usage-filter toggle is **Task directories only / 仅任务目录**. This is
naming only: historical membership, the leading-directory rule and the most-recent marker
remain independent and unchanged. `directoryMenu` is the master switch: off hides all three
and stops the observer, while each seat's own switch only decides whether that seat renders.

On desktop, the composer strip is the first item on the left below the input, before performance
and token metadata. The narrow-layout strip uses the full available row above the input,
including the composer-aligned side clearance; it does not inherit the desktop 45% share.
Repository and branch text remain complete when they fit, and ellipsize only on real overflow
while fixed Git/pin indicators retain their space.
The strip is hidden on the new-conversation hero while the Session's public `blank` lifecycle
flag is true; neither desktop nor narrow composer seats mount its readers there. Once the
Session becomes a conversation the appropriate seat appears automatically, and returning
to a blank Session removes it again. The workspace selector and other composer controls
remain unchanged. The strip names one checkout — `repo @ branch` plus the same Git badges
the rows use — and opens the shared view when clicked. Before a conversation has used a checkout it leads with
the workspace root: named `repo @ branch` when that root is itself a checkout, otherwise just
the folder name, so the entry never disappears and reappears mid-conversation and never claims
a repository identity it does not have. Its leading row is a fixed rule, not a heuristic with a
hidden tie-break: the operator's pin, then the seat Session's own committed cwd when that cwd
sits inside a known checkout, then the checkout with the newest confirmed Agent write, then the
last directory any Agent touched, then recent-activity order. A shell parked at the workspace
root never claims a repository, so the strip shows nothing rather than a bucket. It renders
nothing until both its snapshot and its pin have arrived, so the leading row never changes after
first paint.

Right-click the composer strip (or focus it and press `Shift+F10`) for shortcuts on the
checkout it displays. The regular click still opens Task directories. The shortcuts reuse
Terminal and code-server, and copy the absolute path, workspace-relative path or branch name
when available. `RPX services` reads the Session's RPX summary on selection, without opening
or warming the directory tree. The RPX sidebar re-reads the summary on this shortcut even
when already open. That visit requires the exact requested project: if it disappeared, the
panel reports it rather than loading a different project. Ordinary RPX opens still fall back
to the first available project if the saved one is gone. The shortcut needs the RPX sidebar tab
and respects both feature switches. Changing Session or displayed directory closes the menu
and cancels pending work without replacing the trigger. File mutations remain in the tree.

The pin is user state, not derived activity: it is stored per Session in the `dev_kit_directory_lock`
KV record and served by the owner-only `/dev-kit/api/directory-lock` route (GET reads, POST sets or
clears). It never changes because an Agent moved. Saved pins and the composer leading rule
remain intact; a pin missing from the current snapshot makes the strip fall back to the rule
above instead of retargeting or hiding. Pin/stale-pin row actions belong to the retained legacy
recent-list consumer, not to the restored Agent tree; this tree does not add a second list or
migrate those controls.

`menuInSessionMenu` adds `Task directories` inside each Session's existing More menu.
While the captured Session's More menu is open, the entry shows its committed current directory inline (not a child Agent's latest file activity); no subtitle is shown for the workspace root, loading or unavailable data. The shared observer is released when the menu closes, without scanning sidebar rows.
It opens a shared directory view in the official Modal, owned by `shell.overlay`
so closing the parent menu cannot destroy it. No Session row subtitle, wrapper,
replacement or constant sidebar scanning is installed.

On mobile, browsing another Session's directories in the Modal does not select it.
On desktop, its More entry navigates through public `uiWorkspace.openSession` and
waits for that Session's public on-screen scope, then reveals the column through
`sidebarRight.isExpanded` / `toggleExpanded` and opens its Agent tab once, after a
render-frame fence. `mounted` publishes before React renders and is not a closed-panel
indicator. Supersession, user navigation and disposal cancel the request. A current-target
open failure falls back to the existing Modal with a notice; an unknown/changed scope
never receives a late Modal. Folder/new-terminal/
sidebar code-server actions navigate through public `uiWorkspace.openSession`,
then wait for a matching `sidebarRight.mounted` React commit before executing.
Superseded, closed or expired requests are cancelled; no command is issued to a
newly selected unrelated Session. Middle/modified native code-server links require
no Session switch. The popup uses the same directory rows, path/cwd and launcher logic.

Git state is read-only, memory-only and shared per checkout epoch with a 60-second
readable TTL, a 5-second refresh gate and inflight deduplication: clean means no staged, unstaged, untracked or submodule
changes. It does not mean pushed, tested or merged. Porcelain-v2 branch headers separately report local-upstream ahead/behind counts: up-arrow means local commits not in the upstream ref; down-arrow means upstream-ref commits missing locally; both means divergence. The comparison uses locally cached Git refs and **never fetches, pushes, pulls or contacts a remote**. No configured upstream, detached/unborn HEAD and unknown comparisons are distinct non-synchronized states, available in tooltips; normal states add no visible badges. Failure/removed/stale status is
unknown, never clean. Probes inspect at most16 checkout roots per requested snapshot,
plus its workspace root; remaining roots are unknown. No filenames are transmitted
or stored as status, and non-Git roots may be unknown when Git cannot positively identify them.

## Directory cache and background budget

`GET /dev-kit/api/directory-summary?sessionId=<id>[&revision=<rev>]` returns only the main Agent's committed cwd/workspace and cached checkout hint. It never requests Git status. Existing `directories` schema1 remains supported; its GET/HEAD reads the published cache and early-304, not `persist` or Git. An uninitialized detail returns503/unavailable with `X-DevKit-State: initializing`; new clients display loading while one bounded background initialization prepares it. Visible detail clients add `git=1` to request a renewal: a fresh page load reuses the cached reading without demanding Git (a cached `unknown` reading is renewed at the next scheduled poll), an explicit refresh demands renewal at once subject to the Host's 5-second gate, and the ambient reader renews at most every 30 seconds. A clean/dirty reading stays readable for 60 seconds; unknown and non-Git readings keep their shorter negative cooldown. Closing stops detail polling; requests without `git=1` cannot perpetually restart Git. Identity indexing uses resumable 512-path batches and a 4096-path shared pending budget; completing a batch wakes deferred work without requiring another Session event. Disabling observation retires its queued work, and a resumed Session does not wait for or accept results from the previous observation epoch.

Raw facts and confirming-result times persist independently with a one-second coalescing window; explicit Session flush saves the current cut without waiting for Git. Compaction and capacity checks run at these durability checkpoints, not once per event: pending identity carriers remain separate, recent facts are capped at 20,000 (or the configured smaller window), first-use witnesses at 4096, and receipts at 512. The identity cache admits at most 24,096 entries without evicting existing frozen proof; a new over-capacity path remains explicitly unknown even after cache GC or restart. Capacity eviction reports truncated coverage rather than claiming a complete index. Raw source watermarks and materialized index cuts are separate. Cold Sessions use the public persistence revision/metadata rather than observing the same log repeatedly. Missing/failed history is never periodically re-enriched merely because a GET happened.

Confirmed historical checkout rows retain their identity, last-use time and root presence across normal same-source append and index rehydration. New unidentified paths remain in `unresolvedPaths`: an ancestor prefix does not prove checkout membership, advance that ancestor's MRU, or authorize a write. Capture-time descendant metadata cannot overwrite a later observation of the checkout root. Source replacement/conflict and bounded index eviction remain separate policies, not an unconditional cross-epoch union. The task tree's recent filter includes identified historical roots independently of present/inaccessible/removed metadata; its single filesystem-backed TreePanel still cannot display a truly deleted directory without a synthetic node, which this view does not add. The original MRU target is retained, never moved to the next surviving row.

Path identity discovery remembers successful observations by canonical checkout root as well as by the directory probed. A sibling path can reuse a fresh observation only after metadata validates the root and Git administrative files, checks every intervening directory for nested `.git` or bare-repository markers, and rechecks the input's canonical path. The first reuse confirms root discovery once after the metadata snapshot; concurrent readers share that confirmation. Root evidence and cache capacity stay bounded, and reuse never extends the original TTL. Missing metadata, changed markers, nested repositories, or Git administrative paths fall back to normal discovery. File presence remains per-path; Git status polling and capture-time write attribution are unchanged.

All identity/status Git work uses public managed subprocesses and one global budget: two active Git calls, four starts/second and burst eight, with a bounded queue. Inflight work survives TTL eviction; unavailable results have a negative cooldown. Cache expiry only makes retry eligible; it does not start a process by itself. Status expiry keeps the earlier reading flagged stale (never stale-clean) until a useful visible refresh replaces it; a checkout with no reading is unknown. Read-only Git results remain separate from proof that an Agent wrote files.

A write must retain its original frozen checkout identity or a capture-time FS-validated identity fence. Confirmed paths and positive write/time proof cannot be downgraded by late metadata after receipt eviction; facts retain their execution tool identity for this check. Legacy facts without that identity keep their existing proof but do not accept an unbound late receipt. Source deletion is admitted only by its current observation epoch and owner; a retired in-flight deletion restores its durable checkpoint before newer queued writes proceed. A crash before identity confirmation keeps the raw positive mutation/time but unknown checkout attribution; metadata discovered after restart cannot attach that old write to a replacement repository. Header/cursor source conflicts preserve the old index and fail closed rather than merge same-id replacement logs. No migration clears old schema1 indexes.

## Menu

The menu uses the Host's shared `Menu`, `Button` (`ghost`/`sm`), `Tag` and `Tooltip`
components. Folder and failure-retry glyphs use official `Icon*` exports. Neither qualified
Host exports a semantic terminal icon; it remains a currentColor SVG in an official Button.
code-server uses its upstream favicon (Coder C + cursor), adapted to currentColor; see
[third-party notices](THIRD-PARTY-NOTICES.md). It is not the VS Code mark.

Both qualified Button implementations render only buttons. The native code-server anchor
is a necessary exception for true href/middle-click/context-menu behavior, wrapped in the
shared Tooltip. Local semantic-token styles give that link a matching 28px footprint.
Menu still owns material, outside/Escape dismissal and Tab activation; a local directional
walk includes links (official Menu walks buttons only), with guarded link focus restoration.

- Click a directory row to open the existing **folder window** supplied by the unmodified public
  `dsh-better-sidebar` (qualified on 0.32.0 / DSH 0.2.2-rc.1).
- Each row has **New terminal** and a **code-server link**, aligned to the title line, not the
  whole item's center. Ordinary click/tap opens code-server in the sidebar; middle click,
  Ctrl/Cmd/Shift click, right-click and long-press use native href behavior in a new tab.
  The validated absolute directory is encoded as the folder query. Invalid/unavailable URLs
  have no href; embedding failure is explicit and never silently changes click semantics.
- Checkout rows retain two lines: name/muted bounded branch, then relative path, even when the
  path repeats the name. The second line uses the full row width below the title-aligned launchers; only the title reserves their column. Workspace is a compact single line without a `.` path. Outside paths
  use `../`; other Windows volumes stay absolute. Full absolute paths remain in tooltips.
- No always-visible refresh action. Closed header/More and quick commands use a small committed-cwd summary cache. The ambient composer strip holds a detail reader for the whole Session, so detail polling runs whenever a Session is open (about every 5 seconds); opening the shared menu or Modal polls immediately, and every reader — the strip included — receives that result. A poll stays cheap because a pass only reads cached data; a visible reader renews checkout status at a 30-second demand gate (one `git status` per visible checkout, readable for 60 seconds), an explicit refresh asks for renewal immediately (the Host runs at most one pass per 5 seconds), and a fresh page load reuses the cached reading without starting Git (a cached `unknown` reading is renewed at the next scheduled poll). Checkout identity (repository, git dir, kind) is re-resolved on a five-minute gate, and presence is checked by a stat every pass. Same-revision responses do not rerender unchanged state. Read failures show a text retry. Refresh cannot recover unobserved internal shell/script changes; cwd means committed Agent Session cwd, not live shell cwd.
- `cwd` follows the natural-width path; confirmed uncommitted file changes show an accessible file-diff (+/−) icon afterwards; ahead/behind show small directional arrows with counts independently. Clean/unknown/non-Git status has no visible badge; absence of the icon is not proof of clean status.
- With one Agent, only the current `cwd` marker is shown; repeated Main Agent tags are suppressed.
  Tasks with multiple Agents retain ownership labels and cwd markers on each relevant directory.
  Main Agent is first; children/teammates follow by latest committed activity time from their own
  Session (inherited history excluded), with a stable ID tie-break. Unknown external activity
  stays unknown/last; old snapshots fall back to known directory-use timestamps. Workspace and
  checkout rows use the same rule. Only the complete leading labels fitting the available width
  appear; the rest are hidden, without partial chips, wrapping, a More count or horizontal scrolling.
  Workspace title and launch actions retain their width.
- Sort by the maximum last confirmed checkout-use timestamp across related Agents. A → B → A
  yields A/B, with stable tie-breaking. Menu clicks do not count as Agent activity. The seat's
  workspace root is excluded from the MRU; a fixed whole-workspace action remains available.
- Header and Session More summaries both describe the **main Agent's committed current cwd**,
  not the child Agent's newest file activity. Desktop header text uses its matching checkout root
  name; the tooltip preserves the full inner cwd. Unknown checkout identity uses the cwd name,
  not another Agent's older checkout. At the workspace root the redundant text is omitted.
  Below 768px, the text is hidden and the menu remains a 28px icon button.
- Click/tap or right-click the path to open a small official copy dialog with absolute
  and workspace-relative copy actions. Workspace row right-click opens the same dialog. Another
  Windows volume cannot be copied as a relative path. Clipboard rejection is explicit, with a
  selectable full path fallback; no deprecated clipboard write fallback or credential access.
- Agent labels open that Agent's conversation through public `uiWorkspace.openSession`, not a
  new detail page, Files tab or execution-directory change. Startup-only external/unavailable
  Agents cannot navigate. Copy/path/Agent controls are siblings of the row's folder action,
  never nested buttons. Copy does not select another Session or launch a terminal/editor.
- A small plain-pencil icon on an Agent label means **this Agent previously modified files in
  this exact checkout**. It stays after later reads, commits or reverts; it is independent of
  current Git dirty status. No icon means no retained positive proof, **not read-only**.
  With one Agent, the icon remains even outside its current cwd, without repeating the Agent name.
  The user-selected 14px currentColor SVG has no editor/action box; it inherits the label color
  and adds no visible read/write wording. Existing Agent navigation and accessible status text remain.
  Hover shows the greatest known confirming-result record time as `YYYY-MM-DD HH:mm:ss` in the
  browser's local timezone; old records without that time omit it. It is Session result-append
  time, not call start, exact file-IO completion, a Git probe clock or proof of IO ordering.
  Touch-hold an Agent label for 500ms to view its unabridged recorded name/ID, committed cwd,
  directory and write information in the official Modal; Shift+F10 provides the keyboard equivalent.
  Movement before the hold threshold, scroll, cancellation, Session changes and unmount cancel
  pending holds. Reading details does not navigate; a fresh ordinary tap still opens the conversation.
  Closing returns focus to the visible original label (or header fallback).
  Write/edit use actual changed before/after or tool-owned applied-result metadata; committed
  patch effects include create/delete/move and known partial effects. Requests, denials, no-ops,
  Shell success, external startup cwd and another Agent's Git changes never imply a write.
  Workspace-root evidence is bound to that Agent's actual workspace root, not a child's different root.
  Evidence is bounded and additive: old path-only indexes and late paths lacking a frozen checkout
  identity stay unknown; compressed/recent-history clipping preserves retained positive bits.
  No command text, file body, diff content or speculative Shell mutation inference is stored.
- Agent tags in the menu add `cwd` when that Agent's committed Session cwd is inside the checkout.
  The longest separator-bounded root wins (including nested submodules); unknown, removed or
  ambiguous repository identities are not guessed. Workspace cwd is marked on the fixed row.
  Cwd markers neither change the MRU order nor represent a user's file/terminal selection.
- New activity never automatically switches a tab. Removed or inaccessible paths are not silently
  redirected. Actual load/launch failures are shown; coverage diagnostics do not occupy the menu.
- The header menu exists **without better-sidebar**. Terminal and code-server work independently;
  folder opening reports that a compatible existing folder viewer is needed rather than pretending
  the native DSH Files tab can be independently rooted.

The original folder viewer owns its behavior: in public better-sidebar0.32.0, its tree can show
that folder, but name search remains based on the Session execution directory. This integration
neither patches that behavior nor calls a private root setter. The original Git page and selector
remain unchanged. There are no menu controls injected into Files, Git or native Terminal.

## RPX entries in the Agent tree

The Agent directories view shows a compact blue **RPX** wordmark on a directory that
has an RPX registration or config, including collapsed and compact-chain rows. This
plugin-owned brand artwork uses outlined letters (no font dependency). The inline glyph
stays at 22×7px inside a 24×16px button, so alignment changes do not enlarge it again;
the standalone SVG uses blue `#2563EB`, and the row inherits the Host's blue link token
for theme contrast. The icon carries no count: its Tooltip names the directory and how
many services are registered there. Several RPX nodes inside one compact chain are
handled together rather than being merged into one owner.

Clicking the icon opens the **RPX tab** in the right sidebar (a single-instance pane next
to the Agent tree). Its content is one iframe of the rpx configuration page. DevKit no
longer draws a service table, polls live state, or runs start/stop/restart itself; rpx
owns configuration parsing, identity, live state, row-level progress, confirmations and
preview links, so the two sides cannot drift. A tab rather than a modal keeps the panel
full-height, lets it sit beside the conversation while services start, and gives a phone
the whole width instead of a dialog's inset.

The page URL is derived from data rpx itself published, never from a hardcoded port:

```text
<published management URL>/config?path=<encoded absolute rpx config path>&embed=1&theme=…&lang=…
```

The path comes from the Host summary: only a canonical directory already admitted for
this Session contributes one of its fixed config candidates — `rpx.config.yaml`,
`rpx.config.yml`, or the legacy `rpx.config.ts` — picked in rpx's discovery order
(YAML before TS; a directory with no config keeps `rpx.config.yaml` as the candidate
for rpx's registry-only view). The client re-checks that the value is absolute,
control-free, and that its parent is exactly the directory it was reported for; it
never turns a URL or an arbitrary path into a page source. A failed config probe
yields `null`, and the tab then explains that no verified configuration path is
available instead of guessing.

`embed=1` strips rpx's own page heading and navigation, so the tab shows one compact
table rather than a page inside a page. `theme` follows the Host's public
`dsh-client-ui-theme` preference (`light`, `dark`, `system`) and `lang` follows the
active Host locale, so the embedded page matches the surrounding interface. The iframe
is sandboxed with scripts and its own origin, uses `referrerpolicy="no-referrer"`, and
gets a localized title. Hiding the tab, switching Sessions or disabling the module
destroys the frame instead of leaving a stale page behind.

When the page cannot be shown, the tab header keeps a plain **Open in new window** link
that opens the same URL. DevKit cannot read inside a cross-origin frame, so it does not
pretend to detect a TLS or network failure there; that link is the recovery path, and the
management console link sits beside it.

**Project switching** happens inside the tab through the same directory switcher the
code-server tab uses: the tab header shows the current project's absolute path and opens the
shared workspace tree Modal, so one tab renders one frame at a time and switching projects
destroys the previous one. That tree marks RPX directories with the same badge as the task tree.
Only a directory the Host reports with a verified RPX config candidate can be confirmed
(a real `rpx.config.yaml`, `rpx.config.yml`, or legacy `rpx.config.ts` config, or a
registry-only directory with registered services whose missing file still opens RPX's
registry-only view); any other row is refused with a message instead
of loading a different project. The badge
click seeds the selection, each Session remembers its last project, and a project that
disappears falls back to the first available one. Switching across Sessions is deliberately
not offered — the Host admits directories per Session, and one tab must not widen that
boundary. The tree starts at the Session workspace, so an RPX directory registered outside it
stays visible as the current project but cannot be re-selected from the dialog.

**Discovery stays read-only.** The Host reads the configured rpx state directory, checks
config existence, and reports registered services plus the verified config candidate.
It never imports the configuration, never runs `rpx`, and never writes registrations;
`env` values and command text are never displayed. Registration discovery is bounded and
reports incomplete results separately from an empty registry. A workspace is an admission
boundary, not the owner of all its descendants: registrations associate by actual
canonical cwd and the most specific recognized checkout, not repository names or branch
names. When only a workspace boundary is known, records keep their own cwd node.

**Settings → DevKit → RPX** owns the enable switch and the state-directory field. There is
no executable-path setting any more, because DevKit no longer launches rpx. Empty/default
state directory inherits `~/.stacks/rpx`; other values must be POSIX absolute paths of at
most 4096 characters without control characters. Invalid nonempty values are not trimmed
or silently redirected to the global state directory. Settings save only changed nested
leaves and apply to every Session in this profile; saved disabling hides the current view
immediately and unregisters the route.

The rpx management listener has no login and the `/config` page loads the selected local
rpx configuration (YAML, or legacy TypeScript through system Node), so both share one
trust boundary: open them only on trusted networks. DevKit itself never adds that
reachability — it only embeds the page the user already chose to expose.

## Session organization

The optional `sessionOrganization` switch (default false) adds **Needs attention** (`待处理`)
and **Classified** (`分类`) tabs to DevKit's bundled sidebar shell. The strip is
**[Sessions / Needs attention / Classified]** (`[会话 / 待处理 / 分类]`). **Sessions remains the
real, unmodified official WorkspaceBrowser**: its content, search, native order and public
shortcuts are not replaced by DevKit rows. Both extension tabs have independent keyed bodies
(`dev-kit:attention`, order 50; `dev-kit:classified`, order 100). Only the Classified body declares
the organization secondary-row and toolbar child seats, once; the attention wrapper renders no
organization child slots.

Missing/loading configuration fails closed. Off removes both extension tabs/bodies, child seats,
declaration waits and polling, immediately withdraws the owned HTTP route, and drains/closes its
KV before reopening. Saved task sets and assignments are retained. The adapter has an independent
lifetime; changing organization never removes the native browser. A failed extension body or icon
is isolated from its sibling and falls back to the official Sessions pane when necessary. Neither
workspace membership nor execution cwd is changed by category moves.

### Needs attention first, not attention only

The separate Needs attention tab is one flat list across native Workspaces and categories.
**Needs attention is an ordering mode, not a status filter**: running work and handled/idle
Sessions remain visible. Its default order leads with the state tier — waiting for approval/input,
unseen and seen-but-unacknowledged completions in one tier, running work, then idle — so the
Sessions that need the user stay contiguous even when an idle Session is pinned. Inside a tier a
pinned Session leads, then newest updates, and Session identity breaks ties: pinning raises a row
within its own tier instead of pushing it above work that is waiting. The Classified tree keeps its
own rule, where a category's pinned block leads that category. The toolbar also offers **Manual**
and **Last updated**: both are explicit orders inside the state tiers, so a pin leads inside its
tier and never above waiting work. Manual follows each scope's saved Session order, appends
unlisted IDs in native membership order and retains scope order; Last updated sorts newest first,
using those scope/manual ranks for timestamp ties. This selects an existing order, not a new drag
editor.

Attention order is an independent browser-local preference, stored under
`dev-kit.session-organization.attention-sort.v1`. It defaults to state order and survives refresh;
the Classified tree retains its original preference key and manual default. Changing either view's
order does not change the other or the official Sessions browser. Blocked/unavailable storage
loses reload persistence, not the current view's usable selection.

Live facts still decide a row's marker; stale durable
waiting/running records are not evidence of current activity. Opening a completion changes its
marker without changing its tier; acknowledging it moves it into idle rather than removing it.
The normal **empty Sessions** state is used only when no eligible roots remain, not when all
Sessions have been handled.

The same native root-eligibility rules remain: duplicate memberships appear once, addressed
subagents stay in their parent tree, ordinary blank Sessions remain creation metadata and an
explicitly filed blank may appear as a category row. Archived Sessions are hidden by default.
Every attention row keeps its title, state, time and shared Session menu on the first line.
Only a valid assigned category adds a quiet second line (48px row); uncategorized or unknown
category data adds no subtitle, leaving the ordinary compact 32px row. **Only the Uncategorized
wording is hidden, never its Sessions.** A Workspace or cwd is never repeated. The Classified
tree keeps its Uncategorized headers. Category updates arrive through the shared controller
without changing native membership.

The flat list initially shows **20** eligible rows. Its **Show N more sessions** action names the
whole remaining count but reveals only **10 more per click**, clamped to the actual total. State
changes never automatically expand it. State/category updates preserve the current expanded
limit; changing the search query, ordering mode or archive filter resets that limit to 20.
This is one global preview, not a preview per Workspace/category, and it adds no category folds.
The Session the main view is showing keeps its place here as well: this list sorts by state, so a
Session reached from outside it usually sits past the preview, and the limit is raised through that
row without reordering anything — the row keeps the place its tier gives it. A search is the
reader's own narrower list and gets no such floor. Arriving on such a Session scrolls its row into
view once, under the band this presentation actually draws — the toolbar and its gap, because no
Workspace row and no category header is pinned over a flat list; a repaint never does, and a drag
in flight keeps the scroll position it is holding.

Neither list calls an arriving roster empty. A page load answers the workspace list and the
Session list on separate round trips, so the first frames hold no rows at all; the `待处理` list says
it is reading sessions and the `分类` tree is withheld entirely, because otherwise a refresh flashes
“no sessions to show” and one empty line per category. Both placeholders are named for what they
are waiting on (**Loading categories**, **Loading sessions**), and an empty line appears only once
the Session list has answered and really has nothing after the archive filter and search — a query
typed into the first frames waits for the roster too, since it cannot have matched a list that was
never delivered. A reconnect that still holds rows is not a cold start: the rows stay, and no
placeholder replaces them.

The toolbar's left side shows **read-only global counts**, not a repeated Needs attention title:
**to handle / running / total** (`待处理 / 运行中 / 总数`), for example `12/2/60`. They cover all
eligible root Sessions across scopes after the current archive filter, **before search and the
20-row preview**. Waiting, unseen and seen-but-unacknowledged completions share the attention
count; live main/child activity uses the same effective running state as the rows. Stale durable
waiting/running records do not promote idle Sessions. Opening a completion preserves attention;
acknowledging it reduces attention without reducing total. Sorting, expanding and searching never
reinterpret these totals; changing archive visibility does.

Counts reuse Classified's colors and localized group label/Tooltip: non-zero attention is green,
running is blue and zero stays neutral. They are not buttons and do not filter on click. Expanded
search temporarily takes their space without changing the statistics. While native membership or
the catalog is pending, the toolbar retains its last known counts or initially shows `—/—/—`
with a loading label, rather than publishing invented zeroes. Only an active, ready roster updates
the existing counts; this adds no independent Session activation or counting service.

Its toolbar offers **search, ordering, archive filtering and Add Workspace** when the public
Workspace flow is available. Search merges title and content hits across all eligible states;
the archive filter can show all Sessions, show archived only or return to the default hidden
archive mode. Add Workspace opens the same add-only directory dialog as Classified, without an
existing-Workspace menu; the shared owned interaction handles selection, adoption, cancellation and retry. Category management, drag and manual-order editing remain in the
Classified tree. None of these rules replaces or changes the official Sessions tab's rows,
ordering or pagination.

The two owned bodies share existing controllers but keep independent occurrence activity,
scroller and exact menu-target ownership. Only an active, wide, visible owned body leases its
organization/task-state readers; inactive cleanup cannot release the visible sibling's scroller
or close its menu. The official browser stays mounted in its original pane and is hidden/inert
only when another tab is selected. DevKit does not suspend its native work or forward native
search into the attention toolbar. The native search action returns to Sessions using its
existing expand/focus contract. An explicit reclassification request from a Session menu selects
Classified before the active category body consumes it; attention never consumes it. A scope
with categories disabled reports a refusal instead of retaining a hidden dialog.

These are source-level behavior contracts, not a claim that this checkout has been installed
into a live profile. Local/factory tests, packed/Loader checks and actual browser validation
remain separate evidence layers; the sidebar sync guide lists the required page checks.

### Task sets, rows and storage

The Classified view shows **Workspace → Category → Session** for all native Workspaces at once,
not one selected by a dropdown. Each Workspace header owns its creation/batch actions and an
on/off classification item. Off displays **Workspace → Session** directly; stored categories,
assignments and order are retained. The preference is Host-owned and durable, one record per scope.
Missing legacy preferences on a real Workspace remain enabled to preserve the current organization
behavior, while a scope that has never been configured starts from its own default: on for a native
Workspace, **off for the reserved ungrouped bucket**, which files nothing until asked. Off refuses
new classification operations/batches and fences late assignments without stopping the main Agent;
automatic naming can still make a title-only request (a pinned title plus off has no work).
The global module switch remains under DevKit settings; Workspace-specific controls live in each
Workspace header's options. A shared search/order/archive toolbar applies across the tree.

Uncategorized members remain inside their Workspace. Sessions not in any native membership list
appear in an **Ungrouped sessions** root section, using native Session actions rather than a fake
Workspace ID. Cwd/repository paths never manufacture ownership. Native addressed-subagent rows
stay in their parent tree. Ordinary blank Sessions remain creation metadata; a blank explicitly
filed into a category is already a visible **New session** row there.

Task sets have names/descriptions and are scoped by native WorkspaceId, not repository path.
A non-empty category assignment is settled: ordinary messages do not automatically regroup it,
whether the category came from the user or the classifier. A move to **Uncategorized** makes the
Session eligible again; the historical lock field is not a new-create option. Deleting a task set
atomically returns its members to Uncategorized. The categorized rows are source-adapted, DevKit-owned
rows driven by public root summary/status/workspace hooks and the shared native Session menu,
not a private import: the row is an owned, MIT-attributed adaptation of the official
`SessionNodeItem` (status cell, marquee title, relative time, pin marker, shared menu trigger and
drop markers) driven by DevKit data, not DOM relocation. Rows are dragged onto a category
header to change membership, or onto another row in the same category to set the owned manual
order; dropping on a row of a different category moves it there. Alt+Up/Down reorders and
Alt+Left/Right changes category from the keyboard. The view adds a search, a manual/recent
ordering selector and an archived-session filter; pin and archive are also row hover actions, while
fork, copy ID, recent directories and the rest stay in the shared Session menu. Manual order is
owned data: it never rewrites the native browser's own ordering.

Search covers titles **and Session content**: a local title match and the Host's own
`sessions.searchStream` result are merged into the same row set, and the list keeps its grouping — a
content hit renders in the category it was filed into, never in a flat result list. The streamed
request carries the active archive filter (`exclude` / `include` / `only`), so the Host's bounded
result window matches what the view shows. The Host's
own bound is reported rather than hidden (`会话内容命中 N 条`, plus a "narrow the search" line when
the result was cut at that bound), a failed content search degrades to title matching with a
notice, and every keystroke aborts the previous request after the same 250ms debounce the official
browser uses.

Content search needs the Host deployment to open its session index: the shipped base bundle sets
`session-query-sqlite` to `openAt: never`, and a profile can override it to `first-search` or
`startup`. Without that override both the native list and this one match titles only, and this view
says so instead of silently returning fewer rows.

A row is named by the Session's own durable `title`, the same field the official browser projects.
An untitled Session reads **Untitled** (`未命名`) and a blank one reads **New Session**. The Host's
`displayTitle` is deliberately not used for this: it is a label that falls back to the project
directory's basename and then to the raw id, so a category would show its Workspace folder name as
a Session name — and a folder-name search would match every untitled Session. The title search and
the row's accessible names follow the same field.

A title is not part of the list row on the wire: the Client keeps it in a per-Session projection
store, and every new connection generation clears all of them before re-pulling the list (installed
Host `0.2.2-rc.5`: `handleConnected` in `@deepseek-ai/dsh-api-session-controller`). One reconnect
therefore empties a whole page of names until the next pull fills them back in. This view remembers
the last name it delivered for each Session and keeps showing it across that window and across a
remount — in the row, in the title filter and in the drag/reorder announcements — so a refetch never
turns names into placeholders or into **Untitled**; a newer title from the Host always replaces it.
Only a Session this page never saw named shows a loading placeholder, and only until the first list
settles. The memory is display-only, follows the Session catalog (a Session that leaves it is
forgotten), and is never persisted: a reload re-pulls the list, which carries the rows and their
titles together, so no cold start has rows without names.

A Workspace header's options menu holds the DevKit actions (new category, organize, classification
on/off) followed by the Workspace's own actions resolved from the shared `workspace` menu registry,
so rename and delete appear here with the Host's own permission gate, icons and danger styling
instead of a second implementation. The shared popup is not opened: the resolution feeds this
menu, which keeps the tab's geometry and keyboard model. A Host without the registry keeps the
DevKit actions only, and the synthetic ungrouped bucket never receives official actions.

### Entry prompt and preset

A category and a Workspace can each carry an **entry prompt** and a default **Agent preset**. Starting
a Session from a category's `+` resolves the two fields independently — the category's value first,
then the Workspace default. It resolves the exact created **or reused** blank Session with
`connectWorkspace`, writes its manual category through the existing revision-checked `move`, and
waits for the acknowledged snapshot to confirm that Session's category before preparing the draft
and opening it. This applies even without a prompt or preset; it does not reserve a future Session
by cwd or depend on a `session/created` event. Two configured prompts are never concatenated.

The whole category start stays busy, preventing two categories from racing over a coalesced blank.
A failed or unconfirmed assignment does not open an unfiled Session or create a fallback; the view
reports the failure. Cancellation drops late draft/navigation work without undoing committed
membership. Ordinary workspace-header creation remains independent of this category transaction.
An explicitly filed blank is shown as **New session** inside its category immediately, before the
first message, and counts toward that category's total; ordinary unfiled blanks remain hidden.
Automatic naming can still run, but it does not choose another category.

The prompt is the user's own text: it is **not** part of the classifier's input. The category's
`description` stays the field the classifier reads, and the two have different limits (4000 characters
for a prompt, 1200 for a description).

Draft conflicts follow the Host's `whenDraftExists: 'keep'`: a blank Session that already has text
keeps it. To report that honestly rather than drop the prompt silently, the view asks the Host to
resolve the Session first (`connectWorkspace`), prepares the draft on that exact binding through the
public `conversation.input.requestDraftInitialization`, and reports `applied` / `kept` / `failed` in
the list's status line. The category path retains that exact binding through navigation, uses the
public `using` callback result directly, and rechecks the acknowledged category after readiness.
Without draft services it still opens the confirmed category but reports that the prompt could not
be prepared. Configured Workspace entries likewise open the resolved identity and report a missing
draft service; only an entirely unconfigured Workspace uses the ordinary `startSession` call.
Both entry paths cancel stale readiness/draft/navigation work when superseded or disposed.

`connectWorkspace` only resolves a Session — it never opens one. A still-valid category operation
finishes with `openSession` on the same id only after its category is confirmed, including when the
draft could not be prepared or was blocked; cancelled or unconfirmed operations do not navigate.
Skipping it created a Session nobody could see and made the `+` look dead.

The Workspace defaults live behind **Edit workspace** in the Workspace header menu and are editable
with categories switched off, because they are not part of the category roster. That dialog owns only
these two fields: the official rename and delete stay in the shared `workspace` menu.

Each dialog opening refreshes `GET /dev-kit/api/session-organization/presets` without polling.
Closing during a read restores the stable/idle snapshot, connection reset invalidates the cache,
and a failed read shows a retry action. A stored id is marked missing only after a valid roster
arrives. No registry leaves the inherit/default choice available. A saved missing or broken preset
falls back only after the Host explicitly refuses it as not-found or invalid; the new request names
no preset so the Host resolves its own default. Transport and authorization failures are never
permission to retry. The list reports the fallback and a preserved draft together when both occur.

Category editors capture the full record revision and send `expectedRevision` in addition to the
taxonomy roster revision: an entry-only save cannot be silently overwritten by another editor's
older full draft. Entry prompt/preset edits still do not change the classifier taxonomy revision.
Workspace editors send only the two entry fields, not the category's name or description.

Dialogs show a live prompt character count and explain that only DevKit category/Workspace entry
controls read these defaults; the official New Session control does not. Naming a preset can select
a different blank Session, without overwriting an existing draft. primitives ships no textarea, so
that local control uses the actual Host Input border, radius and background tokens.

### Choose a category on the New Session page

With Session organization enabled, an available blank Session has a **Category** accessory on its
own line above the composer (`conversation.input.dock`), inset to the hero Workspace row's leading
edge. The seat immediately after the Workspace chip is a `single` slot the official workspace plugin
already owns, and the only other seat in that row (`conversation.hero.options`) is right-aligned by
the Host's own styles, so an accessory that belongs beside the Workspace control has no public home
yet. A transparent, owned `conversation.hero.frame`
layer supplies the public standalone-home marker; embedded occurrences are excluded even when they
show the same blank Session. It reuses the module's organization and preset controllers, without
changing the official workspace/preset controls or replacing the composer.

The trigger is an icon plus the current category name — no "Category:" label text. Its accessible
name still reads `Category: {name}` and a tooltip repeats it on hover. When the Workspace turns
classification off the trigger is simply disabled and the tooltip says why; a failed read makes the
trigger retry instead of adding an inline error line and a second button.
Native workspace membership determines the category roster; switching workspaces or Sessions never
carries the previous dialog's selection, apply method or draft-replacement confirmation across.
A blank already filed through a category's `+` shows that assignment. **Unspecified** removes the
category through the ordinary manual move; it does not disable the existing automatic rules.

The dialog opens directly onto a searchable single-choice category roster; there is no nested
category dropdown and no second scroll area inside the modal — the dialog body is the only scroller,
so a row is never clipped in half. The roster carries the selection itself; when a search or a
removed roster entry hides that row, one quiet line under the search names what is still selected
instead of repeating the choice above the list. The selected radio receives initial focus, rather than
the search box, so opening on a phone does not raise the keyboard over the choices. The search uses
the public Input and ranking helper; rc.5 primitives has no radio-group component, so the roster
uses native grouped radio inputs with the existing Checkbox's theme-token geometry and native
keyboard semantics.

Typing a name the roster does not already hold adds one last row, **New category "{name}"**, which
selects like any other row but carries no entry-settings checkbox: a name that does not exist yet has
no entry configuration to apply. An exact existing name (case- and width-insensitive, like the Host's
own uniqueness rule) never offers that row, so the search box only ever filters and is never read as a
name field; the row's name follows the query, clearing the query falls back to **Unspecified**, and
typing an existing category's full name hands the selection back to that row. Nothing is written while
typing: the new row is a choice, not an action.

The dialog has no subtitle and no apply-method tabs. The sentence **Also apply entry prompt and Agent
preset** appears once as a right-aligned heading over the checkbox column, and every row carries only its own
checkbox at the right edge, which switches that category between category-only and category-plus-entry
settings; the row's radio
and its checkbox are separate labels, so toggling the checkbox records that category's choice without
selecting it. The checkbox is on by default and remembered per
Workspace and category in the browser's local storage: toggling it saves that category's choice immediately,
and selecting a category shows that category's own remembered choice. A category without a record — or a
Workspace other than the one that recorded it — opens on the default, as does a missing, corrupt or unavailable
stored record; the record is a local UI preference, never Workspace or Session data. The entry preview for the
selected category exists only while its checkbox is on, so a category-only dialog stays a list plus one line.
A field's source line appears only when the category or the Workspace explicitly configures it — the Host
default is named by the preset itself, not by an extra sentence. Long prompts can be expanded, scrolled,
selected and copied as plain text. Presets show their name and stable id; a roster that has not arrived is not
evidence that an id is missing. Missing/broken/default-unavailable presets block entry-setting application,
while category-only application remains available. No prompt means the existing input stays unchanged.

The submit button reads **Confirm** in every case, so the label never promises a different write than
the one it performs. It writes the exact current blank's revision-checked manual assignment and
confirms its acknowledgement. When the selected row is a new name, the same press first creates that
category — the trimmed name, an empty description — against the current roster revision and then files
the blank into it, without entry settings. `name-exists` is settled by filing into the row that already
owns the name; one `conflict` re-reads the roster and retries once with the new revision, and a second
conflict is reported as such; an over-long or empty name, a full roster or an unavailable Host never
writes. If creation succeeds but the assignment does not, the dialog says the category was created and
names the remaining failure, so a second press takes the ordinary existing-category path instead of
creating a duplicate. Entry settings then use the public strict `remote.agentPresets.select` on that same
retained Session, never `sessions.create` or navigation to another blank. An unconfigured preset
resolves to the current read-only roster's unique Host default. A nonempty draft requires explicit
confirmation before replacing its text; attachments remain. The confirmation is bound to the exact
Session generation, assignment, resolved configuration and draft revision/content/attachment ids.
Changes during confirmation or either asynchronous write require review again, not permission to
overwrite newer input. These actions never send a message.

Closing, switching workspace/Session, beginning a prompt, connection reset, losing template services,
or disabling organization cancels owned follow-up work. Already acknowledged Host writes are not
rolled back: a later preset/draft failure explicitly reports the applied category and incomplete
entry settings. The existing sidebar entry flow remains independent and retains its keep-draft
policy. Turning off Session organization unregisters this accessory and releases its owned dialog,
readiness waiters and leases along with the original organization views.

The reserved ungrouped bucket draws no create control: a new Session always belongs to a Workspace, so
its categories cannot start one.

The list's status line reports outcomes, not work in progress: a write that is still in flight
stays out of it (the surface carries `aria-busy` and its controls disable themselves), so quick
Host mutations such as the category assignment behind `+` do not flash a "Saving…" line. Failures,
conflicts and limits still land there, and a dialog's own submit button keeps its saving label.

A category previews the first ten Sessions and ends with **Show {n} more sessions** / **Show less**,
the same wording the official browser's list uses. The label names how many rows are still hidden and
one press reveals the next ten, which is also how the official list steps (`SESSION_WATERMARK_BASE`
there); **Show less** resets the category to its ten-row preview. The preview is a display rule, not
a filter: counts, search and drag keep seeing every member. A Session that is running, waiting for
input, carrying a running subagent or holding an unread completion raises the preview to itself, so
attention is never folded away; the automatic raise stops at fifty rows, past which the reader asks
explicitly. An already-opened, unhandled completion does not raise it, because it stays until done
and would unfold nearly every category. Search and an active drag bypass the preview entirely, and
an Alt+arrow move reveals the row it lands on. A pinned Session also counts as must-see.

The Session the main view is showing is the one row that is neither attention nor capped: it
raises the preview to itself wherever it sorts, because the reader arrives on one without touching
this list — a reload restores it, a fork swaps it in, a menu elsewhere opens it — and has no way to
unfold the category that would hide it. Arriving on a Session the list was not already showing
(mount, or the main view moving to another one) scrolls that row into view once, nearest edge,
and the scroller reserves the pinned band — toolbar, Workspace row, one category header — as its
scroll padding, so the row comes to rest under that stack instead of beneath it; one declaration on
the scroller owns both edges, because a margin on the row would add to it rather than share it.
Within one mount, a repaint, a poll or a return to this tab never moves the list again — a remount
(the sidebar was collapsed and reopened) owes exactly one — and neither does a drag: the pointer owns
this seat's scroll while a row is in flight, so the reveal stays owed and lands on the commit after
the drop. A fold the reader set on purpose still wins: the row stays behind it, the
header keeps counting it, and the reveal waits for the section to open.

A category with nothing to show starts **folded**: an empty category is a name the reader keeps, so
it costs one header line and no empty line. The header still shows its counters, one click opens it
and reveals the empty text, and the category's own create icon opens it too so a new Session never
lands in a group the reader cannot see. The default follows the data — a category that gains a
member opens again — while an explicit fold or open wins over it. What counts is what this list can
show: an unfiled blank stays hidden, an explicitly filed blank renders, and the archive filter decides
which other rows appear, so a category whose only
Sessions are archived folds under the default filter and opens once the reader asks for archived
rows. The search box deliberately does not participate: typing must not fold groups under the
reader.

Pinning leads inside the category: pinned rows form the first block and the chosen order (manual,
last updated or needs-attention) still decides inside that block and inside the rest, in every order
mode. The mark alone decides it, so pinning writes no owned data and unpinning returns the row to its
natural place — unlike the native list, whose pin action fronts the row in its own order store and
leaves it there after unpinning. Because the render owns the placement, a pinned row is not a drag
source and a drop over the pinned block lands at the top of the rest; an Alt+arrow move across that
boundary reports why instead of writing an order the list would ignore.

The Classified section row mirrors the native one: the **Workspaces** label at the left, then
search, view options and the add-workspace control, at the same 36px height and icon sizes. Adding
opens an add-only directory dialog directly, regardless of how many Workspaces already exist:
there is no existing-Workspace menu. The dialog is owned by DevKit because the rc.5 public
`workspace.picker` Factory does not expose its private add-only option. It uses the public
`uiWorkspace.listDirectory` / `createDirectory` and `workspaces.create({ path })` operations, with
breadcrumbs, explicit path browsing, hidden folders and a new-folder action. Only a successfully
listed directory can be adopted; failed reads or edited paths cannot silently submit an older path.
A read, folder creation or registration failure remains retryable, while cancellation does not
register a Workspace or create/navigate to a Session. Only an explicit structured `native` capability
refusal from the first listing switches to the public Host-native `pickDirectory()` call; permission,
transport and unreadable failures never trigger that fallback. The unpublished desktop-local chooser
bridge is not accessed. The control is omitted without a composed directory flow or Workspace registry.
Closing, deactivating the view or unloading its flow retires the interaction and cancels reads; late
results cannot affect a new instance. Already submitted folder/Workspace creation is not rolled back,
and the public native call cannot close an already-open OS chooser.
Expanding search hides the label and the trailing controls exactly like the native row. The owned
scroller scrolls only vertically (`overflow-x: hidden`), and the section header is inset instead of
using the native -4px overhang, so a stray pixel can never paint a horizontal bar that would also
eat list height. The exit-stage reservation uses border-box with a 1px guard, so a list that fits
its viewport shows no scrollbar at all; when it does scroll, the overlay bar takes no layout width.
The
view-options menu carries the native order-by and archived filters (hide / all / archived only) and
deliberately omits group-by, which has no meaning in a category tree.

Workspace and category headers use the official workspace row's 32px density and New Chat
icon. A Workspace has one leading slot: folder normally, rotating triangle on pointer hover or
keyboard disclosure focus. Categories and the synthetic Ungrouped root keep their triangle.
The folder takes the official active color (`state-business-primary`) while its Workspace holds the
Session the main view is showing — the same `retainedBy.mainView` fact the native row reads — and
stays on the tertiary label step otherwise. Both disclosure triangles ride the official chevron
step (`label-caption`), one step off the folder glyph.
The Workspace title takes one type step above the category rows (15px vs 14px). A category
header sits at the Workspace row's own inset instead of one step in, while the Sessions inside
it keep that step (6px, 4px at narrow widths): the header stops spending the room and the tree
still nests. Outer tree padding is 4px/2px. Icons retain their 16px slot and headers their 32px
click height.
The local category menu holds the description, edit, reorder and delete, without a wrapping strip
of text buttons. The description is reference material rather than a row control, so it opens from
the menu in a read-only dialog instead of holding a permanent info icon in the header row; a
category without a description has no such item.
Workspace headers stick at the top; category headers stick 32px below them until the next
category takes their place. Counters always read
**to view / to confirm / total** (for example `2/3/18`, including zeroes); their tooltip
and accessible description explain the order. All three counts use the current search /
archive filter, and remain visible when the category is collapsed. Expansion/collapse
uses the public `AnimatedRows` for Session rows, excluding sticky headers from FLIP
transforms. The animation stage reserves one list viewport so the only category's exit
clones are not clipped when it folds; this also keeps the collapsed list seat stable.
The motion is the native row fade/glide, not a height-slide. Reduced motion settles immediately. On a finished Session, ✓ sits immediately
to the left of the native three-dot menu, which remains the rightmost action.
Completed-state markers share the theme's success green: `unviewed` is a solid dot,
`unacknowledged` is a hollow 10px/1.5px ring. Waiting for approval/input remains amber;
`idle` draws nothing. Only DevKit's own ring is recolored, never the official list.

The browser is the only party that knows an approval or question is pending, so it reports that
live fact and the Host keeps it as `waiting`. Reporting converges instead of remembering: the last
value sent per Session only suppresses a resend while the Host catches up, the entry is forgotten as
soon as the Host agrees, and a short cooldown retries a report that never landed. Without that, a
second approval in the same Session (waiting → resumed → waiting) was silently swallowed and the
amber marker stuck on the old state. A delayed browser waiting report cannot replace an already
finished `unviewed` or `unacknowledged` reminder: only a new Host turn starts work again. This keeps
an old phone snapshot from erasing a completion that another device has already received.

The marker names what is being awaited — `Waiting for approval`, `Plan awaiting review` or
`Waiting for an answer` — using the official `pendingInteraction.kind`; a bare interaction keeps the
generic `Waiting for input`. The batch action in a Workspace header only appears while that Workspace
still has unfiled Sessions, and it carries their count, so a fully filed Workspace shows no action.

Do not assume the official list cannot show this. Its `pendingInteraction` is published by answerers
registered globally in the approval and user-questions plugins — not by the open Conversation — so a
Session that is not open still shows the amber `待审批` chip, and the marker survives a reload
(measured on 3090: a background Session in a read-only turn escalated to `workspace-write`, stayed
marked after switching Sessions and after `location.reload()`). What DevKit adds is durability
across reload/processes, workspace counters, and independence from whether those plugins are loaded.

`sessionOrganizationDetails` (default false) enables the optional assignment-reason metadata line
in the Classified tree; the Needs attention list shows a category line only for valid assignments,
independently of this option. Other plugins can
contribute to the root/list `dev-kit.session-organization.row.secondary` seat, whose public owner
props are exported from this package's Client entry. It establishes no Session binding; consumers
use root getter/model APIs. The stock contribution shows an automatic assignment reason only, so a
manually organized list stays single-line; it does not repeat a creation path under every row.

Owner-only `GET/POST /dev-kit/api/session-organization` serves and mutates the owned data. GET
supports an opaque revision/304; POST accepts only declared actions, source ids, expected revisions
and request ids. User mutations are serialized through a single Workspace record, persisted before
success is published. Stale fences are rejected rather than automatically replayed. Malformed or
unknown-state authoritative storage fails closed; it is not reset to an empty library.

### Row actions and ordering

Clearing a finished state is the positive action on a done row, so its ✓ is drawn in the theme's
success green rather than the tertiary grey every other row action uses. A category's `New session`
control is a primary action too and stays visible instead of joining the hover-revealed action
cluster; the category menu still appears on hover or focus.

**Order by → Needs attention first** sorts each category by what needs the user, in this order:
waiting for approval or input → unseen or seen-but-unhandled (one shared tier) → running →
everything else, newest update first within a tier. The comparator, row marker and header counts
use one effective-state resolver: live unread counts as unseen, and stale Host running/waiting
records do not promote idle rows. Manual order and Last updated remain available.

The selected order is remembered for this browser origin under
`dev-kit.session-organization.sort.v1`, including a page reload or plugin-body remount. A fresh or
invalid preference retains the existing manual-order default. Storage is read only on mount and
written only on explicit menu selection, never on status updates; refused storage leaves the
current selection working but cannot restore it after reload. This does not change the official
browser's order, category order or Host configuration.

### Moving a Session from the Session menu

The shared Session menu carries two independent category entries. **Reclassify now** asks the
classifier what the destination should be and previews the answer; **Move to category** lets the
user name the destination directly, without a classifier run. Neither replaces the other, and the
manual entry writes nothing on its own until the dialog's **Move** is pressed.

The entry is decided from state the Client already holds: the native Workspace registry says which
Workspace accounts for the clicked Session, and that Workspace's current organization snapshot says
whether categories are on. It is absent when no Workspace owns the Session and when the owner has
categories switched off — a control whose only outcome is a refusal is a dead end. A Workspace whose
snapshot has not arrived yet keeps the entry; the dialog is where a failed read is reported, and
hiding the item on a cold cache would make the feature look missing on a slow connection. No request
is issued to decide presence.

A click publishes a request, and one `shell.overlay` entry answers it: the entry resolves the owning
Workspace, leases only that Workspace's organization state for as long as the dialog is open, and
releases the lease on close, so a dismissed menu leaves no poller behind. The dialog reuses the New
Session page's roster contract — searchable single choice, **Uncategorized** first, then the
Workspace's categories ranked by name, the current category preselected and labelled **Current** —
and it creates, renames and deletes nothing.

**Move** writes one revision-checked `move` carrying the acknowledged assignment revision (0 when the
Session carries none), the same expectation the list's own drag writes. It sends no placement, so the
Session keeps its position in the owned manual order, and the Host records it as a manual assignment
with `locked: false` exactly as a drag does. A category's entry prompt and Agent preset are **not**
applied: they belong to starting a Session, not to filing an existing one. A refusal keeps the dialog
open with the outcome reported in place; a successful move closes it and names the destination through
the shared menu notice. A failed read offers **Retry**, which re-reads the same Workspace.

### Sidebar shell

DevKit owns the left sidebar shell. Its bundle patch disables the official
`@deepseek-ai/dsh-client-ui-sidebar` and mounts an adapted copy of that shell
(`src/client/sidebar-shell/`, MIT, see THIRD-PARTY-NOTICES). The official
`ui-workspace` plugin stays enabled and still registers the real, unmodified
WorkspaceBrowser into `sidebar.workspaces`. It remains the unchanged Sessions tab, mounted in
its original pane with its own search, rows, public shortcuts and dialogs. Organization adds two
independent panes beside it; DevKit owns only their attention rows/category tree and continues to
use the shared Session menu and public Workspace actions.

Nothing visible changes until another plugin registers a browser view: the tab strip
renders only when `sidebar.workspaces.view.tab` has at least one entry. With the
classification module off, the sidebar looks and behaves like the official one.

**The copy does not update itself: a DSH upgrade is a manual sync.** The baseline
version, the intentional deltas and the step-by-step procedure are in
[docs/sidebar-shell-sync.md](docs/sidebar-shell-sync.md); `node scripts/sidebar-shell-diff.mjs`
reports the drift and `tests/sidebar-shell/baseline.test.ts` fails when the installed
upstream version moves.

### Scrolling follows the native handoff

The classified view is a section inside the shell's viewport, not a viewport of its own.
While the shell can still scroll toward the bottom, the section does not take the wheel —
the navigation above scrolls away first, and only then does the list scroll on its own.
That is the native `@container scroll-state(scrollable: bottom)` rule, reproduced against
the shell's own scroll container.

The tab strip above the view is part of that viewport, so the shell publishes its height
(`--dev-kit-view-strip`, one 32px row) and the **pane** — not each body — owns the room
under it: every pane is a size container of `100cqh - strip`, so a body's `100cqh` means
"the room this view actually gets". That keeps the strip visible across all three panes.
The official browser sizes itself against the shell viewport and knows nothing about the
strip, so without the pane rule the native view was exactly one strip taller than its
room and scrolled the tab strip out of view the moment its own list started scrolling.

### The pinned band

All three panes keep the tab strip. The two owned views keep their own chrome beneath it;
the official Sessions pane retains its shipped controls and layout. Only levels that stand
for a scope are replaced as the owned list moves on:

| Level | Classified view | Needs attention view | Replaced by |
| --- | --- | --- | --- |
| View strip | `会话 / 待处理 / 分类` | `会话 / 待处理 / 分类` | never |
| Toolbar | Workspaces label; search, sort, archive filter; Add Workspace when available | read-only global counts; search, sort (state default), archive filter; Add Workspace when available | never |
| Workspace row | sticky under the toolbar | none | the next Workspace (push-up) |
| Category header | sticky under the Workspace row | — | the next category (push-up) |

The owned pinned band is 32 + 36 + 32 + 32 = 132px in Classified and 32 + 36 = 68px in
Needs attention. Attention rows form one flat list without sticky Workspace or category headers.
These owned measurements do not redefine the official Sessions chrome. DevKit does not reach
into the official browser's DOM to rearrange rows.

### Row markers follow the official precedence

The row status is derived the way the official `ui-workspace` rows derive it — a pending
interaction outranks live activity, which outranks a completion reminder:

| Marker | Source |
| --- | --- |
| amber, approval / plan review / question | live `pendingInteraction` |
| spinner | live `running` (`status.running ?? summary.running`) |
| solid red | live `completionUnread` with `completionFailed` (the official failed state) |
| solid green | live `completionUnread`, or the durable `unviewed` record |
| hollow green | durable `unacknowledged` (DevKit's own "seen, not handled" state) |
| none | otherwise |
| orbiting dots on the loading circle | running direct children (`parentId` + live running) |

Main and child activity share one fixed 16px status cell. Main-only retains the official loading
arc; child-only uses its quiet circle with one dot per running child orbiting the same radius, up
to three — a fourth child adds no fourth dot, so the cell stops growing where the shape stops
reading as separate dots. Simultaneous activity overlays those dots on the existing main loading,
without a second circle or visible text. Titles never shift when children start or stop. Pending
approval/input remains the primary amber marker; live child activity otherwise takes precedence
over completion reminders and sorts in the running tier. The dots rotate every 1.2 seconds, 25%
faster than the official main loading's unchanged 1.5-second turn. Their CSS animation honours reduced
motion, like the official loading.

The exact child count remains in the row's screen-reader label, including counts above the
three-dot cap. It is read from the immutable summaries the list already holds, not from a live
Session projection: the root list must not activate Sessions to render.

Durable `running` and `waiting` records are never drawn on their own: they outlive the
moment they described (an interrupted turn, an answered approval), so without live evidence
they mean nothing. The Host also demotes every `running` record to `idle` at startup, since
no turn survives a restart.

### Rows behave like the native list

A classified row is the official row plus a category, so everything the native list offers a
row is available here too:

| Interaction | Behaviour |
| --- | --- |
| Double-click the title | Opens the rename dialog, seeded with the current title. Only a press that started after the window last lost focus arms it, exactly like the native rule, so the click that focuses the window never renames a row. Archived and blank rows never rename. |
| Rename write | The Host's Session controller (`sessions.using(…, 'workspaceOperation')`), the same hop the native dialog takes, so both lists always agree about a title. Enter commits unless an IME composition is still open; an empty title is refused. |
| Selected row | The row holding the Session the main view shows carries `aria-selected` and the official hover background — the same fact the Workspace folder's business colour reads. |
| Archived row | A click reports that an archived Session cannot be opened (the view's live region) instead of opening nothing. |
| Context menu | The shared `contextMenu.button` factory slot, so the menu is the same one the native row opens. |
| Archive / pin buttons | The native hover strip: menu trigger, then archive (100), then pin (200), gated by the same `useSessionAccess` permission hook the official row reads. DevKit draws them itself because a sibling view cannot render the native slot, but the calls behind them are the same public Workspace service the native entries use. They are wired straight to the Workspace service and do not depend on the Session runtime. An archived row keeps only its unarchive button (never pin), and a pinned row drops the separate pin indicator. |
| Archive refusal | The Host refuses to archive a Session that is still working; the view asks first and offers **Stop and archive** (`archiveSession(id, { stopActivity: true })`). The native dialog names the running work; this one states it generically. |
| Archive notice | The native toast becomes an in-list notice pinned to the bottom of the list, with an undo that unarchives the Session. It expires after 6s. |

**Hover chrome follows the native rule.** A row's action strip is `display: none` until the row is
hovered, its menu is open, keyboard focus is inside it, or the pointer is a touch one — the same four
conditions the official rows use. The open-menu condition comes from the shared context menu's
opener id, so the strip and hover fill stay put while the pointer is in the popup. On touch only the
pinned unpin toggle remains in the quick actions (archive stays hover-only) and the relative
timestamp is dropped while a pending label stays visible. The Workspace row and the category header
follow the hover rule too, so their `…` and new-session controls no longer sit permanently beside the
title; the header counts stay visible because they are this view's own read rather than an action.

**Known gap: the three row-decoration seats are not available here.** `sidebar.session.row.leading`,
`sidebar.session.row.trailing` and `sidebar.workspaces.session.row.action` are declared as children
of the `sidebar.workspaces` entry, and a slot may be declared only once. Re-declaring them from this
view is rejected (`slot "…" is already declared`), and rendering them without declaring them crashes
the entry (`slot "…" is not declared by this entry's children`). A plugin that decorates a native row
therefore decorates only the official Sessions browser, not the owned Needs attention or Classified
rows, until `ui-workspace` exposes a seat a sibling view can render.

### Confirm completion beside the composer

While classification is enabled, the same green completion check is available in
`conversation.input.left`, the existing left-hand composer tool row. It renders no placeholder:
only a visible, opened, nonblank, nonarchived root Session with a ready Host `unviewed` or
`unacknowledged` reminder gets the action. A live turn, a running direct child, or pending approval,
plan review or question hides it. Native unread alone does not invent an acknowledgeable Host record.

The composer and sidebar share one task-state controller and one polling lifetime. Confirming
updates both immediately and removes the button; failure preserves the reminder for retry. A late
GET cannot overwrite an accepted acknowledgement, and a late result from a previous Session cannot
change the current button. This action never sends a prompt, stops an Agent, or archives a Session.
Turning classification off unregisters this action along with the classified view.

The shared state mirror polls while a visible sidebar view or eligible composer holds a lease.
The normal interval is five seconds **after the previous read settles**, not an independent
five-second heartbeat. Each read, including its response body, has a ten-second deadline and
retries after five seconds on failure, so a hung phone request cannot stop synchronization forever.
Hiding the page cancels the owned read and timers; returning to the foreground refreshes immediately.
Retired reads cannot publish stale states or postpone the replacement read's next poll. This mirrors
Host-owned records; polling cannot reconstruct a completion that was never recorded by the Host.

### Attention ordering

`Needs attention first` sorts by the same effective primary state that the marker and counts
use, following the live/durable precedence above. The tier is the primary key in the flat list, so
waiting, completion and running rows stay grouped no matter how many idle Sessions are pinned; a pin
orders inside its tier. `待查看` (unviewed) and `待确认` (unacknowledged)
share one tier: opening a Session moves it from the first to the second without changing its
priority. The marker still distinguishes them — solid versus hollow. Acknowledging clears the
reminder; new live work or a new update may legitimately move the row.

### Header counters

Workspace and category headers show `待处理 / 运行中 / 总数` in that fixed order, including
zeros, so the three positions never mean different things between rows:

| Counter | Counts |
| --- | --- |
| 待处理 (attention) | everything that needs the user: a waiting prompt, `待查看`, or `待确认` |
| 运行中 (running) | the running tier: a live turn, or a Session with a running child |
| 总数 (total) | every Session this list can show in the scope |

The three are mutually exclusive and follow the same `taskStateOf` resolver as the marker and the
ordering, so a header cannot disagree with the rows under it. 待处理 deliberately includes the
already-opened, unhandled state: opening a Session moves it between the two reminders without
dropping it out of the count.

Only a non-zero count is coloured: attention takes the same completion green the finished rows
use, running takes the live blue, and zero keeps the resting grey — so a scope with nothing to do
stays quiet, and the three positions never need a legend. The colours are redundant with the
described label (`待处理 X / 运行中 Y / 总数 Z`), never the only cue.

Blank Sessions are never counted, and the archived filter decides the rest: the default view leaves
archived Sessions out of all three numbers, and asking to show them adds them to all three, so a
header always describes what the list can show and folds exactly when its total reads zero. The
search box stays out of it — typing narrows the rows, not the scope.

### A finished turn is seen only if someone was there to see it

The Host keeps a finished Session as `unviewed` until a reader is shown it, and every browser
shares that one record. Which Session that is cannot be answered by asking a view what it holds: a
main view keeps holding its Session while the page sits in a background tab, while the window is
behind another application, and while nobody is at the desk. Treating "the main view holds it" as
"the reader saw it" therefore dropped the reminder for exactly the case it exists for — a turn that
finished while the reader was working somewhere else.

So the list reports *engagement* instead, and the Host decides once, at the moment the turn ends:

- The browser claims a Session only from input a person produces inside that Session's own
  conversation — a pointer move, a press, a key, a wheel or touch scroll, or opening the row. Focus
  alone is not enough: an element keeps focus while the window is blurred, and a programmatic
  autofocus would clear the marker on its own. Input in the header, the right panel, a terminal or a
  dialog is a different surface and claims nothing, which is why the claim follows the official
  conversation wrapper rather than "anything the sidebar does not own".
- The claim lapses when the page hides, the window loses focus, or the page unloads (that write is
  sent with `keepalive` so the browser does not cancel it), and the Host also stops honouring it
  after 30 seconds without a renewal. Renewal rides on the existing five-second poll, so a browser
  that stops polling stops counting instead of leaving a stale "someone is reading" behind; only a
  positive claim is sent, so an idle tab cannot cancel another tab's. Renewal also stops after ten
  minutes without a fresh act, because a page left in front of an empty chair is not evidence of a
  reader either.
- A turn that ends while its Session is claimed becomes `unacknowledged` (hollow ring): the result
  was on screen while the reader was there. A turn that ends while nothing is claimed stays
  `unviewed` (solid dot), and it is still solid when the reader comes back.
- Becoming visible again claims nothing. Coming back to the tab changes no state; the reader's next
  act does — acting in the Session, or leaving it, settles the reminder through the same `view`
  write, and pressing ✓ clears it to `idle`. The settle is decided once, at that act: re-deciding it
  on every poll would let a claim that outlived a sleeping laptop settle a turn that ended while
  nobody was there.

Only the marker differs between the two finished states: they share one attention count and one
order tier, so counts, sorting and filtering are untouched. A `unviewed` row raises its category's
preview, which is what makes a turn that finished off screen visible at all.

The claim is a Host fact rather than a per-browser display rule, so two tabs cannot disagree about
whether a completion was seen. The cost is a single claim slot: the most recent browser to claim a
Session owns it, and a turn ending in another tab's Session is reported conservatively as unseen.

### Fold state is remembered

Which Workspaces are open and which categories are folded is a browser-local display preference,
stored under `dev-kit.session-organization.folds.v1` (`workspaces: {key: expanded}`,
`categories: {key: folded}`). Only explicit choices are written: a category with no entry keeps the
list's own default, so an empty category still folds itself and a new category never inherits a
stale fold. Corrupt, blocked or unavailable storage leaves every default intact, and a failed write
costs the preference on reload, not the current session. The stored keys are Host-generated ids; a
Workspace or category that no longer exists is simply never looked up.

### Category folding settles without motion

Folding a category re-lays out the list in one step; only the disclosure arrow animates. The
sticky category headers are deliberately excluded from the row animation (a transformed sticky
header loses its stickiness), so gliding the session rows alone would slide them out from under
headers that had already jumped — the whole list looked like it was moving at random. Folding is
therefore part of the list's `resetKey`: the animation layer drops its snapshot instead of
animating a layout change it cannot animate coherently. Adding, removing or reordering rows still
glides, because those moves keep the headers in place.

### Dragging

Three things can be dragged, each writing through its own owner:

| Drag | Drop target | Write |
| --- | --- | --- |
| Session | another Session | `order-session`, or `move` with `beforeSessionId` |
| Session | a category header | `move` to that category |
| Category | another category header | `reorder` with the full category order |
| Workspace | another workspace header | the public registry's `insertBefore` |

The pointer's half decides the placement: the upper half inserts before the row, the lower half
after it, and the insert marker is drawn on that edge. A cross-category drop sends the category
*and* the anchor in one `move`, so the row lands where it was released instead of at its old
position in the shared order.

An in-category reorder only means something while the list is in manual order. Under
`Last updated` or `Needs attention first` the visible order is not the stored order, so an
in-category drop is refused with a visible message (the accessible announcement alone is not
enough on a phone) while a cross-category drop still works.

Dragging a Session no longer unfolds the tree. The preview used to be bypassed while a drag was
live, so picking up one row re-laid out every category under the pointer. Now only the category
under the pointer opens, and only after it has been rested on for 400ms (spring-loaded folder); the
rest of the list keeps its preview. That state belongs to the drag: releasing anywhere folds the
category back to the reader's own choice.

A folded category is a drop target like any other, and dropping a Session into one opens it — filing
a row there is an explicit open, the same rule creating a Session in a category follows. Otherwise
the row would land inside a folded category and appear to vanish.

Desktop drag also scrolls: holding a dragged row within 48px of the list's top or bottom edge scrolls
the seat, up to 18px per frame and faster closer to the edge. HTML5 drag does not scroll anything by
itself, so a long list was previously impossible to drag across.

Cross-Workspace dragging is not supported: a Session belongs to the Workspace that owns its working
directory, and only the category assignment inside that Workspace is DevKit's to write.

`未分类` is the synthetic bucket: it cannot be dragged and always stays last. A Workspace drag
writes the one registry order the official `Sessions` tab also renders, so the two tabs stay in
step; the section for ungrouped Sessions is not part of that order.

### Organize uncategorized

The workspace menu is the only entry: `整理未分类 (N)` sits beside category creation, and the
panel renders no trigger of its own when its owner controls it. The row keeps native creation
and the options menu, nothing else.

The panel opens idle and shows only the run explicitly started in this opening, never an arbitrary
historical job. Its candidate IDs and entry count share the same native-root predicate: nonblank,
nonarchived, unlocked Sessions with no named category, including an explicit null assignment.
Search and list-order choices do not change that set; the ungrouped scope uses the same flow.

Start produces a saved **preview**, not assignment writes: three counts show proposals, not-needed
and failed, with safe category-name totals. The model comes from DevKit settings. Manual previews
can propose new categories even with unattended automatic creation off; Apply is the owner's
explicit confirmation to create them. There is no job list, per-run picker, permission checkbox
or explanatory prose.
**Apply** rechecks the input and workspace fences, then creates/reuses categories and assigns the
suggestions in one durable Workspace write. Its receipt is saved in that same record, so a repeated
Apply cannot repeat writes even after reopening. **Cancel** and X/ESC discard unapplied suggestions; they do not send manual moves or roll back
later user choices. A commit
whose Store put has already begun is recorded as committed, not falsely cancelled. With a readable
browser breadcrumb, ordinary hiding/unmount only stops UI requests; reopening/reloading restores
that exact owned preview without another model start. Missing/failed storage falls back to explicit
discard instead of claiming durable recovery.

Only real non-null category assignments count as categorized. A keep/unclassified model result is
not a category assignment. Safe explicit failed-item retry retains earlier suggestions and does
not rerun them. Start/retry ACK loss is recovered by its exact original requestId; neither history
position nor a second start request is used to guess/replay the operation.

### Ungrouped Sessions are a real classification scope

Sessions that no native Workspace claims used to be a flat, read-only bucket: no categories, no
drag, no batch. They now live in a reserved scope (`__ungrouped__`) whose membership is computed as
"in the Session list, in no Workspace", so the bucket gets the same classification as a Workspace —
create a category, drag a Session in, run the batch — while still owning no Workspace of its own.
It shows no folder, rename or delete, because those need a Workspace; category creation and the
classification switch live in its own options menu, which is mounted from the bucket's snapshot
rather than from Workspace chrome. The switch is real: the bucket persists its preference in a
record under the reserved scope, and with classification off that menu keeps the switch as its only
item — `New category` and `Organize uncategorized` need the categories it would file into.

The bucket starts with classification **off**: it has no Workspace and therefore no filing intent
behind it, so it opens as a flat list. Turning it on writes `true` and the stored preference then
outranks the default on every later Host start. A bucket record written before this default keeps
whatever it stored, so an existing bucket that was already classified stays classified until the
switch is used once.

### Left sidebar width memory

The shell keeps the desktop left sidebar at a fixed width: dragging the splitter works, but a
reload returns to 280px, and nothing about it is stored. **Settings → DevKit → Left sidebar width**
turns on a per-browser memory (default off, `sidebarWidthMemory`): the width you drag to is stored
under `dsh-dev-kit.sidebar-width.v1` and restored on the next load.

The width is applied by driving the shell's own splitter — one synthetic pointer sequence — so
`layoutInfo.sidebar` itself holds the value: the column, the inner content and the splitter's drag
origin all move together. A stylesheet override of the grid track was not enough; it left the shell
believing the column was still 280px, so content rendered at the old width and the next drag started
from the wrong place.

The remembered width stays inside the shell's own drag range (264–420px) and inside what the current
window can spare: below `viewport - 720` the module applies nothing and the shell keeps its default,
because a wider sidebar squeezes the conversation below its own minimum and clips it. A stored value
outside that range is treated as stale and ignored.

It is an override, so it fails open. The width is read back out of the frame's own inline
`grid-template-columns` and only its leading pixel track is replaced; the centre, the right column
and the shell's centred/collapsed modes keep whatever the shell computed. A stylesheet rule guarded
by a private attribute carries the value, because the shell rewrites that inline property on every
render. Collapsed columns (`56px`), the narrow drawer and any template that no longer starts with a
pixel track leave the shell's own width alone, and a blocked or full storage degrades to "no
memory" instead of an error. Cost is one attribute observer on one element, one resize listener and
two capture listeners, all coalesced into a single animation frame; nothing polls or measures rows.

### Hiding the Sessions tab

The view strip appears once another plugin registers a view, and it always seats the native
Sessions tab first. **Settings → DevKit → Left sidebar** carries a third switch (default off,
`hideSessionTab`) that takes that tab out of the strip, leaving only the registered views; the
first one that can render opens.

It is a display switch. The official WorkspaceBrowser stays mounted in its own pane — hidden and
inert exactly as it is behind any other view — so nothing is unregistered, no session state is
dropped, and turning the switch off brings the tab back with its remembered selection. The tab also
stays whenever no other view can render (the classification module off, or a registered tab whose
body is missing): an empty strip would leave no way back to the session list. The minimal shell
(`officialSidebar`) draws no strip at all, so the switch greys out there.

### Automatic organization, model settings and batches

`sessionOrganizationAutomatic` defaults false: manual data and classification-only batch work do
not take title ownership. Automatic mode never requires the native sole-provider seat. When the seat
is free this module takes it, so one model call produces both the title and the organization; when
another provider already owns it, titles stay with that provider and organization schedules itself
from observed Session events instead. Either way no composition change, setting toggle or uninstall
cleanup is involved, and a competing provider is never disabled or replaced. Explicit
classification-only batch work is independent of the seat. `sessionOrganizationAllowCreate`
controls unattended automatic category creation only. Manual organization previews can propose new
categories independently; the owner confirms their creation with Apply, not a second permission
checkbox or an automatic-mode setting.

`sessionOrganizationModel` selects the target Session's logged main route by default, or an explicit
pair from the public advertised model catalog. It does not change the Agent's primary model.
Input is capped at 32 KiB per request; auxiliary output and the request deadline are per-call
limits, not a budget for the whole run.
These controls belong to the Session organization group in **Settings → DevKit**. The auxiliary
model field uses a shared searchable menu (display name, provider and model ID) rather than a
native select; searches change no configuration, selection edits the draft, and Save applies only
the edited auxiliary leaves. Unavailable saved selections stay visible but cannot be newly selected.
Catalog metadata advertises available routes, not proof that a real auxiliary request has been qualified.
Text and reasoning stream blocks are both admitted and share bounded byte/chunk/block
budgets; only text is parsed as the decision. Open indices cannot switch between text
and reasoning, and tool blocks remain rejected. A truncated (`max-tokens`) result is
reported as `output-limit`, not a formatting error. Normal auxiliary per-call configuration
still applies; a new organization run does not impose an additional aggregate output cap.

Explicit organization retains the shared two-worker pool but has **no aggregate input, attempt,
output, total-time or candidate budget**. It records usage for audit, not as a reason to truncate
work. New jobs carry `unlimited: true`; old budget metadata remains readable but does not impose
limits on a new run. All eligible native-root IDs supplied by the view are processed rather than
silently taking the first 200. Terminal request audit rows can be reclaimed while a long run
continues; in-flight and unknown consumption remain protected. Complete-copy retry descendants
own earlier suggestions, so superseded parents do not permanently exhaust the job-retention table.

It does not start/activate a Session Agent or rename titles. Cold observation can read complete
rc.5 logs: bounded per-call model input is not bounded physical IO. Safe explicit retry keeps
successful proposals and retries only selected, provably retryable failures. Model/API failures
remain genuine per-item failures; unrelated old jobs are never replayed or silently retried.

The panel inherits the auxiliary model from DevKit settings; it has no per-run model picker. The
existing owner API still accepts an explicit model strategy for compatible callers and freezes
its actual effective choice in the saved job, without changing global Config or the Agent's main
model. Retry retains that strategy and existing generation fences. Old jobs without stored strategy
remain readable; their past provider is not guessed from today's settings.

Every HTTP start is a preview, including a cached legacy caller. Apply revalidates the bounded
input fingerprint and original workspace revision before one atomic Workspace commit. The stable
`apply:<jobId>` receipt and assignments share that record; if the later job-outcome audit fails,
Apply/Cancel reconcile the actual committed receipt before doing anything else. Accepted Cancel,
Apply and retry intents are mutually fenced: cancellation cannot be followed by a new assignment
write, and a superseded parent cannot commit after its complete-copy child exists. These are
single-Host acceptance fences, not a cross-medium CAS or automatic replay of unknown dispatch.

Automatic and batch paths share the request registry and audit. Exact bounded prepared requests
are persisted in an owner-local audit before model dispatch; Client job DTOs contain only safe
progress/outcome fields, not prompts or provider exceptions. Model completion, title acceptance,
assignment commit and outcome audit are separate facts; a failed outcome audit may report that an
assignment/category has already committed. Unknown prepared requests are marked interrupted on
reopen and never automatically replayed. After a model-module remount an old failed job lacks its
private execution capture, so retry can be unavailable; the user can explicitly start a new batch
under current policy. Old cancellation requests with obsolete revisions may conflict rather than
replaying silently.

### Phone width and qualification

The classified view and its adapter have no independent authority over AppFrame's mobile outer
width. The mainline [Phone side-panel gestures module](<#phone-side-panel-gestures>) owns the
existing `mobileNav` / `mobileDrawerWidth` options and its module-local, attribute-gated DOM style.
Organization does not add another width override, global CSS, private layout store or ancestor DOM
mutation, and does not remove that separately controlled mainline feature.

Current stage-by-stage local, packed and browser qualification is tracked in
[Session organization validation](<../../../docs/dev-kit-session-organization-validation.md>);
[Phase1 shell evidence](<../../../docs/dev-kit-sidebar-phase1-validation.md>) is historical, not
proof of current data/model/batch behavior. The user has paused 3090 runtime testing: the rebased
combination, repaired catalog and phone-width integration remain **NOT RUN** on the actual preview.
No further preview install, restart, settings change, browser/network check or real model call is
authorized without a new explicit request to resume. This README grants no live-profile permission.

## Native terminal

Every terminal action creates a new native Bash/Zsh terminal, even when selecting the same path.
Only that fresh terminal receives a safely quoted `builtin cd --`; old Shells and Agent cwd are
untouched. Native rendering, keyboard input, retention and close are DSH-owned.

The launcher uses public `remote.terminal.create`, forces shared discovery through
`webTerminals.recover(sessionId, true)`, opens the exact new ID and finds its committed occurrence
through `sidebarRight.tabsIn` / `tabDomain.occurrence`. It observes the original public model
without mounting, consuming or acknowledging native renderer frames. No native body wrapper is
registered. Closing/navigating the new tab, changing Session or typing into that exact pending
occurrence cancels unstarted initialization without blocking user input.

Supported shells are interactive Bash/Zsh with `-i`. OSC133 prompt-end or a fresh shell's
bracketed-paste editor-enable sequence is a narrow normal-editor readiness heuristic, **not a
generic idle proof**. Unusual user startup scripts may omit or spoof that evidence. One random
OSC completion marker confirms the command; literal command echo cannot satisfy it. A failure or
15-second timeout is reported, with no replay. A native shell allocated before cancellation or a
failed view bind is not automatically killed; it remains discoverable through native terminal
recovery. Host quotas and authentication still apply; no sandbox or extra permission is granted.

## code-server integration

Dev Kit replaces the old independent code-server header button. The standalone
`@vuact/dsh-code-server` bundle has been removed from this repository; a profile that still
installs the published package can disable it after verifying the integrated menu, to avoid
duplicate UI. Dev Kit does not depend on it.

Configuration under the `dev-kit` row:

```yaml
codeServer:
  origin: ''
  port: 8080
  basePath: /
```

An empty origin derives scheme and host from the DSH page. An explicit origin is HTTP(S) authority
only, with no credentials, path, query or fragment; a deployment prefix goes in `basePath`.
The directory query is encoded as one value. The integration never starts/restarts code-server,
proxies requests, fills login credentials or reads cookies/passwords.

The in-app code-server page is a self-owned iframe tab, **not a replacement for Files/Git/Terminal**.
The sidebar guide identifies code-server with the same Coder favicon as the menu, rendered at
the Host's guide size in its business-accent color. Open **code-server** from the right Sidebar's
guide (`+`) to edit this Session's workspace root;
this is the public Session root, not an Agent's later `cd` destination. The first valid root is
frozen for that view, and a missing root reports unavailable instead of opening another directory.
Directory-menu actions still open the explicitly selected folder in this same DevKit tab type,
and multiple editor tabs are supported; a tree context-menu **code-server → Sidebar** opens a new
editor tab, while **New browser tab** stays external.

The editor's compact **Switch directory** bar shows the active absolute path and opens a Modal
containing the existing **AgentTreeView / better-sidebar TreePanel**, not a flat directory menu or
a second tree implementation. The RPX tab's project switcher is this same component and dialog;
it only accepts directories that carry a verified RPX config path (`rpx.config.yaml`,
`rpx.config.yml`, or legacy `rpx.config.ts`). Each fresh dialog starts with **task directories only** enabled;
turning that filter off browses all workspace directories. The picker uses a visible **Task
directories / All directories** toggle, not an icon-only control hidden beside the search field.
Search occupies its own row; filter, refresh and sort remain reachable below it on narrow screens.
The Modal owns the horizontal content inset once, so the tree/search align with its description.
As in the task tree, no recent-use data makes the filter explicitly unavailable while keeping the
workspace browsable, with a visible explanation.

This is a read-only directory picker: directory rows and directory-search hits select a candidate,
parent directories remain individually selectable (compact folding is off here), and files,
uploads, file management, references, external editors and launcher actions are unavailable.
The existing exclude preferences and search/refresh/sort controls remain. The shared tree module
must be enabled/loaded; otherwise the dialog reports unavailable instead of loading another copy
or ignoring its DevKit switch. Only an open dialog reads the owner-authenticated cached directory
snapshot, with no extra Git demand or polling. The picker also reads the Session's RPX summary
once while visible and shows the same RPX badge as the task tree on directories that have an RPX
config or registered service; clicking a badge selects that directory. Its tree's filesystem
reads/watch exist only while visible; hiding/closing, Session changes and unload abort/fence work
and discard the dialog.

Selecting a row does not reload the editor. The Modal's **Switch directory** footer confirms the
selected path and reloads the iframe **in the current tab**. Cancel or confirming the same normalized directory leaves the editor untouched. Errors and
retry are explicit, and stale/unsafe selections cannot switch an unrelated Session. The selected
path is view-local, not Agent cwd or Host navigation.

Selecting another tab in the same Session hides rather than recreates the iframe,
retaining its Workbench state. Switching Sessions, closing a tab or disabling the module releases
its frame. The Host does not persist navigation params: after a browser refresh or restored tab,
the editor opens the Session workspace root again, not the previously selected subdirectory.

Embedding is offered only for same-host, same-scheme placement so
code-server's SameSite login can work; mixed content and cross-site embeds are not disguised as
working.

Two surfaces can show it, each with its own switch under the DevKit **code-server** group (both
grey out when the module switch is off):

| switch | surface | default |
| --- | --- | --- |
| **Right panel tab** | the right Sidebar tab and its guide entry | on |
| **Conversation tab (Editor)** | a view beside 对话 / 轨迹 / 统计 in the Session header | off |

The conversation View joins every Session's strip, so it is opt-in. It shows the Session workspace
only — choosing another folder belongs to the right-panel tab, which owns that navigation. The
conversation renders one View at a time, so a component-owned frame would boot code-server again on
every return to the tab: the View therefore keeps its frame outside React and parks it in a hidden
vault while another View is selected (moving an iframe keeps its browsing context; only plugin
disposal releases it). Turning a switch off unregisters that surface instead of hiding a dead entry.

Same host, different port still means a **different origin**, so the frame is cross-origin: the
`clipboard-read` and `clipboard-write` policies default to `self` and are denied inside it. The
frame therefore delegates both (`allow="fullscreen; clipboard-read; clipboard-write"`); without it
the embedded VS Code reports "Unable to read from the browser's clipboard" when pasting into a
terminal. The first paste still asks for the browser's clipboard permission on the code-server
origin, and reading requires a user gesture, so a script cannot paste silently. The `sandbox`
keeps `allow-same-origin`: an opaque origin could never be granted the permission. External pages use `noopener,noreferrer` and do not need the same-site condition. Login
and certificate trust remain code-server/browser responsibilities. HTTPS3090 now matches this
machine's HTTPS code-server; actual login/Workbench qualification is recorded separately.

## Session documents

A read-only **文档 / Documents** tab in the right Sidebar shows the Markdown a task keeps out of the
repository. The plugin owns a convention and a viewer; it contributes **no write tool** — an Agent
writes the files with its ordinary file tools, so what gets written stays the caller's decision and
no prompt is injected.

**Layout.** `<workspace>/.dsh/<rootSessionId>/docs/`: one directory per conversation, shared by the
root Session, its subagents and the sidebar conversations it opens. There is no main document —
every `*.md` under the directory is a document and may sit in subdirectories. Conversations in one
workspace stay isolated from each other. Collection is breadth-first and bounded: at most 200
documents, depth 4, 512 KiB per document.

**Tree root.** The viewer resolves the Session it is asked about to the root of its subagent tree
before building the path, so a subagent Session shows the conversation's documents instead of an
empty directory of its own. A live Agent answers from the subagent service; when that service cannot
answer — absent, or an Agent with no active runtime owner — the Session is followed through its
persisted lineage instead, so a resumed child does not fall back to a directory of its own. Only a
Session whose header says `origin: subagent` counts as a child: an ordinary fork keeps its own
directory even when a historical header still carries `parentSession`. Resolutions are memoised for
the plugin's lifetime.

**The write side.** The Agent writes the files, and it cannot resolve a tree root the way the Host
does, so the resolved directory is published to its shell tools as `DSH_DEV_KIT_DOCS_DIR`. It is an
absolute path composed from the same workspace resolution and the same `.dsh/<root>/docs` layout the
viewer reads, so a subagent — including one started with a different working directory — writes into
the directory the panel reads. The convention skill points at that variable. A Host without the shell
environment registry simply does not publish it, and the first shell call that finds no resolvable
directory logs one warning instead of failing silently.

**Serving.** Two read-only owner routes, `/dev-kit/api/docs` for the site and
`/dev-kit/api/docs/document` for one document. Paths are canonicalised and must stay inside the docs
directory, so a link cannot escape the site.

**The convention.** It reaches an Agent as a runtime skill registered in memory and hidden from the
model catalog (`modelInvocable: false`), so it is cited by another skill rather than advertised on
its own. The name is namespaced (`dsh-dev-kit-docs`). The `docsSkill` switch unregisters both the
skill and the `DSH_DEV_KIT_DOCS_DIR` variable; the viewer keeps working with either state.

**Rendering.** The viewer renders through the official `MarkdownText` at its default `body`
typography — the same variant, colours, spacing and fence toolbar the official document preview
uses — and lists the other documents as in-panel switchers. Relative image destinations resolve
beside the document through the Host's authenticated file route, so the document route returns the
file's absolute path alongside its body.

A leading YAML frontmatter block is cut off before parsing and framed in a metadata box. That frame
is the one deliberate difference from the official *file* preview, which drops the block and shows
nothing: this viewer keeps the metadata readable instead. (The official *document* preview frames it
too, as a field list.) The fields are read by a small line-based subset rather than a YAML parser,
because this package carries no YAML dependency: one `key: value` per top-level line, with indented
lines kept as a block under their key. A block the subset cannot attribute is shown verbatim.

**Opening.** The tab is reachable through its guide entry in the right Sidebar (the strip's `+`).
There is no public API to make a page type appear automatically per Session, and this package does
not modify the core or better-sidebar to fake one.

## Outline tab

A **大纲 / Outline** tab in the right Sidebar lists, in document order, every user question (and
steering message) as a root row and every Markdown heading in assistant replies, nested by
level. Clicking a row scrolls the conversation to it and flashes the target; an unreachable row
reports that instead of scrolling somewhere wrong. It also carries search, per-session bookmarks,
copy-as-Markdown, "scroll to top/bottom", and follows the reading position while you scroll.

**No row numbers.** Questions used to carry a sequence badge. A long Session only loads its newest
window, so the badge counted from the top of what happened to be loaded and renumbered itself every
time a page arrived — a number that is wrong exactly when the conversation is long enough for it to
matter. The reading position, the search match count and the copy output already say what the badge
was trying to say.

**Older messages.** The Chat target only holds the loaded window, so a long Session opens on its
newest messages and the outline only covered that part. Scrolling the list to the top now asks the
Session for one older page — the same window the transcript pages — so the outline grows upwards into
the rest of the conversation. The request is gated on a real upward gesture: one scroll to the top
buys one page, and the next page needs another, because a page can arrive with no new outline rows at
all (those turns may hold nothing but tool calls) and an ungated trigger would pull the whole Session
in one go. New rows land above the ones on screen, and the browser's own scroll anchoring keeps a
reader who is part-way down on the row they were on (measured in Chrome: `scrollTop` moved by exactly
the prepended height); a reader sitting at the top edge stays there and sees the older rows they asked
for. A browser without `overflow-anchor` support has no such correction, so a page that lands while
the list is scrolled would shift it — the list is otherwise plain DOM with nothing to measure. A
**Load older history** row at the top of the list is the same request for a list too short to
scroll; it appears only while the window is not yet at the start of history and reports the wait
while a page is in flight. The row needs the Client session service; without it the tab still
renders the window it has, it just cannot page further back.

**Turns outside the window.** The transcript's own turn rail lists every turn of the Session, not
just the loaded ones, because the Host folds a `turnOutline` projection over the whole log. The
outline reads the same projection: every turn whose `turn/start` predates the window's first event,
and which the window holds no user message for, gets one question row from the projection's prompt
preview. Those rows are drawn in the secondary label colour and carry the turn number as a tooltip;
a turn with no prompt yet (images only) is labelled by its number instead of a blank row. Clicking one
pages history through that turn's `seq` — the same loader the rail uses — and then scrolls to the
turn's user bubble via its `data-chat-turn` mark. Loading is visible in the **Load older history**
row while it runs; a failed or unavailable load reports the usual "not locatable" toast instead of
scrolling somewhere wrong.

Two consequences worth knowing. The projection carries only a bounded prompt preview (50 characters),
so an unloaded row is shorter than the same question will be once loaded, and it has no headings —
those need the events. Row identity is keyed by turn (`u:<turn>:<n>`), so when the turn does load, the
placeholder is replaced by the real row without losing its bookmark or expanded state.

**Questions first.** The tab opens showing questions only. One toolbar toggle switches between that
view and every heading revealed, and each row keeps its own expand/collapse chevron. There is no
depth strip: it offered exactly those two states whenever the conversation used a single heading
level, duplicating the toggle above the list.

**The toggle is remembered as an intent, not a depth.** What persists is "expanded" or "collapsed";
the depth it resolves to is derived from the conversation on screen each time. A stored depth would
mean something different in the next conversation — a session whose deepest heading is H2 stores `2`,
and replaying that in a session with H4 headings opens a partly expanded view that no control can
express. The removed strip's `dsh-outline:expandLevel` key is deleted on read so its stale number
cannot come back.

**Question summaries.** A question row shows its first line, cut at 80 characters. When that leaves
something out, hovering the row opens the primitive `Tooltip` bubble with the whole message (its
`pre-line` white space keeps the line breaks); a one-line question that fits needs no bubble and
gets none. A line that is nothing but an image placeholder — the bracketed marker a transcription
pipeline writes into the message, in either language — is metadata rather than content, so it is
skipped and the first real line after it becomes the summary. A message that is only an image has no
summary to show: the row renders a localized "image" label instead, and still jumps to that message.

**Reading position.** The highlighted row follows the conversation's top edge, with one exception:
once the chat is scrolled to the bottom the last item is highlighted, because a short final message
sits below that edge and would otherwise never become the current position. A conversation with too
little overflow to scroll never takes that shortcut.

**Reachability.** Like the other registrars it is a lazy browser module (`lib/outline-client.js`,
preloaded through `require.async` with a script fallback) reachable from the Sidebar's guide entry.
The body reads messages from the Chat view target of the Session it is attached to; the service is
resolved lazily, so a Host without it shows an empty outline instead of blocking registration. Every
self-owned asset path must also be listed in the client's route whitelist — a missing entry fails
the preload with `invalid-route` and the tab silently never appears, which
`tests/client/loader.test.ts` now guards.

**History.** This tab was developed as the separate `@vuact/dsh-outline` fork of
[`dsh-outline`](https://github.com/urzeye/dsh-outline) (MIT) and merged here. The original port
replaced a floating overlay with the tab, because the overlay was unreachable on touch and DSH's own
turn rail hides itself below 900px.

## Default sidebar

Two independent behaviours for the right Sidebar, both driven through the public
`ctx.sidebarRight` face and both off until **DevKit → 默认侧栏 → 启用** is on.

**Auto-expand.** The first time a Session appears on screen the column expands by
itself. The identity is written to browser storage (`dsh-dev-kit.sidebar-default.seen.v1`,
newest 500 kept), so a Session is expanded once per browser: a reload, a manual
collapse or a Session switch never re-opens it. A narrow viewport is skipped
entirely — below the frame's breakpoint the panel opens fullscreen and would cover
the conversation instead of sitting beside it. The navigation calls throw until the
Session's seat has mounted, so the attempt is retried on the following frames and a
Session is only remembered once an attempt actually succeeded. Turning the module on
is not a Session arriving: it never pops the column open on its own.

**Default page.** When the column expands onto an empty layout the Host seeds its
guide tab. This module replaces that guide with the page picked in the settings —
the same call the guide's own capsule makes, so the replacement is one history entry.
It only acts when the guide is that Session's **only** tab: a guide opened next to
other tabs is a deliberate gesture (the strip's add control) and is left alone. A
collapsed layout holding nothing but the guide is sampled every 250 ms and swapped
on the first expansion; the timer exists only for that state and stops on the first
other change. Inventory-triggered replacements are coalesced onto the next frame,
not performed inside the Host's synchronous tab-list notification: re-entering that
notification can leave the new tab without its lifecycle record and retire the
whole right-sidebar view. The deferred callback re-reads the current guide, page
registration, settings and expanded state; switching Sessions, disabling the module
or disposing it invalidates the pending work. A kind whose plugin is no longer
installed falls back to the guide instead of opening nothing.

Limits worth knowing:

- The page the Host seeds is `defaultSeed` in the core: a single registered guide
  entry becomes the default page, and more than one always yields the guide. This
  module replaces the seeded guide rather than changing that rule, so the first
  paint of an expansion can still be the guide before the swap lands.
- The remembered identities are shared by every window on the origin, and are not
  written to the Host, so a second browser expands the same Session once again.
- A guide seeded into a **split** pane is left alone: the Session already has other
  tabs, so the guide there is the user's own arrangement.

## Observation and bounded storage

Host observation uses `session/event` for committed `working-directory/change` and tool-call
facts, and `tools/result` for final execution witnesses. It records confirmed file-tool paths,
execution workdirs and a conservative subset of literal Shell paths; it does not execute strings
or infer arbitrary variable/script/internal cwd changes. External providers can expose startup
only. Historical Sessions are read through public `sessionQuery.observeSession`, folding only
own events after the fork-inherited prefix and preserving proven child/team ownership.

The derived KV unit `dev_kit` retains up to256 Session indexes /64MiB. The index is rebuildable, so
capacity is a policy rather than a failure: an unreadable record is dropped, and the least recently
active Session is evicted instead of making every module unusable. Both cases are reported through
`coverage.notes` (`index-records-dropped`, `index-records-evicted`) rather than silently. A Session's
switch history caps at10000 intervals and activity facts20000; first-use witnesses and independent
checkout last-use timestamps survive ordinary recent-history trimming. No raw tool content is
retained. A snapshot aggregates only provably related task Agents, not unrelated workspace Sessions.

The browser fetches the fixed owner-authenticated directory route relative to `document.baseURI`,
preserving a deployment prefix without requiring better-sidebar's URL helper. Visible leases share
bounded stores, use revisions/304 and abort on disposal;8 cached seats,128 Agents,4096 total
checkout entries and10000 intervals fail explicitly rather than silently claiming a complete list.
A detail snapshot above4MiB is trimmed server-side (oldest history first) and marked
`payload-trimmed` instead of being rejected by the client's8MiB limit. Git identity/presence is
resolved read-only, distinguishing primary, linked worktree, submodule and repository-replacement
epochs.

The previous custom PTY registry/renderer implementation was never registered by this Host and has
been removed from the sources and tests; only the native launcher remains. Old preview Shells ended
during the separately user-authorized HTTPS restart.

## Multi-device node network

Dev Kit joins several DSH Hosts as *nodes* through an embedded encrypted gateway. The feature is
off by default and stored in the volatile `network` leaf of DevKit settings:

| Field | Meaning |
| --- | --- |
| `enabled` | Master switch. Off stops the gateway listener/relay, gateway client, UDP transport, peer sessions, probes and exec bridge while keeping workspace-sharing owner routes and saved data; re-enabling does not require a Host restart. |
| `displayName` | Self-reported display name (falls back to the node id). |
| `description` | Optional one-line description (at most 200 characters) of what the machine is good for. It travels in presence, so peers show it in the node selector and the node-picking agent reads it in `dev_kit_network_state`; `switch_machine` in auto mode can choose by it. |
| `role` | `gateway` hosts the embedded encrypted gateway and dual-stack UDP STUN endpoints (IPv6 when available); `member` connects outbound to a gateway. |
| `gatewayUrl` | Gateway HTTP(S) origin for members; optional public origin override for a gateway. |
| `networkId` / `joinKey` | 32 lowercase hex network id and 43-character base64url enrollment secret. The join key lives only in the invite fragment and is used for gateway join proof; it is not a symmetric traffic key. |
| `gatewayBindHost` / `gatewayPort` | Gateway TCP listener address (default `0.0.0.0:39871`). The same port and the next one are used for UDP STUN when available. |
| `pendingApproval` | When true, new joiners stay `pending` until the gateway owner approves them. |

**Node identity, TOFU and end-to-end encryption.** Each node generates and persists an Ed25519
identity in the `dev_kit_network` KV store. Its stable `nodeId` is derived from the public key
(16 lowercase hex characters), so an id cannot be claimed without the matching key. First contact
pins the peer's public key (TOFU); a changed key becomes `identity-mismatch` and the peer is
blocked until the owner explicitly re-trusts or disables it (`POST dev-kit/api/network/trust`).
Every trusted pin also carries the owner's `autoSwitch` preference, toggled from Settings →
Execution nodes (`POST dev-kit/api/network/trust` with `auto:on`/`auto:off`) and preserved when the
key is re-pinned: `false` keeps the node out of agent-driven auto switching, so `switch_machine`
fails with `node-excluded` and the Session notes the exclusion, while manual fixed selection,
forking to that node and direct tool calls stay available. Pins written before the preference
existed stay eligible.
Peer sessions perform an Ed25519-signed X25519 handshake, derive directional AES-256-GCM keys
and seal every frame with monotonic per-direction counters and the routing header as AAD. The
gateway only authenticates members and forwards opaque encrypted frames; it never holds peer
session keys and cannot decrypt peer traffic.

**Embedded gateway and membership.** A gateway serves WebSocket control upgrades at
`/dev-kit/api/network/gateway/ws` plus dual-stack UDP STUN on `gatewayPort` and `gatewayPort + 1`
(IPv4 always, IPv6 when the bind address/socket is available). WebSocket upgrades require a valid
`Host` header, and when a browser supplies `Origin` it must be same-origin over `http`/`https`.
Members authenticate with their Ed25519 identity and a join-key proof, then enter `pending`,
`authorized`, `paused` or `revoked` state; the owner approves, pauses, resumes, revokes or removes
members through `POST dev-kit/api/network/gateway/members`. The gateway tracks online presence,
LAN/public UDP endpoints and NAT observations, answers STUN only for authorized members whose
public key matches their stored member record, and relays opaque peer frames between authorized
members. Revocation closes the member connection and prevents further joins unless removed from
the member table.

**Direct-first transport with relay fallback.** Every logical peer prefers a direct path first:
same-host/local, then LAN UDP, then P2P UDP discovered through STUN and hole punching
(`gateway.punch`), and only falls back to gateway relay when no direct path is usable. UDP
endpoints must be valid IP literals; STUN replies are accepted only from the probed gateway
address/ports, and `observed` addresses must be valid, non-loopback, non-link-local,
non-multicast, non-unspecified IP literals (CGNAT `100.64.0.0/10`, private and ULA addresses
remain usable for direct paths). UDP frames are capped at 1200 bytes (1120-byte stream chunks);
gateway relay paths negotiate 16 KiB encrypted jumbo frames (16000-byte stream chunks). If a
direct UDP path is observed while jumbo mux frames are still queued or unacked, the switch is
deferred until those jumbo frames drain so no oversized frame is ever sent to UDP; if the UDP path
goes idle or fails, the peer session demotes back to relay without dropping streams. Inside one
authenticated PeerSession, a SACK-aware sliding-window ARQ (initial window 64, max 256, 256-packet
receive window aligned with the 32-byte SACK bitmap, batched/delayed ACKs and adaptive RTT/RTO)
retransmits only missing frames across path switches, while stream backpressure (`writeAsync`) bounds
large binary and exec transfers. Stream multiplexing carries independent RPC and exec streams (up to
128 streams per session). Nodes remain reachable behind NAT because both sides dial outbound to the gateway and
can relay through it.

**Invite codes.** A gateway formats an invite as
`dsh-net://host[:port]/<networkId>#<joinKey>` (default port `39871`) or
`dsh-nets://host[:port]/<networkId>#<joinKey>` (default port `443`), omitting default ports.
Joining validates the invite, saves enabled, role `member`, gateway URL, network id and join key
in one settings edit, and leaves the node waiting in the gateway client state machine until
approved (or immediately authorized when approval is not required).

**Strict protocol and versions (unpublished stage).** There is no backward compatibility with
older nodes, old configuration fields or old stored schemas: incompatible versions are rejected
rather than migrated or downgraded. Current wire/state/diagnostics schema is `schemaVersion: 10`
and `protocolVersion: 14`; required capabilities are `health`, `directory`, `rpc.ping`,
`tools.catalog`, `tools.proxy`, `tools.scoped`, `tools.content-blocks`, `tools.binary-content`,
`presets`, `tools.gateway`, `fork.import`, `fork.export`, `sessions.list`, `exec.stream`,
`gateway.relay`, `gateway.punch`, `transport.arq-sack`, `transport.jumbo-relay`, `e2ee.peer` and
`mux.stream`. Every health, directory and node view carries the complete handshake
(`protocolVersion`, non-empty `pluginVersion`, `capabilities`); the Host and Client bundles inject
`pluginVersion` from `package.json` at build time. Receivers require the exact protocol version
and every required capability (additional capabilities are allowed). Missing, malformed or
mismatched handshakes mark a peer incompatible (`handshake-missing`, `protocol-invalid`,
`protocol-mismatch`, `plugin-version-invalid`, `capabilities-invalid`, `capabilities-mismatch`);
the online identity is still shown, but selection, execution, shared-id suggestions and Fork are
disabled with an align/upgrade prompt. An incompatible gateway directory is not adopted.

**Shared workspaces and Fork.** A workspace is associated across nodes by the same locally stored
`sharedId` (Workspace defaults dialog). Paths are resolved by the owning node; a peer never
supplies a target path. Fork creates a seeded Session on another compatible online node sharing
the workspace at the latest completed turn. **Only the Session log is copied; workspace files are
never transferred or synchronized.** Imports are idempotent per `sourceNode + sourceSession + atSeq`,
disposed on Host dispose/module unload, and capped at 256 handles; `fork.import` binds
`sourceNode` to the authenticated peer identity instead of trusting the payload field.

**Native execution host.** With the network enabled, host-bound tools open an encrypted
`exec` stream over the peer's PeerSession (`exec.stream`) rather than a separate HTTP upgrade
listener; a 10-second handshake timeout bounds connection setup while an established stream has no
idle timeout so long executions survive. Up to 16 concurrent authenticated exec streams are
accepted; closing a stream sends SIGTERM to its daemon and escalates to SIGKILL after 5 seconds.
`@deepseek-ai/dsh-exec-host` remains an optional peer dependency resolved at runtime; package
resolution follows symlinks (for example nvm's `bin/dsh`) to locate the nested daemon. Exec-host's
local v8 frames are translated to JSON frames on the peer stream (`exec-wire.ts`), so peers with
different V8 versions interoperate. The Host
RPC surface (`tools.catalog`, `tools.execute`, `tools.gateway`, `ping`, `fork.import`, `sessions.list`) uses the same encrypted
stream transport; `fork_session`/`switch_machine` stay local.

**Per-node tool catalogs and preset correspondence.** A Session's execution context across
nodes is resolved by two independent correspondences: workspace `sharedId` (paths are always
resolved by the owning node) and the Session's effective Agent preset. Each node advertises
lightweight preset ads in presence/health (`presets`: `id`, optional `name`, `isDefault`,
`broken`, and a `definitionDigest` computed from the preset's module composition order,
enabled/condition/fiber state; preset definitions are never transmitted). The caller matches
its local Session preset against the target node by identical preset id only — there is no
manual mapping or cross-id alias. Match status is `matched`, `drifted` (same id, different
definition digest: warns `preset-drift` and calls remain allowed), `missing` (target has no
such preset), `broken` (target preset failed to load) or `none` (no local Session preset).
Peer preset advertisements and local preset rosters are fingerprinted: when an online peer's
preset list/digests/broken state changes, or local presets change, affected caller-side catalog
caches are dropped and capability contexts refresh on the next query instead of serving stale
scope/summary data.
When the target preset is missing or broken the node remains selectable, but only root-scope
tools are exposed and preset-scoped tools are unavailable (`dev_kit_node_call` reports
`preset-unavailable` for a requested preset tool); there is no fallback to another preset.

`tools.catalog` accepts an optional internal `scope` (root `default` or a local preset id) and
`ifVersion`, returning `{ unchanged: true }` when the caller already has that catalog version.
Non-default scopes are materialized through the same ephemeral Agent path used for execution
(probe Agent bound through `agentPresets.mount`), so dynamic agent-scoped tools such as CUA
are listed accurately; when ephemeral Agent creation or the mounted preset is unavailable the
call fails with `preset-unavailable` / `scoped-execution-unavailable`. A registry that exposes
a local preset roster must contain the requested preset and it must not be marked broken; the
strict `agentPresets.mount` result must return the same preset id. Descriptors are sorted and classified as `bound` (existing
`host: 'bound'` routing), `proxy` (explicit `remoteCallable` root tools, including root tools
inherited into a preset catalog), `scoped-proxy` (native agent/preset-scoped tools in a
non-default preset catalog), `gateway` (declared gateway family actions) or `fork-required`
(all remaining host-local tools, including preset-scoped tools that explicitly set
`remoteCallable: false` or a non-`none` approval policy), with availability states
and a content-hash `catalogVersion`/summary. Presence carries only the optional lightweight
`toolCatalog` summary; it is cached after an explicit catalog query and never triggers a
scan while refreshing presence. `dev_kit_node_tools` has no `scope` parameter: it resolves
the Session preset automatically and accepts only `node`, `query`, `execution` and
`availability` filters. Its brief includes preset match status and `preset-drift` warnings
(or a root-only hint for missing/broken presets). `switch_machine` returns the compact brief
plus hints, and Host injects a scoped `dev-kit:node-capability` system-prompt context only
while a Session's active node is remote; switching back disposes it and clears the cached
remote catalog. The context's `callableNow` line lists only remotely callable `proxy` /
`scoped-proxy` / `gateway` entries (node-local `bound` tools are not advertised as remotely
callable). Sessions that never leave the local node receive no catalog scan, no extra
context and no change to non-dev-kit tools.

**Explicit proxy tool calls.** A dev-kit-owned or dev-kit-integrated tool opts in to proxy
execution by declaring `remoteCallable: true` with `approval: 'none'` (or using the exported
`defineRemoteTool(definition, { tags?, availability?, availabilityReason? })` helper). Only such
`remoteCallable` tools in the root `default` scope are classified as `proxy` / `remoteCallable`;
`bound` tools keep `exec.stream` routing, tools with an approval mode stay `fork-required`, and
the `gateway` classification is reserved for a declared gateway family. `dev_kit_node_call`
(`toolName`, `arguments`, optional `node`, `timeoutMs`) is the stable control-plane entry for
both `proxy` and `scoped-proxy` entries: the calling Host fetches the automatically matched node
catalog, verifies the entry is remoteCallable and ready, and sends `tools.execute` over the
encrypted peer stream. Inherited root `proxy` entries found in a matched preset catalog keep
`execution: 'proxy'` attribution but are sent with `scope: 'default'` (no caller preset fields),
so the target re-checks its own root/default catalog and runs the tool through
`ctx.tools.execute` (normal DSH policy, guard and cancellation pipeline) with no Agent context.
Arguments are limited to 256 KiB of finite JSON; successful outcomes carry at most 1 MiB of
JSON/value/text metadata plus ordered `text`, `image` and `file` content blocks. Binary payload
fields (`data`, `attachment`) and the matching remote `attachmentId` embedded in a tool's
structured `value` are projected out when the same attachment is already carried as a content
block, before metadata sizing and transport; binary embedded under any other key is not projected
and counts against the 1 MiB metadata limit.
Non-text content is read from the executing node's attachment store as raw bytes and transported
without base64: the RPC response is a binary frame (`DRSP` magic, JSON header, then raw blob
tails), content parts carry `blobIndex` descriptors, and the header's `binary` metadata records
each blob's byte length and SHA-256. The caller verifies framing, bounds and byte counts
incrementally and checks each complete blob's SHA-256 before admitting blobs into its own
attachment store and rendering; remote attachment identifiers are never reused. Validation of
names, media types, metadata, hashes and binary bounds completes before the first attachment
write, so malformed or oversized later parts do not leave earlier parts saved. If a local
attachment write fails after earlier parts were persisted, stores exposing `deleteImages` /
`deleteFile` compensation hooks are rolled back best-effort; content-addressed stores without
deletion rely on their unreachable-object retention policy, so cancellation does not interrupt a
persistence batch once it starts. Callers render ordered `text`, `image` and `file` content blocks in their original
order; when ordered text blocks are present, the flattened summary `text` copy is omitted from the
summary JSON. Images are limited to 8 per result and 8 MiB each, files to 8 MiB each, all binary
content to 16 MiB total, and attachment names are bounded and path-free. Text-only results keep
the `{ value, text }` outcome; results containing binary content add the ordered `content` array.
If the calling Host lacks an attachment store, binary results fail as `result-unsupported`. Timeouts range from 100 ms to 120 s (default 30 s), and errors map to
stable codes (`not-remote-callable`, `tool-not-found`, `preset-mismatch`, `preset-unavailable`,
`scoped-execution-unavailable`, `needs-approval`, `needs-auth`, `needs-permission`, `timeout`,
`cancelled`, `result-too-large`, `result-unsupported`, `invalid-request`, `unavailable`) without
returning node-local stacks.
Cancellation or peer-stream disconnect aborts the remote tool signal; cancellation/timeout never
leaves the Session or RPC stream hanging. Proxy attributions record the target node and tool plus
`catalogVersion`, `execution`, and for scoped calls `scope`/`presetStatus`; the client
conversation badge marks the execution family (`proxy`, `scoped proxy` with preset scope, or
`gateway`). `tools.proxy`, `tools.scoped` and `tools.content-blocks` are advertised
in the handshake capabilities so diagnostics show proxy/scoped and text/image/file result support.

**Remote CUA screenshots.** With the network mounted, Dev Kit registers a private virtual LLM
route (`devkit-cua-virtual` / `screenshot-target`) with the Host's `llm` service. It exposes only
image-capable model metadata and a fixed long-edge / byte request-image target; its stream fails
if ever called. Temporary remote-execution Agents pass that route as `agentOptions`, so CUA's
screenshot store can resolve its metadata without a real model route or editing `ui-cua`
configuration; the temporary Agent never starts a model turn. Screenshots and any other image or
file tool results then cross the peer stream as bounded content blocks and are rendered by the
`dev_kit_node_call` / `dev_kit_node_gateway` control tools after local attachment admission.

**Preset-scoped tool execution.** Native tools visible only inside a matched (or drifted)
preset Agent catalog are classified as `scoped-proxy`; preset-scoped tools that explicitly set
`remoteCallable: false` or an approval policy other than `none` stay `fork-required` (the
separate DSH approval waterfall is not bridged). Inherited root `proxy` tools keep proxy
classification and route to the target root scope as described above. For `scoped-proxy`, the
caller and target enforce the correspondence end to end: the request carries
`callerPresetId`, `callerSessionId` and, when the Session's workspace is shared on the target,
`sharedId`; the target rejects `callerPresetId !== scope` with `preset-mismatch`, verifies the
scope exists and is not broken when its local preset registry can advertise a roster, validates
the peer shares `sharedId`, resolves the workspace path locally and runs the tool in a
**generic, non-persistent, in-memory temporary Agent** created through the public
`agentPresets.mount` API (detached Session data backed by `ArraySessionData`, with the mount
result required to return the same preset id). Without a shared workspace the temporary Agent
uses the target's normal Agent-creation default cwd and never binds a caller-local path.
Authenticated peers are trusted to invoke any local, non-broken preset scope they name with a
matching `callerPresetId`; `callerSessionId` is a bounded isolation-key hint, not user
authentication. It never
writes a Session log, creates a user-visible or resumable remote Session, appears in
`sessions.list`/sidebar, or copies caller history or credentials. (DSH's internal
`sessionProjectionCache` may still checkpoint projection rows for any live Session, including a
detached temporary one; those cache records are not Session logs and are not listed or
resumable.) Execution Agents are keyed by
`(callerNodeId, callerSessionId, preset, cwd)`, serialized per key, and evicted on idle TTL,
peer offline, preset change or service dispose. Cancellation/timeout waits briefly for the
underlying tool execution to settle while holding the key queue; if it does not settle within
the grace window the Agent is discarded so the next same-key call gets a fresh Agent.
Concurrent catalog probes share one in-flight mount, and pending mounts are invalidated by
preset resets or peer removal.

Interactive questions and approvals raised inside a remote temporary Agent through DSH's
`user-questions/request` seam (including `userQuestions.ask` used by `ask_user_question` and CUA
application/system-input consent) are never auto-approved or auto-rejected on the target: the
target sends an authenticated reverse `interaction.ask` RPC to the calling node, which
normalizes/bounds the question payload and invokes the caller Session's
`ctx.userQuestions.ask({ agent, questions, signal })` so the card appears in the **caller's**
Session UI. The answerer is registered with `{ prepend: true }` so it claims active temporary
execution Agents before DSH's own forwarded-remote-event bridge (which otherwise forwards any
Agent-scoped question to a nonexistent UI session and waits forever); unrelated requests call
`next()`. The structured answer is validated against question ids, option labels and
single/multi-select cardinality and returned to the target Agent. Missing answerer,
invalid/out-of-band answer, peer mismatch or UI denial fails closed as
`needs-approval`; cancellation propagates as `cancelled`. DSH's separate `approval/request`
waterfall is turn-enclosed and used by node-local sandbox-escalation tools (`bash`/filesystem
`bound` tools, which are not remotely callable); preset-scoped `scoped-proxy` tools use the
question seam or remain unavailable. No `node_cua_*` tools, platform checks, CUA-specific
approval logic or preset-specific prompt sections exist.

**Node gateway actions.** A dev-kit-owned tool can opt in to a gateway family with the exported
`defineGatewayTool(definition, { gateway, action?, tags?, availability?, availabilityReason? })`
helper (defaults `action` to the tool name, `approval` to `none`, `remoteCallable: true`). Gateway
tools stay fixed root/default-scope action entries; descriptors carry their `gateway` family and
`gatewayAction` id, and family/action ids are lowercase stable identifiers (1–64 chars). The
stable control-plane tool `dev_kit_node_gateway` (`gateway`, `action`, `arguments`, optional
`node`, `timeoutMs`) verifies the remote catalog, records attribution with
`execution: 'gateway'`, `gateway`, `gatewayAction`, `catalogVersion` and the underlying tool
name, then sends `tools.gateway` over the encrypted peer stream. The node re-resolves the unique
family action and runs that tool through the same `ctx.tools.execute` policy pipeline with the
same JSON/size/timeout/cancellation/error-sanitization bounds as proxy calls; it never falls back
locally. Stable errors include `gateway-unknown`, `gateway-action-unknown`, `gateway-ambiguous`,
`not-remote-callable`, `needs-auth`, `needs-permission`, `timeout`, `cancelled` and the shared
request/result codes. Client badges mark gateway attributions with the gateway label and
family/action. `tools.gateway` is advertised in handshake capabilities and diagnostics.

**Client.** One shared network store per page prefers Server-Sent Events from
`GET dev-kit/api/network/events` (Session-cookie owner auth) and falls back to polling
`GET dev-kit/api/network` (4 s enabled, 15 s disabled, paused in hidden tabs, one in-flight request,
stale responses dropped by generation). The settings page renders role-specific views: an
unconfigured guide with create/join actions, an incomplete state, Gateway view with invite copy,
member states and approve/pause/revoke/remove actions, pending-approval toggle and peer trust
actions, and Member view with gateway address, connection state, transport/NAT summary, trust
actions and leave action; advanced settings hold every raw field. Diagnostics use the shared
store at a 3 s cadence only while the settings page is visible and enabled (or the selector
diagnostics dialog is open) and stop when hidden, unmounted or disabled. The selector shows
local/LAN/P2P/relay/no-path transport, peer trust state, RTT and key fingerprint, offers
cross-node Fork for compatible online peers and one-click return to the local node, and disables
incompatible or untrusted nodes. Online node labels also surface preset correspondence
(`preset differs · calls allowed`, `preset missing/broken · root tools only`), and the scoped
Session view exposes `agentPreset`/`presetDigest`. Leaving a network clears role to `member`, gateway URL, network
id and join key while keeping `enabled` and workspace shares. Owner diagnostics report gateway
listener state, invite, members, gateway client state, transport/NAT endpoints, associated nodes
with trust/protocol/error details and exec-host state. Selection and Fork errors are localized
reasons rather than raw codes.

**Persistence and recovery.** Selections, call attribution, fork idempotency imports, source-side
fork records, node identity, gateway members and trust pins use the `dev_kit_network` KV unit
(`dev_kit_network_workspaces` holds shares). Stored network records use `schemaVersion: 3` and
workspace-share responses stay `schemaVersion: 1`, with no migration path from older unpublished
records; a corrupted or unsupported record is copied to `<key>-corrupt-<timestamp>` in the same
table, its section starts empty and a Host warning is logged. Stored gateway members and trust
pins must carry a self-certifying `nodeId` matching `publicKeyHex`. Session state always returns
`forks` and workspace sharing always returns `sharedIdOptions`.

## 常用模型 (favorite models)

The model menu (`/model` popup and the composer's model seat) opens on its root pane, where
these rows sit directly under 模型 and 推理等级: the models this Host uses most, one click
away, in the same menu that owns search, provider groups and reasoning effort. The ranking
is one scrollable block, so a full list never squeezes the fixed root cells above it.
Clicking a row applies that provider/model pair through the picker's own selection path, so
the composer, the popup and the Session projection all follow as if the model had been
picked from the catalog. A row's remove button shares the row's hover/focus highlight and
appears only on hover or focus with a hover-capable pointer; touch keeps it visible.

The ranking is **Host state**, not page state: every browser pointed at the same Host sees
the same list, and a browser never learns another profile's counters. One source feeds it:

- **Live counting** — a `llm/stream` listener counts one use per model call with
  `{ global: true }`, so a resumed Session or a subagent is counted exactly like a typed
  prompt: the unit is **one model request**, not one conversation and not tokens, so a turn
  that calls tools five times counts five. Only purpose-less requests count — session title
  generation, compaction and auto review declare a purpose and merely ride along on the
  Session's model, so counting them would add one phantom use to every new Session and let
  a compaction-heavy Session skew the ranking. The listener forwards `next()` untouched and
  keeps the per-request work flat: one map increment plus a debounced write mark. Each counted
  request also records the reasoning effort it ran with, so the pair remembers the level it
  was last used at. That is the effort in effect for the request: when no level was chosen for
  the Session, the loop has already filled in the model's catalog default, so the pair remembers
  that default rather than "no choice".

Counting starts with the first request the Host serves after the module is mounted; history
is **never** backfilled. A fresh install therefore shows no rows until models are used, and
an empty ranking means exactly "nothing used here yet" rather than "the seed did not run".

`GET /dev-kit/api/model-usage` (owner-only, `no-store`) returns the ranking as
provider/model pairs with their counts, plus the configured row count
(`modelFavoritesCount`). It sends **twice** the row count — capped at 16 pairs, twice the menu
budget — because the browser skips favorites this Host can no longer select and still fills
every row: the picker's own catalog
is the authority on what is selectable, and a row that could only produce a rejection is
worse than one fewer row. A ranking whose providers all disappeared therefore renders no
rows rather than blank ones. The route never accepts a write, so the menu cannot inflate its
own ranking, and it reads the configured count per request: changing 3/5/8 needs no remount.

Each row resolves its display name from the picker's own directory, so it reads exactly like
the catalog row it stands for. Applying a row submits the same selection the shipped model
list would: the model that is already in use keeps its reasoning effort (clicking a row that
looks like the current model must not silently reset it). Any other model starts from **the
effort it last ran with on this Host**, so switching back restores the level it was used with
instead of resetting to the catalog default. A model whose remembered effort the catalog no
longer offers starts from its own catalog default. Because the memory holds the effort that was
in effect, a model only ever run without a chosen level remembers the catalog default it ran
with, and keeps replaying that value even after the catalog default changes, as long as the
model still offers it. The memory follows real requests, not menu clicks: a level picked in the
menu but never sent is not yet the one the model was used with. A rejected switch closes nothing: the menu stays open and its
toast names the Host's reason, with a dedicated sentence for a Session another process holds.

Storage is one `dev_kit_model_usage` unit with a single `usage`/`counters` record (schema
version 2), capped at 60 tracked pairs (the least used are dropped), written through the same
coalescing writer the directory observer uses: at most one 4.8 kB write per second while
requests keep arriving, nothing while idle. A version 1 record, written by the earlier build
that seeded its ranking from Session history, is dropped on load so those votes cannot
resurface. The counters are not credentials and never leave the Host except as this ranking.

## Quick commands

The composer tool row gains one **Quick commands** control
(`conversation.input.left`). It lists user-owned entries of two kinds:

- **Prompt** — has two actions. **Send** delivers it to the current Agent as one user
  message through the owner-only route. **Fill** writes it into the composer draft
  instead, through the Session's public input actions: it inserts like a paste, so a
  collapsed caret inserts at the caret and a selection is replaced, the existing draft and
  its `@` reference chips stay intact, and one undo step takes it back. Filling posts
  nothing, records no use, and is offered only while the submit plane is `plain`; the panel
  closes onto the draft it filled.
- **Command** — run locally through `ctx.subprocess.spawn` with `argv: [bash, -lc, body]`
  (never shell-string concatenation). The directory is always shown before execution and
  defaults to the newest checkout this Session worked in; the Agent's own `currentCwd` wins
  when it actually moved there, so a workspace that only contains repositories never runs a
  repository command at its root. The confirmation's directory control opens one picker
  panel: the recent checkouts on top, the Host's own directory levels below it. A directory
  this Session was never observed using is still rejected rather than guessed.

The panel is a popup on the composer card's overlay anchor
(`conversation.input.overlay`), the same posture the Host's own composer popups use: it is
exactly as wide as the input box, floats 4 px above it, and dismisses on Escape or on any
press outside it. The control that opened it stays exempt, so the same button closes it.

On a phone the panel is a pointer surface, not a text one. A toolbar press there leaves the
draft focused (Safari does not focus the pressed button), which would keep the software
keyboard up over the list and make the panel's search field look like the live target, so
opening it parks focus on the card itself (`isMobileDevice()` + `focusWithoutRing`). Nothing
inside accepts text until the user taps the search field, and a desktop occurrence is
unchanged.

The library is one owned KV record in the `dev_kit_commands` unit:500 commands, 80-character
titles, 8 KiB bodies, 12 tags. Titles, timestamps and the use counter are server-owned, so a
client cannot forge history; a corrupted record fails loading instead of dropping entries.

Result routing is the point of the feature:

| Outcome | Agent notification | Model calls |
| --- | --- | --- |
| exit 0 | `agent.inject` — queued for the next pre-step, no wake | **0** |
| non-zero exit | `agent.inject` + `agent.followup` | 1 |
| mid-rebase with unresolved conflicts | same as failure, plus the conflicted file list | 1 |

`inject` leaves the message pending while the Agent stays idle, so a successful local command
costs nothing until the Agent next runs. Failures wake it immediately with the exit code,
the command text and bounded stderr. Conflict detection reads `.git/rebase-merge` /
`.git/rebase-apply` and `git diff --name-only --diff-filter=U`, so the Agent starts from
"resolve these files" instead of a diagnostic round.

Execution requires a Git checkout (`git rev-parse --show-toplevel`); output is bounded to
64 KiB per stream with the tail kept. The routes are owner-authenticated and never accept an
arbitrary path list. Setting `quickCommands: false` disables the whole feature.

## Repository references

The composer tool row gains one **Repository** control
(`conversation.input.left`). It opens a picker on the composer card's overlay anchor and a
pick inserts one reference sentence into the draft through the composer's own input actions
(`captureInsertion` + `insertText`). No trigger character is claimed and no DSH input
contract is added: the reference is ordinary draft text.

The control is a lone layers glyph: a branch icon read as the checkout's branch, and the
folder-shaped icons already mean directories elsewhere in this composer.

An expanded repository leads with **New worktree** — the one entry that does not depend on
what already exists — and lists its existing checkouts below it. The options form takes that
same leading seat.

The picker clamps its height to the space above the composer, so a phone keyboard or a
short window can never push the search field and the first rows above the viewport. On a
phone it also parks focus on the card instead of the search field — the same posture quick
commands take — because focusing that field is what raises the keyboard over the list it
filters; a desktop occurrence still opens with the field focused, ready for typing.

All inserted content is ordinary editable text: what the user sees and edits is exactly
what the Agent receives. New insertions follow the **current DSH UI language** (Chinese or
English); switching language never rewrites text already inserted or edited. Existing
checkout references describe the chosen directory and known current branch, not a work
instruction or a persistent Session target:

```text
@yinhangfeng/dsh-lab@dev-kit-sidebar/ （worktree，当前分支 dev-kit-sidebar）
@workspace/ （主 checkout，当前分支 main）
@yinhangfeng/dsh-lab@dev-kit-sidebar/ (worktree, current branch dev-kit-sidebar)
@workspace/ (primary checkout, current branch main)
```

Paths are relative to this Session's original workspace root, not its subsequently changed
execution cwd. The directory slash and whitespace before the annotation keep the entire
annotation out of the path token. Spaces in paths use closed quotes, such as
`@"team repos/dsh-lab/"`. An outside-workspace checkout keeps an absolute path. Unknown branch
information is omitted, not called detached HEAD. A worktree reference never adds its
primary directory; submodules are labelled separately. References may be combined with
existing prose and other references without replacing the draft.

**Discovery needs neither `gwm` nor `git`.** The Host walks the Session's original workspace
root and reads bounded Git metadata: `.git` names the checkout's Git directory; a linked
checkout's `commondir` establishes its canonical shared Git directory; `config` provides
display identity and `HEAD` provides a known branch. Raw remote URLs never leave the Host,
because they can contain credentials. Independent clones with the same owner/name remain
separate choices, keyed by their checkout locations rather than their display identity.

The walk stops at checkout boundaries and does not follow directory symlinks. Total directory
entries, visited directories, checkout count, metadata bytes and a cooperative time budget
are bounded by [the scan limits](<src/repositories/types.ts>). Root read failures report an
error, while partial scans carry a visible incomplete-list notice. Short reads are continued
to EOF; changed or unreadable metadata is not treated as a complete Git fact.

A repository row expands in place (one card height, one scrolling list) instead of
replacing the list with a second level, so descending never resizes the panel. Each row
names the repository and its workspace-relative path (`yinhangfeng/devkit`), then the
checkout count. Expanded checkouts lead with the Session's own checkout, then the ones the
operator **referenced**, then the ones the Session worked in (the directory summary ranks
those), then the primary, then the rest by branch; the primary carries a `primary` tag, and
the list closes with **New worktree…**.

Repositories are ordered the same way: the one this Session is inside, then the ones the
operator referenced, then the ones it worked in, then the rest by identity. A workspace's own
root checkout is never listed — it is the container every other row lives in, not a
reference target. A reference outranks the directory summary because a pick is what the
operator asked for while the summary only records where the Agent happened to run, and the
same order breaks ties between equally good search matches so typing never scatters the
recent picks.

Picks are Host state, not page state: `GET|POST /dev-kit/api/repository-references` keeps at
most 24 paths per workspace across at most 8 workspaces, newest first, in the plugin's own
KV unit. A pick is written only after the reference reached the draft, only for a checkout
the Host's own index reported (never a path the browser names), and only by the owner.
Disabling the module closes the record with its routes; an install without a KV backend
keeps the index and simply falls back to the derived order.

**New worktree** immediately inserts an editable creation intent for that repository; it
creates nothing. A separate **Specify branch or start point** control offers two independent
optional fields. Missing fields are omitted, with no automatic confirmation requirement,
guessed destination path, assertion that a branch is absent, or mandated creation tool:

```text
为 @yinhangfeng/dsh-lab/ 新建 worktree
为 @yinhangfeng/dsh-lab/ 新建 worktree（分支 feat/x，起点 main）
Create a new worktree for @yinhangfeng/dsh-lab/
Create a new worktree for @yinhangfeng/dsh-lab/ (branch feat/x, start point main)
```

The reference names the repository's known primary directory, or a discovered linked
checkout when the primary is not available, never treats owner/name as a made-up path.
Only the original workspace root is scanned: a later cwd change never moves the scan. If
the Session starts inside a single checkout, that root checkout itself is excluded as
well; the index does not broaden its scope to sibling repositories.

`GET /dev-kit/api/repositories?sessionId=` is owner-authenticated, read-only, and takes the
scan root from the Session header rather than the request, so no browser-supplied path is
ever walked. The Host caches each root for 30 s, coalesces duplicate requests and runs one
bounded scan at a time. The browser only reuses its catalog for the owning Session: switching
Sessions clears the old index, aborts the old request and fences late results. Closing the
panel cancels its request; disabling/unloading the module also invalidates pending Host work.
Setting `repositories: false` hides the control and unregisters both routes.

## Phone previous-question button

Below 768 px the Host's turn rail is gone. A long answer then leaves no way back to the
question that produced it except dragging the whole transcript, and the Host's own
return-to-bottom button only helps in the other direction.

This module draws one 34 px control in the same right-hand column, 8 px above that
button, and moves one question per tap:

| State | What a tap does |
| --- | --- |
| reading the tail of an answer | scrolls back to that turn's question, 24 px below the top |
| the question is on screen | steps to the question before it |
| the first question is on screen | nothing: the seat stays put and greys out |
| a short conversation that cannot scroll | the control is not drawn at all |

**Which question counts as "current" is the Host's own rule**, not a second one: the
reading line is `min(96px, 20% of the scrollport)` below its top, and being within 24 px
of the floor pins the reader to the newest turn — the same two numbers the desktop rail
uses, so a phone and a desktop never disagree. The rows are the outline's `user` plus
`steering` rows, read through the same DOM contract; a Host upgrade has one place to fix.

What the module adds is the step: the rail is click-to-turn and idempotent, while this
control must move, so a question still on screen is stepped over and a question that has
scrolled off the top is what the reader asked to get back.

The seat is a body portal (the chat view paints over the plugin's own overlay layer) and
is positioned by measuring the composer the Host itself anchors on, so a draft that grows
the composer or the embedded clearance variant keeps the stack aligned. Eligibility is
sampled, not subscribed — scrolls are rAF-throttled and content changes are debounced by
150 ms — because the Host publishes no public reading-position observable. Switching the
module off draws nothing and detaches both samplers.

## Phone side-panel gestures

Below 768 px the frame turns the session list into a drawer and the side card into a
fullscreen panel, but their controls stay where the desktop layout puts them: the
drawer's opener in the frame's window-chrome seat (top-left) and the card's opener in the
conversation header's corner (top-right). Both are 28 px targets in the two corners a
one-handed thumb cannot reach.

Instead of drawing controls, this module reads two swipes:

| Gesture | Action |
| --- | --- |
| press in the **left half**, drag **right** ≥ 56 px | `ctx.layout.toggleSidebar()` — opens the session drawer |
| press in the **right half**, drag **left** ≥ 56 px | `ctx.sidebarRight.toggleExpanded()` — opens the side card |
| drag the **side card right** | follows the finger, then `ctx.sidebarRight.toggleExpanded()` — closes the card |
| the **arrow at the side card's bottom-left corner** | `ctx.sidebarRight.toggleExpanded()` — closes the card |

The drawer needs no control of its own: the frame's scrim already closes it on a tap, and
that scrim covers the page while the drawer is open.

The two opening swipes only observe. They never call `preventDefault`, so scrolling,
pinch-zoom, text selection and the browser's own edge gestures behave exactly as they
did; a drag that is not a clean horizontal swipe opens nothing. They commit on release
rather than following the finger, because following would mean reading and driving the
frame's column geometry, which is not a public API — the panel animates itself once the
action fires.

**The closing drag is the one gesture that follows the finger.** The card's geometry is
not the frame's layout: a docked child is `transform: none` while open and
`translateX(var(--dsh-sidebar-width))` while closed, riding the frame's own transition. So
the module overrides that single property while a drag is claimed — one attribute on the
root element plus one custom property, both read by the sibling stylesheet
(`mobile-card-drag.css`) — and writes the finger's offset into it every frame. Releasing
hands the property back, and the frame's open or closed rule then animates from wherever
the finger stopped; no animation belongs to this module. A release closes the card past a
quarter of the viewport width, or on a flick of at least 40 px faster than 0.3 px/ms. The
drag refuses the outermost 24 px, where the browser's and the OS's own back gestures live,
claims only after 10 px of mostly horizontal travel, and cannot follow a drag that starts
inside an embedding iframe, whose events never reach this document. A Host upgrade that
renames the dock attributes makes the rule stop matching, which costs the following and
leaves the corner control as the way out.

**A finger is read through touch events, not pointer events.** A drag on a scrollable page
is claimed by the browser as a pan, and Chromium answers that by firing `pointercancel`
after the first `pointermove` — a pointer-only implementation therefore works with a mouse
and does nothing at all on a phone. Touch events keep flowing through the same pan, so
they carry the swipe; the pointer twin that a touch device also emits is skipped by
`pointerType` (and by an ownership flag for the interaction), so one finger cannot fire
the same swipe twice. Pointer events still serve a mouse in a narrow desktop window.

It refuses to start on anything that owns the drag: `input`, `textarea`, `select`,
`[contenteditable]`, `[role="menu"|"dialog"|"listbox"]`, and any horizontally scrollable
ancestor (code blocks, tab strips). A vertical drift above 40 % of the horizontal travel
also disqualifies it, so vertical scrolling always wins. It runs only on a narrow viewport,
only for a primary single-pointer press, and never with a modifier held.

**Closing an expanded side card** has two ways out: the drag on the card itself, and the
corner control as the explicit alternative. The card covers the whole frame, and it renders
above the frame's overlay layer (`shell.overlay` sits at z-index 20 inside its own stacking
context, the card's dock at 40), so a control in a page slot would be covered and could
never receive a tap. The card's way out therefore portals to the document body — the
posture the slot guide prescribes for fixed overlays — and takes a stacking order above the
card; it also rides the drag offset so it stays with the card it closes. Whether the card is
open is the side-card service's public `isExpanded()`, read synchronously at the press: the
service exposes no observable, so the control's visibility is sampled on a slow tick that
stops while the page is hidden, and a committed drag hides the control at once rather than
leaving it to reopen the card on the next tap.

**The drawer's open state is not queryable.** `ctx.layout` exposes panel actions but no
sidebar state, so the one thing the gesture installer reads is the frame's scrim element
(`[data-sidebar-mask]`): a press that lands on it belongs to the open drawer, not to a new
swipe. The side card needs no such check — its `isExpanded()` is public.

A reserved bottom navigation bar is **not** used: the only seat that reserves a band at
the screen edge is `shell.bottom`, and `@deepseek-ai/dsh-experimental-inspector-profile`
already occupies it for the Node DevTools panel (a second registration at the same
priority throws, and shadowing it would silently kill that panel).

The group's two options are the module's own: `mobileNav: false` detaches the listeners
(they are installed by the seat's effect, so a switched-off module holds no handler) and
greys them out, `mobileDrawerWidth: false` leaves the drawer at the frame's solved width,
and `mobileSideCardClose: false` drops both of the card's ways out. Every one of them
leaves the frame's own controls untouched.

## Idle-window Host restart

DSH is long-lived, and neither the CLI nor the web Host can restart itself. Dev Kit can restart
the Host on a schedule of your choosing, but only when the Host is genuinely idle: the capability
is off by default and starts in `dryRun`, because it ends a live process.

Timing uses the same seven authority types as Host Schedule — `daily`, `weekly`, `cron`, `rrule`,
`every`, `at` and `after` — and the same parser (`@deepseek-ai/dsh-util-time`), so an expression
means exactly what it means for a reminder. A single instant would be lost whenever the Host is
busy at that moment, so every occurrence opens a retry window of `windowMinutes`: the idle check
keeps polling inside it, and gives up when it closes.

The same group carries a **Restart now** control: it asks for confirmation, shows the detected
launch topology, and posts to the owner-only `POST /dev-kit/api/maintenance/restart`. An explicit
request ignores the schedule, grace, cooldown, daily cap, `enabled` and `dryRun`, because the click is
the decision; ladder refusals still apply. When work is running the confirmation offers a choice
rather than only a second click: **Wait for the work to finish** (`{"wait":true}`) answers 202 with
`kind: "waiting"` and arms a restart that fires once no turn and no background job is in flight,
while **Restart anyway** (`{"force":true}`) interrupts the work now. `force` and `wait` together are
refused as contradictory.

A wait covers turns and background jobs only. An open terminal is a session rather than a task, so
counting it would postpone the restart for as long as the tab stays open — which reads as "the wait
never ends" instead of "the wait is working". That promise is independent of `countJobsAsBusy`: the
switch decides what the nightly window calls busy, not what a wait the user asked for must outlive.
An armed wait is reported by the status route as `wait` and withdrawn with
`POST /dev-kit/api/maintenance/restart/cancel`, which is idempotent: `{"cancelled":false}` means
there was nothing left to withdraw, not that the cancel failed.

The wait is checked at every step that could still change the outcome. A cancel that lands while the
ladder is probing wins — the wait is re-read before anything irreversible, and a plan already written
is journalled as `refused` instead of being reconciled into a restart that never happened. A wait the
Host drops (a ladder refusal, an unwritable plan) disappears from the status without a new plan id,
which is how a page tells "it restarted" apart from "it gave up"; every one of those endings also
writes a line to the decision log, so a wait never vanishes without a trace.

An armed wait is carried at module scope, keyed by the maintenance directory. Reloading a plugin —
`fiber.update` disposes the fiber and re-runs `apply` in the same process, which is what a settings
write does — builds a new service instance, so instance state is exactly what a reload throws away;
module state is not, because the module is imported once. That keeps the user's explicit request
across a reload without writing anything to disk, and it dies with the process, which is the
semantics a wait wants: after a real restart its purpose is already served. The write-ahead plan
records `trigger: manual` beside scheduled decisions, and a restart that follows a wait records
`window: manual-wait`.

The status route reports a live `drain` verdict — the turns and jobs a deferred restart would wait
for — read from in-memory registries on every request. It is separate from `idle` because `idle` is
only written by a check, and a disabled idle-restart row never runs one; a page that offered the wait
from `idle` alone would never show it in exactly the configuration where only the manual restart is
used. A refused manual restart answers 409 with `busy` (the reasons, as tokens) and `waitable`
(whether waiting is a way forward), so the page renders what is running without owning the
vocabulary.

Every field below is editable in **Settings → DevKit** under “Idle restart” and “Idle restart
limits”. The row is declared volatile, so a saved change is committed into the running plugin and
the next check uses it — disabling stops the poll timer, and changing the interval re-arms it
without reloading the profile. Only this row is a form field; `storageBackend`, `maxIntervals` and
`maxSessions` stay in the profile file because they shape storage at startup.

```yaml
dev-kit:
  idleRestart:
    enabled: false            # opt in; nothing is armed while false
    dryRun: true              # decide and log, never act
    timing:                   # same vocabulary as Host Schedule
      kind: daily             # daily | weekly | cron | rrule | every | at | after
      time: '02:00'           # daily, weekly
      weekdays: []            # weekly: ISO 1..7, Monday 1
      expression: ''          # cron: five fields; rrule: DTSTART + RRULE lines
      everySeconds: 86400     # every
      at: ''                  # at: RFC 3339 instant with an offset
      afterSeconds: 3600      # after: from the first evaluation of this row
      timeZone: ''            # daily, weekly, cron; '' = Host zone
    windowMinutes: 120        # retry window opened by each occurrence; 0 = that instant only
    graceMinutes: 10          # continuous idle required
    checkIntervalMinutes: 5
    oncePerDay: true
    cooldownMinutes: 30
    skipIfScheduledWithinMinutes: 15
    method: auto              # auto | systemd | execve | exit | off
    allowUnknownSupervisor: false
    restartDelaySeconds: 0
    holdMaintenance: true
```

One restart per occurrence is implicit; `oncePerDay` and `cooldownMinutes` are additional caps.
Fields a timing type does not use are ignored rather than rejected, so switching `kind` keeps the
other values for a later switch back.

Idleness is read from live Host services, not sampled from the OS: `agents.list()` for `running`
Agents, `jobs.list()` for running/stopping background jobs, `terminals.list(agent)` for live
terminal sessions, and `schedule.list()` for a delivery due inside the lead time. A restart also
waits out `graceMinutes` of continuous idleness. Out-of-process subagents have no global run
query; they are covered only while their delegating Agent is `running`, which is the usual case.
Jobs and terminals participate through `countJobsAsBusy` / `countTerminalsAsBusy`.

The restart ladder classifies the launch topology from this process's own facts and acts only
where it is safe:

| Topology | Action |
| --- | --- |
| systemd `.service` in `/proc/self/cgroup` | `systemd-run [--user] --scope --collect systemctl restart <unit>` |
| kubernetes / docker / supervisord / pm2 | exit `1` so the detected supervisor restarts the Host |
| interactive shell, tmux, or no supervisor | `process.execve` self-replacement (same PID, same cgroup) |
| packaged macOS Desktop app | relaunch the owning `.app` bundle through a detached helper (`relaunch-app`) |
| unknown supervisor | refuse unless `allowUnknownSupervisor` |
| PID 1 | always refuse |

A supervisor restart runs inside a transient scope so the `SIGTERM` that stops this unit cannot
kill the `systemctl` performing it. The unit name is only ever taken from this process's own
cgroup; configuration cannot name a unit. In-place replacement flushes Session state first and
does not leak the listening socket, but it cannot terminate Host-owned child processes (MCP
servers and similar): they survive the image swap, which is the second reason `auto` prefers a
detected supervisor. Unknown supervisors, a missing write-ahead record and an unavailable
`execve` all refuse loudly instead of pretending to restart.

The packaged macOS Desktop app owns its Host differently: Electron main spawns the Host in
Node mode with the same executable, authenticates it over a private IPC channel, and reports an
exited Host as a fatal crash instead of respawning it. `process.execve` is therefore not a
restart there — the replacement image would wait forever for a startup credential the shell
only delivers once. DevKit recognises this topology from the Electron runtime, the
`ELECTRON_RUN_AS_NODE=1` marker, a parent pid above 1, and the parent executable path read with
`ps` (macOS has no procfs) matching this process's own executable under
`Contents/MacOS` inside an `.app` bundle.

For that topology `auto` plans `relaunch-app` instead of `execve`: after the same write-ahead
plan and Session flush it starts a detached helper with this Host's runtime in Node mode, then
lets the Host shut down through its normal parent-disconnect path. The helper first verifies
that the parent pid still runs the planned executable, sends it `SIGTERM` (escalating to
`SIGKILL` only after a bounded wait), waits for the Host to exit, and finally asks LaunchServices
to open the same bundle as a fresh instance with `open -n -a`. Plain `open -a` can return success
while only activating a dying registration, so the helper then polls `ps` for a new main process
with the planned executable and retries when none appears; only a confirmed new process is
logged as a relaunch. It never signals a pid whose executable does not match, never relaunches
when the parent was already gone, and never inherits the Host's private `NODE_CHANNEL_FD`; its
steps are appended to `$DSH_HOME/maintenance/desktop-relaunch.log`.
This restarts the whole Desktop app, so the window closes and reopens. Only packaged macOS
bundles are recognised; other desktop platforms and unpackaged Electron launches remain
`unknown-supervisor`. On a Desktop Host an explicit `method: execve` refuses with
`desktop-app-in-place-unsupported` and `method: exit` with `desktop-app-no-supervisor-respawn`;
`allowUnknownSupervisor` does not override either, because the shell is already identified.

Before acting, the intent is written to `$DSH_HOME/maintenance/plans/<id>.json`; the next process
reconciles it into `journal/<id>.json` with a loopback verification, so a crash mid-restart cannot
cause a second restart that day. While the action runs, one Agent maintenance claim is held per
live Agent, so input arriving in that instant queues durably instead of being lost.

Every in-window decision also appends one line to `$DSH_HOME/maintenance/idle-restart.log`
(rotated once past256KiB): action, reason, window minute, busy reasons and topology. The Host
logger may be filtered by deployment level, so this file is the dependable record of why a window
did or did not restart anything; ordinary out-of-window skips stay quiet.

`GET /dev-kit/api/maintenance` (owner only) and the read-only `dev_kit_maintenance_status` tool
report the classified topology, the action it would take, current idleness and reasons, window
state, and the last restart record. Use them to confirm the classification before a window opens.
The daily cap also counts restarts recorded in the journal, so restarting the Host by hand does not
grant a second automatic restart that day.


## Qualification and release

DSH compatibility is the semver range declared in `engines.dsh` and mirrored by the package's DSH
peers; it must admit every release listed in `host-compat.json`, which records the exact releases
actually exercised. Service peers are resolved from the selected Host rather than installed as a
second copy. The range covers the 0.4.0 Host line (`>=0.4.0-rc.1 <0.5.0-0`); the `-0` upper bound
keeps 0.5.0 prereleases out because DSH admits prereleases inside a range.

The Client half decides the lower bound, not the server half. Host releases before `0.4.0-rc.1`
lack the 0.4 `remote:desktopFiles` service the vendored better-sidebar explorer reads, and Host
releases before `0.3.0` publish no `/client` subpath on their Client packages, so this package's
browser bundle cannot load there — the Host serves, the UI is simply absent. Rather than ship a
plugin that installs cleanly and then vanishes, `engines.dsh` names the supported Host line; a Host
on another release refuses it at startup with the usual incompatibility message.
Catalog v3 children are included as proven subagents; their names are not
used to guess teammate roles. Directory and asset routes unload with the owning fiber.
Run `pnpm check`, `pnpm test:coverage`, pack and a fresh packed import before publishing.
A published tarball carries the minified browser bundles and **no source maps** (`pnpm run
build:release`, which the release pipeline runs before packing); a local build stays readable and
keeps its maps for debugging. Both shapes come from one source: the release gate reads bundle id and
module specifiers in either form and reports the indentation-based dictionary parity as NOT RUN on a
minified bundle, which CI enforces on the readable build first. This package's browser bundles shrink
from **1322 KB to 799 KB** raw (**364 KB to 242 KB** gzip), and its tarball from **4.66 MB to
1.36 MB**. Use
`node scripts/verify-dev-kit-host.mjs <tarball> <absolute-dsh-install>` for isolated Loader,
service-peer identity, committed-directory, HTTP and unload checks; this does not drive a model
or a real terminal. Real native PTY tests are explicit opt-in:

```sh
DSH_TERMINAL_E2E=1 pnpm exec vitest run packages/development/dsh-dev-kit/tests/terminal-launcher/real-shell.test.ts
```

They resolve public workspace dependencies by default; `DSH_TERMINAL_TEST_HOST` explicitly selects
another qualified installed provider for native validation. A normal CI install with
`--ignore-scripts` is not a promise of native PTY readiness, and default unit tests do not claim
that opt-in verification happened. Pure client tests are deterministic hook/factory tests, not a
browser mount; real header/folder/native/code-server verification is separately documented.
