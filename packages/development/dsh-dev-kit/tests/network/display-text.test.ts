import { describe, expect, it } from 'vitest'
import { sanitizeDisplayText, validDisplayName } from '../../src/network/display-text.js'

describe('sanitizeDisplayText', () => {
  it('returns the fallback for non-strings and for text that cleans away to nothing', () => {
    expect(sanitizeDisplayText(undefined, 10, 'node')).toBe('node')
    expect(sanitizeDisplayText(42, 10, 'node')).toBe('node')
    expect(sanitizeDisplayText(' \u0000\u001b[31m\u202e ', 10, 'node')).toBe('node')
  })

  it('strips ANSI escapes, control characters, bidi overrides and zero-width marks', () => {
    expect(sanitizeDisplayText('\u001b[31mred\u001b[0m', 40)).toBe('red')
    expect(sanitizeDisplayText('a\u0007b\u007f c\u202eD\u2066e\u200bf', 40)).toBe('a b c D e f')
  })

  it('collapses whitespace and trims', () => {
    expect(sanitizeDisplayText('  MacBook\t\tPro \n node  ', 40)).toBe('MacBook Pro node')
  })

  it('bounds long text with an ellipsis and keeps the byte budget honest', () => {
    expect(sanitizeDisplayText('abcdefghij', 5)).toBe('abcd…')
    expect(sanitizeDisplayText('abcdefghij', 5)).toHaveLength(5)
    expect(sanitizeDisplayText('abcdefghij', 1)).toBe('a')
    expect(sanitizeDisplayText('abcde', 5)).toBe('abcde')
  })
})

describe('validDisplayName', () => {
  it('accepts single-line trimmed names', () => {
    expect(validDisplayName('workstation wsl')).toBe(true)
    expect(validDisplayName('MacBook Pro')).toBe(true)
  })

  it('rejects empty, padded, non-string and control-bearing names', () => {
    expect(validDisplayName('')).toBe(false)
    expect(validDisplayName(' node ')).toBe(false)
    expect(validDisplayName(7)).toBe(false)
    expect(validDisplayName(null)).toBe(false)
    expect(validDisplayName('bad\nname')).toBe(false)
    expect(validDisplayName('bidi\u202ename')).toBe(false)
    expect(validDisplayName('nul\u0000name')).toBe(false)
  })
})
