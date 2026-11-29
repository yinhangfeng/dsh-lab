# Architecture and upstream baseline

## Source contract

Reference checkout: https://github.com/deepseek-ai/deepseek-harness at `e8f7b93a344964de3dca1ace9e72b6e4d6de87cb` (upstream 0.2.2-rc.2). Workspace build and dependency resolution use published `@deepseek-ai/dsh-*` **0.2.2-rc.5**; each bundle declares the compatibility range `^0.2.2-rc.1`, which covers both qualified Host releases (rc.1 and rc.5) instead of pinning one. The checked public type declarations confirm the shared provider contract is usable on rc.5. No claim is made for rc.2–rc.4 or future releases.

Dev Kit has its own explicitly checked Host contract: `0.2.2-rc.1 || 0.2.2-rc.5`, and shares
the workspace rc.5 compiler baseline. Installed-peer identity, real Loader/service/HTTP
activation and clean unload are checked independently. The union does not qualify rc.2–rc.4 or
future versions. Dev Kit uses catalog v3 on rc.5 without guessing teammate roles from names. See
[Dev Kit rc.5 verification](dev-kit-rc5-validation.md) for actual installation/UI evidence.

Consult these upstream files for lifecycle changes:

- `packages/subagent/subagent-codex/src/index.ts` — Cordis config and provider registration.
- `packages/subagent/subagent-codex/src/run.ts` — publication, result settlement, cleanup.
- `packages/subagent/subagent-claude-code/src/index.ts` — external Agent SDK analogue.
- `packages/subagent/subagent/src/types.ts` — exact provider/start/run/result types.
- `packages/subagent/subagent/src/out-of-process.ts` — no-capabilities contract and idempotent process handle.
- `packages/subprocess/subprocess/src/types.ts` — managed process-range owner.

## Package boundary

The protocol library is a reusable private package, independent of Cordis. The provider owns DSH registration and maps CLI lifetime to a one-shot SubagentRun. The build inlines the private library into the release bundle and leaves DSH service packages external. The stateful official delegation tool is an exact host peer, not a second installed dependency; the stateless duplicate-install-safe brand helper remains a dependency. Directory and packed-layout qualification uses the installed DSH runtime resolution, with realpath importer identity for external links. The root is private; future applications go into `apps/*`, new capabilities into `packages/<domain>/<package>`.

## Native execution

`start` validates text/cwd, resolves the CLI in the same execution world, allocates a subprocess with no shell and disconnected stdin, and waits for the public native session envelope on stderr. Publication transfers ownership to DSH. Runtime failures settle as safe error results. Success requires process exit 0 plus a nonempty final stdout text. Every run has independent buffers, abort wiring, deadline, and idempotent teardown. The monotonic startup and execution budgets begin before executable resolution; a late resolver cannot spawn work after cancellation. Stdout is fatal UTF-8, stderr has an independent EOF framing barrier (including no-newline metadata), and native direct exit remains separate from whole-range exit proof. Teardown releases caller-owned pipe endpoints even when range observation fails, retains error observers through asynchronous close, reports only safe cleanup messages, and preserves startup plus cleanup failure facts. Publication admits framing/EOF callbacks already queued in its I/O turn; terminal acceptance checks elapsed execution time even if a timer callback was delayed.

Unlike Codex, Doubao's public `-p` protocol offers no explicit app-server thread/turn channel. The plugin does not pretend that terminal output is structured tool activity, cannot resume one-shot tasks, and does not expose unsupported options. It preserves CLI-native permissions. Raw stderr remains private and bounded; it is never printed to the parent.

## Safety and cancellation

The DSH subprocess seam scrubs ambient credentials and DSH identity before applying explicit environment entries. The adapter never reads login keys, alters the login service, or injects a permission answer. `always_allow` is an explicit deployment owner choice, never inferred from a prompt or failure.

The managed process range and the separate shared Doubao service are different owners. Cancellation can prove local CLI-range exit, but remote task shutdown must be qualified against the public CLI behavior. Document that limitation even when the local smoke test succeeds.

## Genius Code provider (2026-11-16)

`packages/subagent/subagent-genius` follows the same package boundary as the
Doubao provider: a private, non-published protocol decoder
(`packages/shared/genius-cli-protocol`) is inlined into the bundle at build time,
DSH service peers stay external at the declared `^0.2.2-rc.1` range, and the stateful
official delegation tool is an exact host peer rather than a second installed
dependency.

It is a one-shot external backend: `NO_START_CAPABILITIES`,
`inheritsParentContext: false`, a provider-minted run id, a never-rejecting
result, and idempotent teardown. It registers provider `genius` and, through the
shipped `@deepseek-ai/dsh-tool-subagent`, the model-facing `subagent_genius` tool.

Unlike the Doubao adapter, the terminal outcome is decided from a structured
stdout object rather than a session envelope on stderr, and a successful process
exit is explicitly insufficient: the decoder requires exit 0, `is_error` false,
an empty `permission_denials` array, and non-empty `result` text. See
`docs/cli-protocol.md` for the measured contract and the ACP rejection rationale.
