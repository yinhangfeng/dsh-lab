// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://host.test/"}
import * as React from 'react'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { CodeServerView, releaseCodeServerFrames } from '../../src/client/CodeServerView.tsx'

afterEach(() => {
  cleanup()
  releaseCodeServerFrames()
})
// An empty origin takes the page host and the configured port, the usual DevKit setup.
const config = { origin: '', port: 8080, basePath: '/' }
const view = (root: string | undefined = '/workspace/project') =>
  render(<CodeServerView sessionId="s1" root={root} pageOrigin={window.location.origin} config={config} />)

describe('code-server conversation View', () => {
  it('renders the checked workspace URL with the delegated clipboard policies', () => {
    const result = view()
    const frame = result.container.querySelector('iframe') as HTMLIFrameElement
    expect(frame.getAttribute('src')).toBe('https://host.test:8080/?folder=%2Fworkspace%2Fproject')
    expect(frame.getAttribute('allow')).toBe('fullscreen; clipboard-read; clipboard-write')
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(frame.getAttribute('sandbox')).not.toContain('top-navigation')
  })
  it('keeps one frame per Session so leaving the View does not boot code-server again', () => {
    const first = view()
    const original = first.container.querySelector('iframe')
    expect(original).not.toBeNull()
    first.unmount()
    // The frame parks off-document instead of unmounting; returning reuses the same element.
    const parked = document.querySelector('[data-dev-kit-code-server-vault] iframe')
    expect(parked).toBe(original)
    const second = view()
    expect(second.container.querySelector('iframe')).toBe(original)
    second.unmount()
    expect(document.querySelector('[data-dev-kit-code-server-vault] iframe')).toBe(original)
  })
  it('names why the workspace root is unavailable instead of rendering a frame', () => {
    const result = view('')
    expect(result.container.querySelector('iframe')).toBeNull()
    expect(result.getByRole('alert').textContent).toContain('session directory is unavailable')
  })
})
