# CLI protocol baseline

## Doubao

Official installation guide: https://lf-flow-web-cdn.doubao.com/obj/flow-doubao/doubao_cli/doubao-cli-installation-guide/internal/doubao-cli-installation-guide.md

Qualified CLI help: `doubao -C <directory> -p <prompt> --permission-mode <mode> --model <model> --effort <effort>`.

`-C` is a native option and must precede the first business argument. From CLI
**2.37.2** onward a trailing `-C` is rejected outright with
`invalid_arguments: 无法识别参数 -C` and exit 2, while `--permission-mode`,
`--model` and `--effort` are still accepted after `-p`. The adapter therefore
emits `-C` before `-p`; the qualified 2.31.4 shape that put `-C` last is no
longer valid.

A live minimal task on Linux with native CLI **2.31.4** returned exit 0; a JSON `{type: session, session_id: ...}` record preceded the final text. Installed distribution code confirms session metadata is emitted on **stderr**, while only the final successful answer is emitted on **stdout**. The adapter uses exactly this public text-mode contract; source inspection was diagnostic only, and no native/private business code was copied.

The installation does contain internal JSON/stream-JSON handling, but the public command help does not expose a supported output-format flag. Therefore this implementation intentionally does not pass guessed `--headless`, `--output-format`, or undocumented protocol parameters.

Qualify upgrades with a stdout/stderr-separated smoke test before expanding the compatibility range. A nonzero exit is authoritative failure; the current public text contract cannot safely classify every native error into detailed product categories. Safe runtime diagnostics disclose category/exit status only; startup/cleanup messages use fixed safe summaries, with native observation errors retained only as internal causes. Stdout malformed/truncated UTF-8 fails as protocol error, never a replacement-character success. Stderr EOF completes an otherwise valid session JSON frame without a trailing newline, independently of stdout EOF.

## Genius Code

Qualified CLI: **Genius Code 1.7.15** (`@genius-ai/code`), a Claude-Code-compatible
coding agent. Its `--help` exposes the Claude Code flag surface, including
`-p/--print`, `--output-format text|json|stream-json`, `--permission-mode`,
`--resume`, `--json-schema`, `--add-dir`, and `--setting-sources`.

Qualified one-shot invocation:

```sh
genius -p <prompt> --output-format json --permission-mode <mode> --setting-sources <layers> [--model <id>]
```

### Output contract

`--output-format json` writes exactly one JSON object to stdout and nothing else
(5/5 runs, one line, trailing newline). Relevant fields: `type: "result"`,
`subtype`, `is_error`, `result` (final assistant text), `stop_reason`,
`session_id`, `num_turns`, `permission_denials`, `usage`, `modelUsage`.

`--output-format stream-json` is available but requires `--verbose`
(`Error: When using --print, --output-format=stream-json requires --verbose`).
The adapter does not use it: the one-shot seam needs only the final text.

### Success predicate

`exit 0` alone is **not** success. Measured shapes:

| Situation | exit | `subtype` | `is_error` | `permission_denials` |
| --- | --- | --- | --- | --- |
| Normal completion | 0 | `success` | `false` | `[]` |
| Invalid `--model` | 1 | `success` | `true` | `[]` |
| Tool denied by settings | **0** | `success` | **`false`** | **non-empty** |

A run is successful only when all hold: exit code `0`, `is_error` not true,
`permission_denials` empty, and `result` non-empty. The third row is the reason
the decoder exists; a wrapper trusting the exit code would report "I could not
do it" as a delivered answer.

### Permissions

`-p` has no approval round-trip: a tool needing authorization is denied natively
and the turn continues. The adapter never supplies an answer and never escalates
permission. `permissionMode` is a deployment choice fixed per run.

Measured mode semantics on 1.7.15 (each mode run with project settings
`permissions.allow: []`, `defaultMode: default`):

| `--permission-mode` | `Write` | `Bash` | Denials recorded |
| --- | --- | --- | --- |
| `default` | refused | refused | yes |
| `plan` | refused | refused | yes |
| `acceptEdits` | **ran** | **ran** | none |
| `bypassPermissions` | **ran** | **ran** | none |

`acceptEdits` additionally wrote outside the workspace and deleted a file via
`Bash`. The explicit `--permission-mode` flag overrides the settings allow-list,
so `acceptEdits` is effectively equivalent to `bypassPermissions` on this CLI —
**not** the edit-only middle ground its name suggests. The provider therefore
defaults to `default`, and the release gate pins that default.

`--setting-sources` selects which settings layers the child reads. The provider
defaults to `project` alone, because a machine whose user settings carry
`permissions.allow: ["*"]` has no effective permission semantics; inheriting them
would silently void `permissionMode`.

### stdin

`-p` reads stdin even though the prompt is a positional argument. An open pipe
yields a 3 s warning before proceeding. The adapter spawns with
`stdin: 'ignore'`, which also removes any interactive channel.

### ACP is not used

`genius acp serve` exists (hidden from `--help`) and speaks ACP JSON-RPC over
stdio. It was measured and **rejected** for this provider:

- Under identical project settings (`permissions.allow: []`,
  `defaultMode: default`), ACP ran every tool anyway: `Write` and `Bash` both
  executed and `session/request_permission` never fired, across four
  `clientCapabilities` variants. `-p` enforced the same settings correctly.
- `defaultMode: plan` was likewise not honoured by ACP.
- ACP ignores the root `--model` flag; only
  `session/set_config_option{configId:"model"}` takes effect, while
  `session/set_model` returns `-32601`.
- A warm ACP process saved only ~1–2 s per run over a fresh `-p` process
  (`session/new` itself costs ~1.5 s), which does not justify losing permission
  enforcement.

`session/cancel` and stdin-EOF shutdown do work under ACP, and `session/set_mode`
does take effect; those are the only advantages observed.

### Other measured facts

- `-p` reads `AGENTS.md` from cwd and does not read `CLAUDE.md`.
- `--model` takes effect in `-p` mode (`modelUsage` confirms the switch); an
  invalid value fails with exit 1 and `is_error: true`.
- Two concurrent `-p` runs in separate workspaces completed independently.
- `--no-session-persistence` is accepted.
- `--json-schema` produces a `structured_output` field but leaves `result`
  empty and reports `stop_reason: "tool_use"`; the provider does not use it.

Qualify upgrades with the opted-in smoke test before widening the compatibility
range. Stdout malformed/truncated UTF-8 fails as a protocol error, never a
replacement-character success.
