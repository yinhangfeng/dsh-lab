// `node:v8` structured-clone frames cannot exist in the Worker: the encoding
// only has to survive a round trip through the same process, so JSON carries
// the plain values Dev Kit frames actually hold.
export function serialize(value) {
  return new TextEncoder().encode(JSON.stringify(value))
}

export function deserialize(bytes) {
  return JSON.parse(new TextDecoder().decode(bytes))
}
