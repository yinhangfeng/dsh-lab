# Browser preview

A static build of the DeepSeek Harness web client with **Dev Kit packed into its
image**, published to GitHub Pages. It runs the whole Host tree inside a Web
Worker — no server, no process, no file system: the page loads a `tar.gz` image
into an in-memory VFS and boots Cordis on top of it.

Static page: <https://deepseek-harness.github.io/deepseek-harness/> is the docs
site, not a preview. This directory is what produces a preview of our own.

## What it can and cannot do

The browser host re-implements Node from scratch, so a plugin only works as far
as its Node surface is emulated:

| Dev Kit surface | In the browser |
| --- | --- |
| Sidebar shell, sessions, workspaces UI | works |
| Editor, file tree, preview tabs | works (in-memory VFS) |
| Terminal, code-server | **no** — `child_process` has a coreutils subset, no `node-pty` |
| Node network (UDP/STUN/LAN discovery, relay) | **no** — `node:dgram` is a throwing shim, `net.connect` is a stub |
| Bundled `gwm` skill | **no** — the package is not in the image |

So: good enough to look at the UI and click through panels, not a substitute for
a real Host.

## Layout

```
preview/
  pack-image.mjs   # builds the image: staging, shims, weak deps, home patch
  shims/           # node:dgram, node:v8, node:net stand-ins
```

`pack-image.mjs` never edits the plugin. It copies the package to a staging
directory and adapts the copy:

1. **Builtin imports** — `node:dgram`, `node:v8`, `node:net` are rewritten to
   `preview/shims/*`. The Worker has no UDP stack, no `v8` codec and a `net`
   stub without `BlockList`; without this the plugin row fails to import and
   never activates.
2. **Weak dependencies** — `@vuact/gwm` is resolved through
   `createRequire().resolve()` inside `try/catch` (missing only hides the bundled
   gwm skill), `@deepseek-ai/dsh-exec-host` is an optional peer. The packer walks
   `dependencies`/`peerDependencies`, not call sites, so both are dropped from the
   staged manifest.
3. **Page libraries** — `react`, `react-dom`, `dsh-client-ui-primitives` and
   `dsh-client-ui-slots` reach the page from the harness shell itself, so the
   staged plugin manifest must not claim its own copies of them.
4. **Home patch** — disables `ui-sidebar`, whose `sidebar.panellist` seat Dev
   Kit's shell claims, then inserts Dev Kit under entry id `dev-kit`. The entry id
   is also the Host settings namespace the client reads (`configForms.get('dev-kit')`);
   using any other id (such as `dsh-dev-kit`) leaves the DevKit settings page stuck
   at "Settings are loading or read-only."

The page uses the harness's own `apps/web/src/preview.ts` unchanged. An earlier
revision replaced it with an entry that pre-registered `dsh-client-ui-slots` and
`dsh-client-ui-primitives` in the client module table, from when the image did
not ship them. The image does ship them now, so the seeded rows and the boot
graph's own rows both registered the same package and the page died with
`duplicate factory registration for "@deepseek-ai/dsh-client-ui-slots"`. Keep
the stock entry: anything the page pre-registers must be absent from the image.

## Run it locally

```bash
# in the harness checkout (Node 24, pnpm 11)
pnpm install
pnpm build
pnpm --dir apps/web exec vite build
node <dsh-lab>/preview/pack-image.mjs --harness .
cp apps/web/dist/preview.html apps/web/dist/index.html
npx serve apps/web/dist        # or any static server
```

`vite build` empties `dist/`, so it must run before `pack-image.mjs`. Re-running
`pnpm build:preview` overwrites `index.html` with the stock shell — that is why
the copy step is explicit here.

## Deploy

`.github/workflows/preview-pages.yml` does the same on every push that touches
this directory: checkout the harness at a pinned tag, build with `--base=${{ pages.base_path }}/`, pack, then publish `dist/` as the
Pages artifact.

Pages serves the site from a subpath (`/<repo>/`), which the build handles; the
image and fixture URLs in the page are relative, so they follow the base.