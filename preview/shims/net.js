// The Worker's `node:net` is a stub: `connect` exists but never dials. Dev Kit
// also imports `BlockList`, which the stub lacks and which its STUN address
// check runs at module load — so it must be a real constructor here.
export { connect, isIP } from 'node:net'

function toBytes(address) {
  const parts = address.split('.')
  if (parts.length === 4) {
    const bytes = new Uint8Array(4)
    for (let index = 0; index < 4; index += 1) bytes[index] = Number(parts[index]) & 0xff
    return { bytes, family: 'ipv4' }
  }
  let text = address
  const zone = text.indexOf('%')
  if (zone !== -1) text = text.slice(0, zone)
  const halves = text.split('::')
  const head = halves[0] === '' ? [] : halves[0].split(':')
  const tail = halves.length > 1 && halves[1] !== '' ? halves[1].split(':') : []
  const fill = halves.length > 1 ? 8 - head.length - tail.length : 0
  const groups = [...head, ...Array.from({ length: Math.max(fill, 0) }, () => '0'), ...tail]
  const bytes = new Uint8Array(16)
  groups.forEach((group, index) => {
    const value = Number.parseInt(group === '' ? '0' : group, 16)
    bytes[index * 2] = (value >> 8) & 0xff
    bytes[index * 2 + 1] = value & 0xff
  })
  return { bytes, family: 'ipv6' }
}

/** Prefix matcher over IPv4/IPv6 literals; the subset Dev Kit's allow-list uses. */
export class BlockList {
  constructor() {
    this.rules = []
  }

  addSubnet(address, prefix, family = 'ipv4') {
    this.rules.push({ ...toBytes(address), prefix, family })
    return this
  }

  addAddress(address, family = 'ipv4') {
    const parsed = toBytes(address)
    this.rules.push({ ...parsed, prefix: parsed.family === 'ipv4' ? 32 : 128, family })
    return this
  }

  check(address, _family = 'ipv4') {
    const parsed = toBytes(address)
    return this.rules.some((rule) => {
      if (rule.family !== parsed.family) return false
      if (rule.family === 'ipv4') {
        const mask = rule.prefix === 0 ? 0 : (~0 << (32 - rule.prefix)) >>> 0
        const value =
          ((parsed.bytes[0] << 24) | (parsed.bytes[1] << 16) | (parsed.bytes[2] << 8) | parsed.bytes[3]) >>> 0
        const base = ((rule.bytes[0] << 24) | (rule.bytes[1] << 16) | (rule.bytes[2] << 8) | rule.bytes[3]) >>> 0
        return (value & mask) === (base & mask)
      }
      for (let bit = 0; bit < rule.prefix; bit += 1) {
        const mask = 0x80 >> (bit % 8)
        if ((parsed.bytes[Math.floor(bit / 8)] & mask) !== (rule.bytes[Math.floor(bit / 8)] & mask)) return false
      }
      return true
    })
  }
}
