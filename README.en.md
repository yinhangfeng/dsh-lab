# dsh-lab

[![npm](https://img.shields.io/npm/v/@vuact/dsh-dev-kit?label=dev-kit)](https://www.npmjs.com/package/@vuact/dsh-dev-kit)
[![npm](https://img.shields.io/npm/v/@vuact/dsh-preset-manager?label=preset-manager)](https://www.npmjs.com/package/@vuact/dsh-preset-manager)

Out-of-tree plugins for [DSH (DeepSeek Harness)](https://github.com/deepseek-ai/deepseek-harness).
No fork, no patched core — only the public extension API.

The main plugin, **Dev Kit**, is built for remote, cross-repo development: DSH runs on a development machine and is used through the browser, work moves between several repositories, and some tasks need another computer's desktop and signed-in browser. It bundles seventeen individually switchable modules — task directories, session organization with task states, session handoff, outline, quick commands, node network, mobile gestures and more:

- **Task directories and session organization** — switch working directory and branch from under the composer; the sidebar adds **Needs attention** and **Classified** views, with who is running and who is waiting for you marked on each row
- **Session handoff and everyday tools** — send a message straight to another session; outline, quick commands, code-server, repository references, session docs, GWM workspace management and more stay close at hand
- **Link your DSH instances in a node network** — the session stays on its original instance while tool calls can be handed to another machine, for example a server-side DSH calling computer use on your local DSH or using a browser that is already signed in there; shared-workspace sessions on other nodes can also be viewed and forked from the sidebar
- **Usable on a phone** — the narrow-screen sidebar is pulled out by gesture, and sessions still read and send

Not ready to install? [Open the live preview](https://yinhangfeng.github.io/dsh-lab/) — a DSH with Dev Kit, running in your browser. Session organization and the node network are on by default with demo data and an offline preview node; modules that need a real machine (terminal) are unavailable there, and everything else is clickable.

<p align="center"><sub><a href="README.md">中文版</a></sub></p>

| Package | One line |
| --- | --- |
| [`@vuact/dsh-dev-kit`](packages/development/dsh-dev-kit/README.md) | Built for remote, cross-repo development: seventeen independently switchable modules (task directories, session organization with task states, session handoff, outline, quick commands, node network, phone gestures and more) |
| [`@vuact/dsh-preset-manager`](packages/development/dsh-preset-manager/README.md) | Sync DSH presets (prompt + skill bundles) from any Git repository, or author presets locally |

<table>
<tr>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/session-categories.png" alt="Session organization">
<p align="center"><sub>Sessions under categories; who is running, who is waiting for you</sub></p>
</td>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/session-directories.png" alt="Task directories">
<p align="center"><sub>Which files this session touched, in a directory tree</sub></p>
</td>
</tr>
</table>

## Install

```bash
dsh plugin add @vuact/dsh-dev-kit
```

Some sidebar features (such as the Agent file tree and the RPX configuration page) depend on [`dsh-better-sidebar`](https://www.npmjs.com/package/dsh-better-sidebar); installing it alongside Dev Kit is recommended:

```bash
dsh plugin add dsh-better-sidebar
```

Then open **Settings → DevKit**: all seventeen modules are listed there, each with its own switch, applied on save.

For a first run, keep just three — **Task directories** (switch directory and branch), **Session organization**
(a categorized list), **Session handoff** (send one message to another session). The rest are on by default and
can be switched off one by one; turning a module off keeps the categories, assignments and settings you already saved.

<table>
<tr>
<td width="60%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/settings-modules.png" alt="DevKit settings">
<p align="center"><sub>First stop: Settings → DevKit, all seventeen modules on one screen</sub></p>
</td>
</tr>
</table>

To remove it:

```bash
dsh plugin remove @vuact/dsh-dev-kit
```

### Versions must match

The plugin declares `engines.dsh`. When the host release is outside that range, DSH reports an incompatibility
at startup and skips the plugin — it is never half-loaded or silently downgraded. npm splits the lines by dist-tag:

| dist-tag | Line |
| --- | --- |
| `latest` | stable; the default install |
| `next` | main's prerelease, one ships with every push to main |
| `alpha` | the previous prerelease round |

`next` and `latest` support the same hosts: `next` is where each prerelease lands, `latest` is the stable line.
If a release published within the last 24 hours does not install, name it exactly — pnpm holds fresh releases back for a day.

## Seventeen modules, one switch each

"Default" is the state right after install: only session organization, the node network, default sidebar,
sidebar width and idle restart are off. Everything else works out of the box.

| Module | Default | What it does |
| --- | --- | --- |
| **Task directories** | on | Three entry points (the row under the composer is on by default; the session header and the session "More" menu can be enabled) switch working directory and branch, and open the host terminal in the new directory; the sidebar carries a file tree aggregated from the agent's footprint |
| **Session organization** | off | Adds **Needs attention** and **Classified** views to the sidebar: categories, manual reassignment, optional model-assisted titles and categories for new activity; Needs attention is one cross-workspace list ordered by state, with a state marker on every row (running / waiting for approval or input / completed, not viewed / needs confirmation) |
| **Session handoff** | on | One action under a message: the payload is that message, edit it, pick a destination, then send or fill it as a draft |
| **Node network** | off | One machine hosts an embedded encrypted gateway; the others join with an invite; peers prefer LAN / P2P direct paths and fall back to the gateway relay |
| **Phone side-panel gestures** | on | On narrow screens, swipe right on the left half for the session list, left on the right half for the side panel — observation only, never intercepting |
| **Turn navigation** | on | A "back to this turn's question" button on phones; on desktop widths, keeps the turn rail visible |
| **code-server** | on | Open code-server in-app or externally, pointed at the session directory |
| **Quick commands** | on | Frequent prompts or local commands beside the composer, filled or run in one click |
| **Repository references** | on | Insert a reference to a repository checkout beside the composer; reads the workspace, never changes the session directory |
| **Session documents** | on | Read-only view of the documents this session produced; subagents and side chats share the same folder |
| **Outline** | on | Session headings in the sidebar; click to jump |
| **Favorite models** | on | The most-used models at the top of the model menu; counting starts when the module is enabled |
| **Default sidebar** | off | Expand the right panel when a session first appears, and choose what it opens |
| **Sidebar width** | off | Remember the width you dragged; when the shell cannot take the seat, draw the official session list in a minimal shell |
| **GWM workspace manager** | on | Integration with [`gwm`](https://github.com/yinhangfeng/gwm): find a local checkout by `host/owner/repo` |
| **RPX (read-only)** | on | Marks directories that have an [`rpx`](https://github.com/yinhangfeng/rpx) config or registrations in the agent tree, and opens the rpx config page in the sidebar; read-only, never starts rpx or edits its data |
| **Idle restart** | off | Restart the host after it idles, so long-running setups do not hold resources |

Some sidebar features, including the file-tree tab and the RPX configuration page, depend on
[`dsh-better-sidebar`](https://www.npmjs.com/package/dsh-better-sidebar); installing it alongside Dev Kit is recommended.
Without it those sidebar entries stay hidden and every other entry point still works.

## Task directories

DSH keeps "which directory am I working in" inside the workspace list. Task directories moves it to the row under
the composer: switch directory or branch, open the host terminal, without leaving the conversation. It only records
checkouts you already confirmed, so switching never clones twice.

## Sessions and status

With **Session organization** on, the sidebar gains two tabs next to the stock **Sessions** tab (the per-workspace recent list): **Needs attention** and **Classified**.

- **Needs attention** — one cross-workspace list ordered by state: waiting for approval/input → completed-not-viewed and needs-confirmation (one tier) → running → idle. A pin moves a row up only within its own tier. The toolbar shows three counts in the fixed order needs attention / running / total (`6/0/6`; hover for labels), with search, an order menu (needs attention first / manual / last updated) and a hide-archived toggle.
- **Classified** — workspaces → categories → sessions; drag to reassign, or let an auxiliary model suggest titles and categories for new activity, and attach an entry prompt or agent preset to a category.

Row markers come from the host and are read-only in Dev Kit — a reload or another tab shows the same thing. The grey line under a title is its category, not its state:

| Marker | State | Meaning |
| --- | --- | --- |
| Spinner | Running | A turn is in flight; running subagents add orbiting dots around it |
| Amber dot | Waiting for approval / input | Waiting for you to approve, review a plan or answer |
| Solid green dot | Completed, not viewed | A turn finished and has not been opened yet |
| Hollow green ring | Needs confirmation | Seen, but not marked done yet |
| None | Idle | Nothing is waiting on you |

"Mark … done" clears the needs-attention marker; opening a session alone does not (it turns Completed, not viewed into Needs confirmation).

<table>
<tr>
<td width="80%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/session-attention.png" alt="Needs attention session list">
<p align="center"><sub>Needs attention: one list across workspaces, ordered by state; solid dots are completed-not-viewed, hollow rings need confirmation</sub></p>
</td>
</tr>
</table>

## Session handoff

Every message carries a handoff action. The dialog holds two things: the text (that message, editable) and where it
goes (a new session, or an existing one grouped by workspace with a search box). Two actions at the bottom — send now,
or fill it as a draft. The source session records nothing.

<table>
<tr>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/session-handoff.png" alt="Handoff dialog on desktop">
<p align="center"><sub>Desktop: pick an existing session, send or draft</sub></p>
</td>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/mobile-handoff.png" alt="Handoff dialog on a phone">
<p align="center"><sub>Phone: the same dialog, the same two steps</sub></p>
</td>
</tr>
</table>

## Multi-node network

One machine hosts the gateway; the others join with a `dsh-net://…` invite. Once joined, the sidebar lists sessions
of the same workspace that live on other nodes — read them in place, or fork a copy onto this machine and continue.

<table>
<tr>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/session-cross-node.png" alt="Sessions on other nodes">
<p align="center"><sub>Another machine's sessions in the sidebar; fork one when needed</sub></p>
</td>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/settings-network.png" alt="Node network settings">
<p align="center"><sub>Gateway, invite and members all live in Settings</sub></p>
</td>
</tr>
</table>

## On a phone

Narrow screens are not a shrunken desktop: the sidebar becomes a drawer you pull out and push back with a gesture,
and sessions stay readable and writable.

<table>
<tr>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/mobile-sidebar.png" alt="Swipe right to open the sidebar">
<p align="center"><sub>Swipe right for the drawer, categories and counts inside</sub></p>
</td>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/mobile-session.png" alt="Phone session view">
<p align="center"><sub>Session body and composer</sub></p>
</td>
</tr>
</table>

## Security and data

- The node network is off by default. While it is off nothing listens and nothing connects; enabling it starts the
  gateway listener (default `0.0.0.0:39871`, bind address and port configurable).
- Every node has an Ed25519 identity key; `nodeId` derives from the public key, so an id cannot be claimed without the
  key. First contact pins the peer key (TOFU); a changed key is blocked until you re-trust it explicitly.
- Peer traffic is end-to-end encrypted: an Ed25519-signed X25519 handshake, directional AES-256-GCM. The gateway only
  authenticates members and forwards opaque encrypted frames — it never holds peer session keys and cannot decrypt.
- Members prove possession of the invite key and live in four states (`pending / authorized / paused / revoked`); the
  gateway owner can pause or revoke at any time.
- Forking to this machine copies the session; the other machine's processes and files do not move.

## What it does not do

- No fork of DSH, no patched core — only the public extension API
- No takeover of your editor or terminal; it just moves the entry points closer
- No hidden risky operations: deletion and overwrite still go through DSH's own permission model
- No guessing at model routes: when a session has no recorded route it refuses rather than picking one

## Development

```bash
git clone https://github.com/yinhangfeng/dsh-lab.git
cd dsh-lab
corepack enable pnpm
pnpm install --frozen-lockfile --ignore-scripts
pnpm hooks:install
pnpm check
```

The repository ships an isolated local preview instance (its own `DSH_HOME` and port, leaving your daily profile
alone):

```bash
pnpm preview:instance start        # 127.0.0.1:3090 by default
pnpm run pack                      # pack the plugin
pnpm preview:instance install ./artifacts/<name>.tgz
pnpm e2e:preview                   # playwright against a real browser
```

See [the preview instance guide](docs/preview-instance.md) (Chinese).

## Documentation

[docs/README.md](docs/README.md) routes by task: [development](docs/development.md),
[plugin conventions](docs/plugin-development.md), [testing](docs/testing.md), [release](docs/release.md),
[preview instance](docs/preview-instance.md), [performance](docs/performance.md). Per-module settings, routes and
boundaries live in
[`packages/development/dsh-dev-kit/docs/modules.md`](packages/development/dsh-dev-kit/docs/modules.md).

## Feedback

Something wrong, a capability you want, a compatibility problem — open an [issue](https://github.com/yinhangfeng/dsh-lab/issues).
Please include your DSH version and the state of the relevant module switch in `Settings → DevKit`.

## License

MIT. Structure and provider lifecycle are adapted from [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
(MIT); copyright and attribution are kept in [LICENSE](LICENSE) and each package's `THIRD-PARTY-NOTICES.md`.