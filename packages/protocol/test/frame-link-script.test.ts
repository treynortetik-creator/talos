// @vitest-environment jsdom
// The link script the relay puts at the start of agent HTML (csp.ts): run for real inside a jsdom iframe, so `window.parent`
// is a different window and the messages arrive on this one, as they do in the app.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  FRAME_LINK_SCRIPT,
  FRAME_LINK_TAG,
  injectFrameLinkScript,
  OPEN_LINK_MESSAGE,
  PAGE_WRAPPER_SCRIPT,
} from '../src/csp.ts'

type Win = Window & typeof globalThis
let posted: { type: string; href: string }[] = []
const onMessage = (e: MessageEvent) => posted.push(e.data)
afterEach(() => {
  window.removeEventListener('message', onMessage)
  document.body.innerHTML = ''
  posted = []
})

/** A page body inside a frame of this window, with the script run in it. */
function framed(body: string, run = true): { w: Win; d: Document } {
  window.addEventListener('message', onMessage)
  const f = document.createElement('iframe')
  document.body.append(f)
  const w = f.contentWindow as Win
  w.document.write(`<!doctype html><html><body>${body}</body></html>`)
  w.document.close()
  if (run) (w as unknown as { eval(s: string): void }).eval(FRAME_LINK_SCRIPT)
  return { w, d: w.document }
}
const tick = () => new Promise((r) => setTimeout(r, 0))
const click = (el: Element) => {
  const e = new MouseEvent('click', { bubbles: true, cancelable: true })
  el.dispatchEvent(e)
  return e
}

describe('the link script, in a frame', () => {
  it('a target=_blank link to https is not followed and is posted to the parent with its full address', async () => {
    const { d } = framed('<a id="a" href="https://example.com/x?y=1" target="_blank"><b id="in">go</b></a>')
    const e = click(d.getElementById('in') as Element) // a click on something inside the anchor
    await tick()
    expect(e.defaultPrevented).toBe(true)
    expect(posted).toEqual([{ type: OPEN_LINK_MESSAGE, href: 'https://example.com/x?y=1' }])
  })

  it('a #fragment link, javascript:, data: and a click away from any link do nothing', async () => {
    const { d } = framed(
      '<a id="a" href="#top">a</a><a id="b" href="javascript:void(0)">b</a><a id="c" href="data:text/html,x">c</a><p id="p">p</p><a id="n">no href</a>',
    )
    for (const id of ['a', 'b', 'c', 'p', 'n'])
      expect(click(d.getElementById(id) as Element).defaultPrevented).toBe(false)
    await tick()
    expect(posted).toEqual([])
  })

  it('window.open to https posts the same message and returns null; other addresses return null and post nothing', async () => {
    const { w } = framed('')
    expect(w.open('https://example.com/x')).toBeNull()
    expect(w.open('javascript:alert(1)')).toBeNull()
    expect(w.open()).toBeNull()
    expect(w.open('mailto:alex@example.com')).toBeNull()
    await tick()
    expect(posted).toEqual([
      { type: OPEN_LINK_MESSAGE, href: 'https://example.com/x' },
      { type: OPEN_LINK_MESSAGE, href: 'mailto:alex@example.com' },
    ])
  })
})

describe('the link script, at the top level', () => {
  it('does nothing: a link is followed by the browser and window.open is the browser’s own', async () => {
    document.body.innerHTML = '<a id="a" href="https://example.com/x" target="_blank">a</a>'
    const open = window.open
    // run it on this top-level window (the relay's script text, as a page would)
    // biome-ignore lint/security/noGlobalEval: the test runs the relay's own script text
    window.eval(FRAME_LINK_SCRIPT)
    try {
      expect(window.open).not.toBe(open) // replaced, but only forwards when framed
      expect(click(document.getElementById('a') as Element).defaultPrevented).toBe(false)
      window.addEventListener('message', onMessage)
      window.open('https://example.com/x')
      await tick()
      expect(posted).toEqual([])
    } finally {
      window.open = open
    }
  })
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
  afterEach(() => vi.restoreAllMocks())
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

describe('injectFrameLinkScript', () => {
  it('many comments then a doctype: the tag goes after the doctype, whatever its case', () => {
    const c = '<!-- c -->\n'.repeat(3000)
    const out = new TextDecoder().decode(injectFrameLinkScript(new TextEncoder().encode(`${c}<!DocType HTML><p>`)))
    expect(out).toBe(`${c}<!DocType HTML>${FRAME_LINK_TAG}<p>`)
  })
  const enc = (s: string) => new TextEncoder().encode(s)
  const dec = (b: Uint8Array) => new TextDecoder().decode(b)
  it('goes right after a leading doctype, also behind blanks, comments and an XML prolog', () => {
    expect(dec(injectFrameLinkScript(enc('<!DOCTYPE html><p>x')))).toBe(`<!DOCTYPE html>${FRAME_LINK_TAG}<p>x`)
    expect(dec(injectFrameLinkScript(enc('\n <!-- a > b -->\n<!doctype html>\n<p>')))).toBe(
      `\n <!-- a > b -->\n<!doctype html>${FRAME_LINK_TAG}\n<p>`,
    )
    expect(dec(injectFrameLinkScript(enc('<?xml version="1.0"?>\n<!doctype html><p>')))).toBe(
      `<?xml version="1.0"?>\n<!doctype html>${FRAME_LINK_TAG}<p>`,
    )
  })
})
