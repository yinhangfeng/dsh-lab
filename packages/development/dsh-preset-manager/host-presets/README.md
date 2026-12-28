# Host preset snapshots

Verbatim copies of the preset declarations the Host ships in
`@deepseek-ai/dsh-web-app/presets/`. Each generation directory holds the `standard` and `ptc`
patches of one Host release line:

| Directory | Host release | Source |
| --- | --- | --- |
| `0.3/` | `0.3.0-rc.5` | `node_modules/@deepseek-ai/dsh-web-app/presets/` |
| `0.4/` | `0.4.0-rc.1` | `node_modules/@deepseek-ai/dsh-web-app/presets/` |

`src/host-rows.generated.ts` is generated from these files — never edit it by hand:

```sh
pnpm gen:host-rows          # rewrite the table
pnpm gen:host-rows --check  # fail when a snapshot changed without regenerating
```

## Why copies

A repository preset only replaces the prompt and the skill source; everything else it mounts has to
be the list the Host's own 标准模式 / PTC 模式 mounts, or the two presets diverge in what the agent
can do. Keeping the declarations here makes a Host release that adds, drops or renames a row show up
as a diff — `@deepseek-ai/dsh-workflow-ptc` and `@deepseek-ai/dsh-tool-workflow` disappearing in 0.4
is exactly the kind of change that used to break imports with a `never started` activation error.

## What the generator resolves

- **Platform pair.** The Host declares the terminal as `tool-bash` plus `tool-pwsh` disabled by the
  complementary `process.platform` expression; the table keeps one row that names `win32Name` on
  Windows.
- **Profile flag.** `plugin-manager/tools` is disabled outside a profile. A preset is always mounted
  in one, so the row stays enabled.
- **Host-owned skill roots.** `customSkillDirs` / `roots` point inside the Host's own preset package;
  the plugin materializes the repository's skills instead, so those keys are dropped.
- **Persona and repository skills.** The plugin's own `preset-persona` and provider rows replace the
  Host's `persona` row, which is why it is not part of the table.

Anything else the generator cannot map — an unknown package, an unknown `!!js` expression, a changed
platform pair — fails the generation instead of guessing.