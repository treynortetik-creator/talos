// @vitest-environment jsdom
// The link script the relay puts at the start of agent HTML (csp.ts): run for real inside a jsdom iframe, so `window.parent`
// is a different window and the messages arrive on this one, as they do in the app.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FRAME_LINK_SCRIPT, OPEN_LINK_MESSAGE, PAGE_WRAPPER_SCRIPT } from '../src/csp.ts'

type Win = Window & typeof globalThis
afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

it('a frame passes safe links to its parent and blocks script URLs', async () => {
  const frame = document.createElement('iframe')
  document.body.append(frame)
  const w = frame.contentWindow as Win
  const posted: unknown[] = []
  const delivered = new Promise<void>((resolve) => {
    function receive(event: MessageEvent) {
      if (event.data === 'done') {
        window.removeEventListener('message', receive)
        resolve()
      } else posted.push(event.data)
    }
    window.addEventListener('message', receive)
  })
  w.eval(FRAME_LINK_SCRIPT)
  expect(w.open('https://example.com/x')).toBeNull()
  expect(w.open('javascript:alert(1)')).toBeNull()
  w.parent.postMessage('done', '*')
  await delivered
  expect(posted).toEqual([{ type: OPEN_LINK_MESSAGE, href: 'https://example.com/x' }])
})

describe('the wrapper script (the /p/:id tab)', () => {
  let opened: unknown[][]
  beforeEach(() => {
    opened = []
    document.body.innerHTML = '<iframe></iframe>'
    vi.spyOn(window, 'open').mockImplementation((...a: unknown[]) => {
      opened.push(a)
      return null
    })
    // biome-ignore lint/security/noGlobalEval: the test runs the relay's own script text
    window.eval(PAGE_WRAPPER_SCRIPT)
  })
  const post = (data: unknown, source: unknown) =>
    window.dispatchEvent(new MessageEvent('message', { data, source: source as Window }))
  const frameEl = () => document.querySelector('iframe') as HTMLIFrameElement

  it('opens an https link from its own frame, with no opener, when the frame holds focus', () => {
    frameEl().focus()
    post({ type: OPEN_LINK_MESSAGE, href: 'https://example.com/x' }, frameEl().contentWindow)
    expect(opened).toEqual([['https://example.com/x', '_blank', 'noopener,noreferrer']])
  })
  it('does nothing when the frame does not hold focus, for another source, another type or an odd address', () => {
    const msg = { type: OPEN_LINK_MESSAGE, href: 'https://example.com/x' }
    post(msg, frameEl().contentWindow) // not focused
    frameEl().focus()
    post(msg, window)
    post({ ...msg, type: 'other' }, frameEl().contentWindow)
    post({ type: OPEN_LINK_MESSAGE, href: 'javascript:alert(1)' }, frameEl().contentWindow)
    post({ type: OPEN_LINK_MESSAGE, href: 7 }, frameEl().contentWindow)
    expect(opened).toEqual([])
  })
  it('refuses an address on its own origin, absolute, relative or empty', () => {
    frameEl().focus()
    for (const href of [`${location.origin}/api/me`, `${location.origin}/`, '', '/api/me', 'x'])
      post({ type: OPEN_LINK_MESSAGE, href }, frameEl().contentWindow)
    expect(opened).toEqual([])
  })
})
