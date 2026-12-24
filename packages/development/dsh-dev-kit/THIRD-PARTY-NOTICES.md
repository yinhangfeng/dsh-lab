# Third-party notices

## code-server favicon

Source: https://github.com/coder/code-server/blob/main/src/browser/media/favicon.svg
Retrieved 2026-11-21. The original path and viewBox are retained, with fill set to
currentColor for the Host theme. Used only to identify the code-server action.
Software licensing is not a claim of trademark permission or Coder endorsement.

The MIT License

Copyright (c) 2019 Coder Technologies Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## dsh-better-sidebar explorer

The Agent tree and directory-picker surfaces adapt the explorer from
`dsh-better-sidebar` 0.33.0. Its vendored source is under
[src/client/tree/upstream](<src/client/tree/upstream/>); local adapters and patches
are maintained by DevKit. The upstream copyright and permission notice follows.

MIT License

Copyright (c) 2026 dsh-external

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## DeepSeek Harness sidebar shell

Controlled adaptations in [SidebarRoot](<src/client/sidebar-shell/SidebarRoot.tsx>), [sidebar styles](<src/client/sidebar-shell/SidebarRoot.module.css>), [header controls](<src/client/sidebar-shell/HeaderLeadingControls.tsx>), [header styles](<src/client/sidebar-shell/HeaderLeadingControls.module.css>), [PanelIcon](<src/client/sidebar-shell/PanelIcon.tsx>), [panel pins](<src/client/sidebar-shell/panel-pins.ts>), [scroll handoff](<src/client/sidebar-shell/scroll-handoff.ts>) and shell copy in [client locales](<src/client/sidebar-shell/locales.ts>) derive from `@deepseek-ai/dsh-client-ui-sidebar@0.3.0-rc.1`.

Sync procedure and the list of intentional deltas: [docs/sidebar-shell-sync.md](docs/sidebar-shell-sync.md).

Upstream: [DeepSeek Harness, packages/client/ui-sidebar at 0.3.0-rc.1](<https://github.com/deepseek-ai/deepseek-harness/tree/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/client/ui-sidebar>). The current SDK baseline is `0.3.0-rc.5`; the nine upstream sidebar files used in this adaptation are byte-identical in the rc.1, rc.2, rc.3, rc.4 and rc.5 npm packages. Type-only original slot contracts are referenced through the original package's public client export; no original implementation component is imported.

Adaptations: independent locale namespace; no `process.env` build metadata in browser code; package-owned bare snapshot model instead of the non-baseline client-store value import; fixed BrowserViewsFrame with public extension seats and active-only scroller broker; original shell declarations and controls remain. Styles retain the native shell geometry, theme roles, platform treatment and reduced-motion rules, with comments and unused version-badge rules removed. **WorkspaceBrowser, SessionNodeItem, picker, search and workspace controllers are not vendored.**

The original sidebar license is retained in full:

```text
MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## clsx 2.1.1

The declared build dependency `clsx` is bundled into the browser closure. Its original license is retained in full:

```text
MIT License

Copyright (c) Luke Edwards <luke.edwards05@gmail.com> (lukeed.com)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## Other resources

The package icon and browser-view frame, broker, bare models and regressions are original work, covered by the package [MIT license](<LICENSE>). React, React DOM, primitives and ui-slots remain external shared baseline modules, not copied runtimes.
