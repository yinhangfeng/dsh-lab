# Dev Kit

A remote-development plugin for [DSH (DeepSeek Harness)](https://github.com/deepseek-ai/deepseek-harness), built around working across several repositories from one browser tab. Seventeen modules, one switch each.

The main machine is a server, reached over the browser; the work moves between repositories all day; and some of it needs what only another machine has — a browser that is already logged in, a desktop to drive. Dev Kit is shaped by that routine:

- **Switch directories without leaving the conversation** — the row under the composer changes working directory and branch, and the sidebar carries a file tree aggregated from the agent's footprint
- **Long session lists stop being wallpaper** — sessions sit under categories, with who is running and who is waiting for you marked on each row
- **A task started on one machine continues on another** — join a few machines into a node network and read or fork the other machine's sessions from the sidebar
- **A phone is not a shrunken desktop** — the sidebar is a drawer pulled out by gesture, and sessions still read and send

Supports DSH `0.3.0-rc.1` … `0.4.0-rc.1`. MIT.

## Install

```bash
dsh plugin add @vuact/dsh-dev-kit
```

Then open **Settings → DevKit**: all seventeen modules are listed there, each with its own switch, applied on save.

For a first run, turn on three — **Task directories** (switch directory and branch), **Session organization**
(a categorized list), **Session handoff** (send one message to another session). The rest are on by default and
can be switched off one by one; turning a module off keeps the categories, assignments and settings you already saved.

<table>
<tr>
<td width="60%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/settings.png" alt="DevKit settings">
<p align="center"><sub>First stop after install: Settings → DevKit, seventeen modules on one screen</sub></p>
</td>
</tr>
</table>

To remove it:

```bash
dsh plugin remove @vuact/dsh-dev-kit
```

Prereleases live on `@next`. If a version published within the last 24 hours does not install, name it exactly —
pnpm holds fresh releases back for a day.

### Versions must match

The plugin declares `engines.dsh`. When the host release is outside that range, DSH reports an incompatibility
at startup and skips the plugin — it is never half-loaded or silently downgraded. npm splits the lines by dist-tag:

| dist-tag | Line | Supported DSH |
| --- | --- | --- |
| `latest` | `0.4.6` | `0.3.0-rc.1` … `0.4.0-rc.1` — use this |
| `next` | main's prerelease (now `0.4.7-next.x`) | Same; one ships with every push to main |
| `alpha` | `0.4.6-alpha.x` | Same, the previous prerelease round |

## Seventeen modules, one switch each

The “default” column is the state after install: only session organization, the node network, the default
right sidebar, the left sidebar and idle restart start off; everything else is ready to use.

| Module | Default | What it does |
| --- | --- | --- |
| **Task directories** | on | Three entry points (the row under the composer is on by default; the session header and the session “More” menu can be enabled) switch working directory and branch, and open the host terminal in the new directory; the sidebar carries a file tree aggregated from the agent's footprint |
| **Session organization** | off | Categories and manual assignment, or let an auxiliary model title and categorize new activity; every row also carries a task state (running / waiting for approval / finished unseen / needs confirmation) |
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

The sidebar's file-tree tab depends on [`dsh-better-sidebar`](https://www.npmjs.com/package/dsh-better-sidebar);
without it the tab does not appear and the menus and other entry points work as usual.

## Sessions and directories

DSH keeps “which directory am I working in” inside the workspace list. Task directories moves it to the row
under the composer: switch directory, switch branch, open the host terminal — all without leaving the
conversation. It only records checkouts you have already confirmed, so switching never clones twice.

<table>
<tr>
<td width="70%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/session-directories.png" alt="Task directories under the composer">
<p align="center"><sub>One row under the composer: directory, branch, terminal</sub></p>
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
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/session-handoff.png" alt="Handoff dialog on desktop">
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
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/node-network.png" alt="Sessions on another node">
<p align="center"><sub>Another machine's sessions sit in the sidebar; fork one when you need it</sub></p>
</td>
<td width="50%">
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/node-network-settings.png" alt="Node network settings">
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
<img src="https://raw.githubusercontent.com/yinhangfeng/dsh-lab/assets/dev-kit/mobile-session.png" alt="Session page on a phone">
<p align="center"><sub>Session body and the composer</sub></p>
</td>
</tr>
</table>

## RPX service entry

[`rpx`](https://github.com/yinhangfeng/rpx) is a local development reverse proxy and service daemon: it routes
domains like `app.localhost` to local dev processes, starts them on demand and lets them sleep when idle. Project
config lives in `rpx.config.yaml` (`rpx.config.ts` still works).

With the RPX module on, the agent directory tree marks every directory that has registered rpx services or holds
an `rpx.config.ts` with a blue **RPX** badge — hover to see how many services are registered there. Clicking the
badge opens the RPX tab in the right sidebar, which embeds rpx's own config page: service state, start/stop and
settings are all handled there, and the path at the top switches to another project.

DevKit only does read-only discovery: it reads the registry and config paths under `~/.stacks/rpx` (change the
state directory in **Settings → DevKit → RPX**), never imports a config, never runs `rpx` and never writes a
registration. The rpx management page has no login, so use it on trusted networks only.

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
- [Repository README](../../README.en.md) — the whole repository (including `@vuact/dsh-preset-manager`),
  development and the preview instance
- 中文版: [README.md](README.md)