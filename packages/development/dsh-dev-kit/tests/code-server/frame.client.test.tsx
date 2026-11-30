// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodeServerFrame, type CodeServerFrameProps } from '../../src/client/CodeServerFrame.tsx'
import { COPY, KIND, SANDBOX } from '../../src/client/code-server-model.ts'

afterEach(cleanup)
function props(params: unknown = { root: '/workspace/project', mode: 'sidebar' }): CodeServerFrameProps {
  return {
    tab: { signal: new AbortController().signal, kind: KIND, visible: true, navigation: { params } },
    current: true,
    disposed: false,
    config: {},
    pageOrigin: 'https://host.test:3090',
    language: 'en',
  }
}
const frame = (): HTMLIFrameElement => screen.getByTitle('code-server') as HTMLIFrameElement

describe('typed code-server Client iframe DOM', () => {
  it('rebuilds checked folder URLs, retains isolation, and fills the owned body', () => {
    const data = props()
    render(<CodeServerFrame {...data} />)
    expect(frame().getAttribute('src')).toBe('https://host.test:8080/?folder=%2Fworkspace%2Fproject')
    expect(frame().getAttribute('sandbox')).toBe(SANDBOX)
    expect(frame().getAttribute('sandbox')).not.toContain('top-navigation')
    expect(frame().getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(frame().hasAttribute('allowfullscreen')).toBe(true)
    // Same host, different port: the frame is cross-origin, so both clipboard policies have
    // to be delegated explicitly or the embedded editor cannot paste.
    expect(frame().getAttribute('allow')).toBe('fullscreen; clipboard-read; clipboard-write')
    expect(frame().style.width).toBe('100%')
    expect(frame().style.height).toBe('100%')
    expect(Number.parseFloat(frame().style.minHeight)).toBe(0)
    expect(Number.parseFloat(frame().style.minWidth)).toBe(0)
    expect(Number.parseFloat(frame().style.borderWidth)).toBe(0)
  })
  it('opens a guide without params in its own workspace and freezes that root until unmount', () => {
    const data = props()
    data.tab.navigation.params = undefined
    const view = render(
      <React.StrictMode>
        <CodeServerFrame {...data} defaultRoot="/workspace/a" />
      </React.StrictMode>,
    )
    const original = frame()
    expect(frame().getAttribute('src')).toBe('https://host.test:8080/?folder=%2Fworkspace%2Fa')
    view.rerender(
      <React.StrictMode>
        <CodeServerFrame {...data} defaultRoot="/workspace/b" />
      </React.StrictMode>,
    )
    expect(frame()).toBe(original)
    expect(frame().getAttribute('src')).toContain('folder=%2Fworkspace%2Fa')
  })
  it('waits for a valid workspace, never defaults to another folder and preserves explicit navigation', () => {
    const data = props()
    data.tab.navigation.params = undefined
    const view = render(<CodeServerFrame {...data} />)
    expect(screen.queryByTitle('code-server')).toBeNull()
    expect(screen.getByRole('alert').textContent).toBe(COPY.en['directory-unavailable'])
    view.rerender(<CodeServerFrame {...data} defaultRoot="relative" />)
    expect(screen.queryByTitle('code-server')).toBeNull()
    view.rerender(<CodeServerFrame {...data} defaultRoot="/workspace/project" />)
    expect(frame().getAttribute('src')).toContain('folder=%2Fworkspace%2Fproject')
    view.rerender(<CodeServerFrame {...props({ root: '/chosen', mode: 'sidebar' })} defaultRoot="/workspace/other" />)
    expect(frame().getAttribute('src')).toContain('folder=%2Fchosen')
    view.rerender(<CodeServerFrame {...props({})} defaultRoot="/workspace/other" />)
    expect(screen.queryByTitle('code-server')).toBeNull()
    expect(screen.getByRole('alert').textContent).toBe(COPY.en['invalid-navigation'])
  })
  it('switches only its selected folder, rejecting invalid roots and keeping navigation validation', () => {
    const data = props()
    const view = render(<CodeServerFrame {...data} />)
    const original = frame()
    view.rerender(<CodeServerFrame {...data} selectedRoot="/workspace/next" />)
    expect(frame()).not.toBe(original)
    expect(frame().getAttribute('src')).toContain('folder=%2Fworkspace%2Fnext')
    view.rerender(<CodeServerFrame {...data} selectedRoot="javascript:alert(1)" />)
    expect(screen.queryByTitle('code-server')).toBeNull()
    expect(screen.getByRole('alert').textContent).toBe(COPY.en['invalid-folder'])
    view.rerender(<CodeServerFrame {...props({})} selectedRoot="/workspace/next" />)
    expect(screen.queryByTitle('code-server')).toBeNull()
    expect(screen.getByRole('alert').textContent).toBe(COPY.en['invalid-navigation'])
  })
  it('reacts to settings on rerender without reusing a persisted navigation URL', () => {
    const data = props()
    const view = render(<CodeServerFrame {...data} />)
    view.rerender(<CodeServerFrame {...data} config={{ basePath: '/reverse/code' }} />)
    expect(frame().getAttribute('src')).toBe('https://host.test:8080/reverse/code/?folder=%2Fworkspace%2Fproject')
    view.rerender(<CodeServerFrame {...data} config={{ origin: 'https://host.test:9990', basePath: '/tools/code/' }} />)
    expect(frame().getAttribute('src')).toBe('https://host.test:9990/tools/code/?folder=%2Fworkspace%2Fproject')
  })
  it('retains the hidden browsing context and observes the exact tab lifetime', () => {
    const data = props(),
      abort = new AbortController()
    data.tab.signal = abort.signal
    const view = render(<CodeServerFrame {...data} />)
    const original = frame()
    view.rerender(<CodeServerFrame {...data} tab={{ ...data.tab, visible: false }} />)
    expect(frame()).toBe(original)
    expect(frame().hidden).toBe(true)
    expect(frame().style.display).toBe('none')
    view.rerender(<CodeServerFrame {...data} />)
    expect(frame()).toBe(original)
    expect(frame().hidden).toBe(false)
    act(() => abort.abort())
    expect(screen.queryByTitle('code-server')).toBeNull()
    expect(screen.getByRole('alert').textContent).toBe(COPY.en.cancelled)
  })
  it.each([
    { url: 'https://evil.test' },
    { root: '/root', mode: 'sidebar', url: 'javascript:alert(1)' },
    { root: '/root', mode: 'newTab' },
    { root: '/root', mode: 'sidebar', sessionId: 'other' },
    {},
    null,
    [],
  ])('refuses persisted arbitrary or extra navigation data: %j', (params) => {
    render(<CodeServerFrame {...props(params)} />)
    expect(screen.queryByTitle('code-server')).toBeNull()
    expect(screen.getByRole('alert').textContent).toBe(COPY.en['invalid-navigation'])
  })
  it('refuses wrong kinds, stale ownership, and unloaded launchers without another session opening', () => {
    const data = props()
    const view = render(<CodeServerFrame {...data} current={false} />)
    expect(screen.getByRole('alert').textContent).toBe(COPY.en['stale-session'])
    view.rerender(<CodeServerFrame {...data} tab={{ ...data.tab, kind: 'terminal' }} />)
    expect(screen.getByRole('alert').textContent).toBe(COPY.en['invalid-navigation'])
    view.rerender(<CodeServerFrame {...data} disposed />)
    expect(screen.getByRole('alert').textContent).toBe(COPY.en.cancelled)
    expect(screen.queryByTitle('code-server')).toBeNull()
  })
  it('does not embed cross-site or mixed-content connections', () => {
    const data = props()
    const view = render(<CodeServerFrame {...data} config={{ origin: 'https://other.test:8080' }} />)
    expect(screen.getByRole('alert').textContent).toBe(COPY.en['cross-site'])
    view.rerender(<CodeServerFrame {...data} config={{ origin: 'http://host.test:8080' }} />)
    expect(screen.getByRole('alert').textContent).toBe(COPY.en['https-required'])
    expect(screen.queryByTitle('code-server')).toBeNull()
  })
  it('releases abort listeners and follows a replacement occurrence instead of reviving an ended one', () => {
    const data = props(),
      first = new AbortController(),
      next = new AbortController()
    const release = vi.spyOn(first.signal, 'removeEventListener')
    const view = render(<CodeServerFrame {...data} tab={{ ...data.tab, signal: first.signal }} />)
    act(() => first.abort())
    expect(screen.queryByTitle('code-server')).toBeNull()
    view.rerender(<CodeServerFrame {...data} tab={{ ...data.tab, signal: next.signal }} />)
    expect(frame()).not.toBeNull()
    expect(release).toHaveBeenCalledWith('abort', expect.any(Function))
    view.unmount()
  })
  it('reports malformed public settings in the selected locale without inspecting secrets', () => {
    const config = Object.defineProperty({ port: 0 }, 'password', {
      get() {
        throw new Error('secret access')
      },
    })
    render(<CodeServerFrame {...props()} config={config} language="zh" />)
    expect(screen.getByRole('alert').textContent).toBe(COPY.zh['invalid-config'])
  })
})
