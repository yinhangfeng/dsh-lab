import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('pins compact 28px success-token geometry without adding a layout row', () => {
  const styles = readFileSync(
    new URL('../src/client/organization/completion-button.module.css', import.meta.url),
    'utf8',
  )
  expect(styles).toContain('width: 28px')
  expect(styles).toContain('height: 28px')
  expect(styles).toContain('padding: 0')
  expect(styles).toContain('var(--dsw-alias-state-success-primary)')
  expect(styles).not.toMatch(/#[a-f\d]{3,8}\b|grid-template|margin|position:/iu)
})
