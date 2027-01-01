# Dev Kit

[![npm](https://img.shields.io/npm/v/@vuact/dsh-dev-kit)](https://www.npmjs.com/package/@vuact/dsh-dev-kit)

A plugin for remote, cross-repo development on [DSH (DeepSeek Harness)](https://github.com/deepseek-ai/deepseek-harness): seventeen modules, one switch each — task directories, session organization, session handoff, outline, quick commands, node network, phone gestures, plus code-server, repository references, session docs, GWM workspace management and more.

The main development machine is a server, DSH is used through the browser, work moves between repositories all day, and some of it needs another machine — the desktop in front of you, a browser that is already signed in. Dev Kit is shaped by that routine:

- **Switch directories without leaving the conversation** — the row under the composer changes working directory and branch, and the sidebar carries a file tree aggregated from the agent's footprint
- **Long session lists stop being wallpaper** — the sidebar adds **Needs attention** and **Classified** views, with who is running and who is waiting for you marked on each row
- **Hand tool calls to another computer** — link your DSH instances in a node network: the session stays on its original instance while tool calls can run on another machine, for example a server-side DSH calling computer use on your local DSH or using a browser that is signed in there; shared-workspace sessions on other nodes can also be viewed and forked from the sidebar
- **A phone is not a shrunken desktop** — the sidebar is a drawer pulled out by gesture, and sessions still read and send

## Install

```bash
dsh plugin add @vuact/dsh-dev-kit
```

Some sidebar features (such as the Agent file tree and the RPX configuration page) depend on [`dsh-better-sidebar`](https://www.npmjs.com/package/dsh-better-sidebar); installing it alongside Dev Kit is recommended:

```bash
dsh plugin add dsh-better-sidebar
```

Then open **Settings → DevKit**: all seventeen modules are listed there, each with its own switch, applied on save.

For a first run, turn on three — **Task directories** (switch directory and branch), **Session organization**
(a categorized list), **Session handoff** (send one message to another session). The rest are on by default and
can be switched off one by one; turning a module off keeps the categories, assignments and settings you already saved.

<table>
<tr>
<td width="60%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/settings-modules.png" alt="DevKit settings">
<p align="center"><sub>First stop after install: Settings → DevKit, seventeen modules on one screen</sub></p>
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

The “default” column is the state after install: only session organization, the node network, the default
right sidebar, the left sidebar and idle restart start off; everything else is ready to use.

| Module | Default | What it does |
| --- | --- | --- |
| **Task directories** | on | Three entry points (the row under the composer is on by default; the session header and the session “More” menu can be enabled) switch working directory and branch, and open the host terminal in the new directory; the sidebar carries a file tree aggregated from the agent's footprint |
| **Session organization** | off | Adds **Needs attention** and **Classified** views to the sidebar: categories, manual reassignment, optional model-assisted titles and categories for new activity; Needs attention is one cross-workspace list ordered by state, with a state marker on every row (running / waiting for approval or input / completed, not viewed / needs confirmation) |
| **Session handoff** | on | One action under a message: the text is that message itself, edit it, pick a destination, send it or save it as a draft |
| **Node network** | off | One machine runs the embedded gateway, others join with an invite code; nodes prefer a LAN / P2P direct link and fall back to gateway relay |
| **Phone sidebar gestures** | on | On narrow screens, swipe right on the left half to open the session list, swipe left on the right half to open the side panel — observed, never intercepted |
| **Turn navigation** | on | A “back to this turn's question” button on phones; keeps the right-hand turn index visible at desktop widths |
| **code-server** | on | Open code-server in-app or externally, pointed at the current session directory |
| **Quick commands** | on | Prompts or local commands beside the composer, one click to fill in or run |
| **Repository references** | on | Insert a reference to a repository checkout beside the composer; reads the workspace, never changes the session's working directory |
| **Session documents** | on | Read-only view of the documents this session produced; sub-agents and the sidebar conversation share one set |
| **Outline** | on | The session's headings in the sidebar, one click to jump |
| **Favourite models** | on | The most-used models at the top of the model menu; counting starts when the module is switched on |
| **Default right sidebar** | off | Expand the right sidebar the first time a session appears, and choose which page it opens |
| **Left sidebar** | off | Remember the width you dragged out; fall back to a minimal shell for the official session list when the sidebar cannot host it |
| **GWM workspaces** | on | Integrates with [`gwm`](https://github.com/yinhangfeng/gwm) to find local checkouts by `host/owner/repo` |
| **RPX (read-only)** | on | Marks directories that have an [`rpx`](https://github.com/yinhangfeng/rpx) config or registrations in the agent tree, and opens the rpx config page in the sidebar; read-only, never starts rpx or edits its data |
| **Idle restart** | off | Restart the host after it has been idle, so long runs do not hold resources |

Some sidebar features, including the file-tree tab and the RPX configuration page, depend on
[`dsh-better-sidebar`](https://www.npmjs.com/package/dsh-better-sidebar); installing it alongside Dev Kit is recommended.
Without it those sidebar entries stay hidden and the menus and other entry points work as usual.

## Task directories

DSH keeps “which directory am I working in” inside the workspace list. Task directories moves it to the row
under the composer: switch directory, switch branch, open the host terminal — all without leaving the
conversation. It only records checkouts you have already confirmed, so switching never clones twice.

<table>
<tr>
<td width="70%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/session-directories.png" alt="Task directories under the composer">
<p align="center"><sub>One row under the composer: directory, branch, terminal</sub></p>
</td>
</tr>
</table>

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

One “handoff” button under a message. It asks two things: the text (that message, editable) and where it goes
(a new session, or an existing one listed by workspace, with a search box). Two actions at the bottom: send now,
or save as a draft. The source session keeps no record.

<table>
<tr>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/session-handoff.png" alt="Handoff dialog on desktop">
<p align="center"><sub>Desktop: pick an existing session, send or save as draft</sub></p>
</td>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/mobile-handoff.png" alt="Handoff dialog on a phone">
<p align="center"><sub>Phone: the same dialog, the same two steps</sub></p>
</td>
</tr>
</table>

## Multi-node network

The gateway runs on one machine; others join with a `dsh-net://…` invite code. Once connected, the sidebar
lists sessions from other nodes in the same workspace — read them in place, or fork one to this machine and
carry on.

<table>
<tr>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/session-cross-node.png" alt="Sessions on another node">
<p align="center"><sub>Another machine's sessions sit in the sidebar; fork one when you need it</sub></p>
</td>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/settings-network.png" alt="Node network settings">
<p align="center"><sub>Gateway, invite codes and members are managed in settings</sub></p>
</td>
</tr>
</table>

## On a phone

A narrow screen is not a shrunken desktop: the sidebar becomes a drawer pulled out and put away by gesture,
and sessions still read and send.

<table>
<tr>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/mobile-sidebar.png" alt="Swipe right to open the sidebar">
<p align="center"><sub>Swipe right for the drawer, categories and counts inside</sub></p>
</td>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/main/packages/development/dsh-dev-kit/screenshots/mobile-session.png" alt="Session page on a phone">
<p align="center"><sub>Session body and the composer</sub></p>
</td>
</tr>
</table>

## Security and data

- The node network is off by default. While it is off nothing listens and nothing connects; switching it on
  starts the gateway listener (default `0.0.0.0:39871`, address and port configurable).
- Every node has an Ed25519 identity key and its `nodeId` is derived from the public key, so a node cannot
  impersonate another. First contact is remembered TOFU-style; a changed public key is refused until you trust
  it again manually.
- Traffic between machines is end-to-end encrypted: an Ed25519-signed X25519 handshake, then AES-256-GCM both
  ways. The gateway authenticates members and relays encrypted frames; it holds no peer session key and sees
  no plaintext.
- A fork copies session content to this machine; processes and files on the other machine do not follow.

## What it does not do

- It does not fork DSH or patch its source — only the public extension API
- It does not take over your editor or terminal, only moves the entry points closer
- It does not hide risky operations: deleting and overwriting still go through DSH's own permission model
- It does not guess model routing: with nothing on record in the session, the request is refused

## Documentation

- [docs/modules.md](docs/modules.md) — per-module switches, options, storage, routes and boundaries
- [Repository README](../../../README.en.md) — the whole repository (including `@vuact/dsh-preset-manager`),
  development and the preview instance
- 中文版: [README.md](README.md)

## License

MIT. See [LICENSE](../../../LICENSE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) in the repository.
