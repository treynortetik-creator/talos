// @vitest-environment jsdom
// A link followed inside a framed agent page reaches the app as a `talos.open-link` message (the relay's link script,
// packages/protocol csp.ts). SandboxedFrame opens it outside only when the message comes from its own frame, has the right
// type and a string address, and the owner's gesture is live (a page cannot open tabs on its own).
import { OPEN_LINK_MESSAGE } from '@talos-app/protocol'
import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const openExternal = vi.fn((_url: string) => true)
vi.mock('../../src/lib/platform.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/platform.ts')>()),
  getPlatform: () => ({ openExternal }),
}))
const { SandboxedFrame } = await import('../../src/ui/SandboxedFrame.tsx')

function frame(openLinks = true) {
  const { container } = render(<SandboxedFrame title="t" src="about:blank" openLinks={openLinks} />)
  const f = container.querySelector('iframe') as HTMLIFrameElement
  f.focus() // a click inside the frame focuses it in the parent
  return f
}
const send = (data: unknown, source: MessageEventSource | null) =>
  window.dispatchEvent(new MessageEvent('message', { data, source }))
const activation = (isActive: boolean | undefined) =>
  Object.defineProperty(navigator, 'userActivation', {
    value: isActive === undefined ? undefined : { isActive },
    configurable: true,
  })

beforeEach(() => {
  openExternal.mockClear()
  activation(true)
})
afterEach(() => {
  cleanup()
  activation(undefined)
})

describe('SandboxedFrame opens links the framed page asks for', () => {
  it('refuses an address on the app’s own origin: absolute, relative to it or empty (the frame resolves those to it)', () => {
    const f = frame()
    for (const href of [`${location.origin}/api/me`, `${location.origin}/`, `${location.origin}`, '', '/api/me'])
      send({ type: OPEN_LINK_MESSAGE, href }, f.contentWindow)
    expect(openExternal).not.toHaveBeenCalled()
    send({ type: OPEN_LINK_MESSAGE, href: 'https://example.com/x' }, f.contentWindow)
    expect(openExternal).toHaveBeenCalledTimes(1)
  })

  it('only when the card opts in: a frame without openLinks (an MCP app view) ignores the message', () => {
    const f = frame(false)
    send({ type: OPEN_LINK_MESSAGE, href: 'https://example.com/x' }, f.contentWindow)
    expect(openExternal).not.toHaveBeenCalled()
  })

  it('a live gesture elsewhere is not enough: the frame must hold focus (a timer post, then a click on Send)', () => {
    const f = frame()
    const other = document.createElement('button')
    document.body.append(other)
    other.focus()
    expect(document.activeElement).toBe(other)
    send({ type: OPEN_LINK_MESSAGE, href: 'https://example.com/x' }, f.contentWindow)
    expect(openExternal).not.toHaveBeenCalled()
    f.focus()
    send({ type: OPEN_LINK_MESSAGE, href: 'https://example.com/x' }, f.contentWindow)
    expect(openExternal).toHaveBeenCalledTimes(1)
    other.remove()
  })

  it('a message from its own frame, with the owner’s gesture, opens the address outside', () => {
    const f = frame()
    send({ type: OPEN_LINK_MESSAGE, href: 'https://example.com/x' }, f.contentWindow)
    expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://example.com/x')
    send({ type: OPEN_LINK_MESSAGE, href: 'mailto:alex@example.com' }, f.contentWindow)
    expect(openExternal).toHaveBeenLastCalledWith('mailto:alex@example.com')
  })

  it('a message from any other window, another type or a non-string address is ignored', () => {
    const f = frame()
    const other = document.createElement('iframe')
    document.body.append(other)
    send({ type: OPEN_LINK_MESSAGE, href: 'https://example.com/x' }, other.contentWindow)
    send({ type: OPEN_LINK_MESSAGE, href: 'https://example.com/x' }, window)
    send({ type: OPEN_LINK_MESSAGE, href: 'https://example.com/x' }, null)
    send({ type: 'talos.something-else', href: 'https://example.com/x' }, f.contentWindow)
    send({ type: OPEN_LINK_MESSAGE, href: 42 }, f.contentWindow)
    send({ type: OPEN_LINK_MESSAGE }, f.contentWindow)
    send('talos.open-link', f.contentWindow)
    send(null, f.contentWindow)
    expect(openExternal).not.toHaveBeenCalled()
  })

  it('without a live user gesture it does nothing: a page posting on its own (a timer) opens no tab', () => {
    const f = frame()
    activation(false)
    send({ type: OPEN_LINK_MESSAGE, href: 'https://example.com/x' }, f.contentWindow)
    expect(openExternal).not.toHaveBeenCalled()
  })

  it('a browser with no activation API is treated as active, and an unmounted frame stops listening', () => {
    const f = frame()
    activation(undefined)
    send({ type: OPEN_LINK_MESSAGE, href: 'https://example.com/x' }, f.contentWindow)
    expect(openExternal).toHaveBeenCalledTimes(1)
    const win = f.contentWindow
    cleanup()
    send({ type: OPEN_LINK_MESSAGE, href: 'https://example.com/y' }, win)
    expect(openExternal).toHaveBeenCalledTimes(1)
  })
})
