// The browser host has no UDP stack, and Dev Kit only opens a dgram socket to
// probe STUN candidates. A throwing shim keeps the module graph loadable so the
// rest of the plugin activates; the network panel reports itself unavailable.
export function createSocket() {
  throw new Error('dsh preview: node:dgram (UDP) is unavailable in the browser host')
}
