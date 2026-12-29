/**
 * Preview-only runtime adaptations applied after the VFS image is packed.
 *
 * The browser preview executes the same Host packages as a Node install inside
 * a Web Worker. Three seams differ from a real Host and would otherwise keep
 * Dev Kit's showcase modules from working on the static page:
 *
 * 1. Worker fetch does not inherit the preview page's base path or the tunnel
 *    transport, so the Dev Kit client's same-origin `/dev-kit/...` requests
 *    404 against GitHub Pages. The client bundle gets a scoped `window.fetch`
 *    bridge that rewrites those requests onto `__DSH_TRANSPORT__.fetch`.
 * 2. The Worker host has no authentication provider session, so its web-server
 *    routes reject browser requests with 401. The preview is a single-user
 *    simulated host, so trusted requests are admitted as the owner peer.
 * 3. The Worker's `node:http` server exchange passes fetch-like request and
 *    response objects without methods Node route handlers call (`setHeader`,
 *    `once`, `removeListener`, ...). The web-server dispatcher gets a small
 *    compatibility layer before invoking those handlers.
 *
 * It also works around the Worker `Buffer` polyfill lacking `base64url`, which
 * session organization record keys and network identities rely on.
 */

const DEV_KIT_CLIENT_FETCH_BRIDGE = `(() => {
  const transport = globalThis.__DSH_TRANSPORT__;
  if (!transport || typeof transport.fetch !== "function" || window.__dshDevKitPreviewFetch) return;
  const nativeFetch = window.fetch.bind(window);
  const base = new URL(document.baseURI);
  const basePath = base.pathname.replace(/\\/$/, "");
  const hostRoutePrefix = \`\${basePath}/dev-kit/\`;
  window.fetch = function (input, init) {
    let url;
    try {
      const raw = typeof input === "string" || input instanceof URL ? String(input) : input.url;
      url = new URL(raw, document.baseURI);
    } catch {
      return nativeFetch(input, init);
    }
    if (url.origin === location.origin && url.pathname.startsWith(hostRoutePrefix)) {
      const routed = new URL(url.href);
      routed.pathname = url.pathname.slice(basePath.length);
      return transport.fetch(routed.href, init);
    }
    return nativeFetch(input, init);
  };
  window.__dshDevKitPreviewFetch = true;
})();
`

const BUFFER_BASE64URL_SHIM = `// Preview Worker Buffer polyfill lacks base64url; Dev Kit record keys and network
// identities use it with both Buffer.from(value, "base64url") and toString("base64url").
if (typeof Buffer !== "undefined" && Buffer.prototype && !Buffer.prototype.__dshPreviewBase64Url) {
  const originalToString = Buffer.prototype.toString;
  Buffer.prototype.toString = function (encoding, start, end) {
    if (typeof encoding === "string" && encoding.toLowerCase() === "base64url") {
      return originalToString.call(this, "base64", start, end).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/g, "");
    }
    return originalToString.call(this, encoding, start, end);
  };
  const originalFrom = Buffer.from;
  Buffer.from = function (value, encoding) {
    if (typeof encoding === "string" && encoding.toLowerCase() === "base64url" && typeof value === "string") {
      let text = value.replace(/-/g, "+").replace(/_/g, "/");
      while (text.length % 4 !== 0) text += "=";
      return originalFrom.call(Buffer, text, "base64");
    }
    return originalFrom.apply(Buffer, arguments);
  };
  Object.defineProperty(Buffer.prototype, "__dshPreviewBase64Url", { value: true });
}
`

const WEB_SERVER_COMPAT = `\
// Preview worker: bridge node:http-ish request/response objects for handlers written
				// against Node's ServerResponse/IncomingMessage methods.
				if (typeof req.once !== "function") {
					const noop = () => req;
					for (const method of ["on", "once", "off", "removeListener", "addListener"]) if (typeof req[method] !== "function") req[method] = noop;
				}
				if (typeof res.removeListener !== "function" && typeof res.off === "function") res.removeListener = res.off.bind(res);
				if (typeof res.addListener !== "function" && typeof res.on === "function") res.addListener = res.on.bind(res);
				if (typeof res.setHeader !== "function") {
					const pending = {};
					res.setHeader = (name, value) => { pending[String(name).toLowerCase()] = String(value); return res; };
					const originalWriteHead = res.writeHead.bind(res);
					res.writeHead = (status, headers) => {
						const merged = { ...pending };
						if (headers !== undefined) for (const [key, value] of Object.entries(headers)) merged[String(key).toLowerCase()] = String(value);
						for (const key of Object.keys(pending)) delete pending[key];
						return originalWriteHead(status, merged);
					};
					if (typeof res.removeHeader !== "function") res.removeHeader = (name) => { delete pending[String(name).toLowerCase()]; };
				}
				`

function patchFile(files, path, description, patch) {
  const previous = files[path]
  if (previous === undefined) throw new Error(`adapt-image: image is missing ${path}`)
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const source = decoder.decode(previous)
  const next = patch(source)
  if (next === source) throw new Error(`adapt-image: ${description} did not match ${path}`)
  files[path] = encoder.encode(next)
}

/**
 * Mutate packed image files in place for the browser preview runtimes.
 * @param {Record<string, Uint8Array>} files - final lowered image entries from the packer
 * @param {{ packageName: string }} options - Dev Kit package name used inside the image
 * @returns {boolean} whether any file changed
 */
export function adaptRuntimeImage(files, { packageName }) {
  patchFile(files, `node_modules/${packageName}/lib/index.js`, 'Buffer base64url shim', (source) => {
    const strict = '"use strict";'
    if (!source.startsWith(strict)) return source
    return `${strict}\n${BUFFER_BASE64URL_SHIM}${source.slice(strict.length)}`
  })

  patchFile(files, `node_modules/${packageName}/lib/client.js`, 'client fetch bridge', (source) => {
    if (source.includes('__dshDevKitPreviewFetch')) return source
    return `${DEV_KIT_CLIENT_FETCH_BRIDGE}${source}`
  })

  patchFile(
    files,
    'node_modules/@deepseek-ai/dsh-client-connection/lib/index.js',
    'preview route authorization',
    (source) => {
      const anonymous = 'if (policy === "anonymous") return { kind: "allow" };'
      const admit = 'return this.authentication.authenticate(request);'
      if (!source.includes(anonymous) || !source.includes(admit)) return source
      return source
        .replace(
          anonymous,
          `${anonymous}\n\t\t\t// Preview worker host is a single-user simulated host: use its owner peer.\n\t\t\tif (policy === "required") return { kind: "allow", peer: this.browserPeer };`,
        )
        .replace(
          admit,
          '// Preview worker host is a single-user simulated host: admit trusted requests as its owner peer.\n\t\treturn { peer: this.browserPeer };',
        )
    },
  )

  patchFile(
    files,
    'node_modules/@deepseek-ai/dsh-host-webserver/lib/index.js',
    'node:http route compatibility',
    (source) => {
      const branch = 'if ("resource" in responder)'
      if (source.split(branch).length - 1 !== 1) return source
      return source.replace(branch, `${WEB_SERVER_COMPAT}${branch}`)
    },
  )

  return true
}
