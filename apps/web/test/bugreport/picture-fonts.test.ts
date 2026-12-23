// The picture Talos takes of the screen carries the page's own fonts. Without them the copy fell back to another font inside
// boxes as tall as the real one had needed, so headings changed font and paragraphs ran over each other (UI audit, ST08).
// jsdom loads no pictures and has no canvas, so both are stood in for; what is checked is the document handed over to be drawn.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const LATIN = 'U+0000-00FF, U+2000-206F'
type Face = { family: string; weight: string; style: string; unicodeRange: string; status: string }
const face = (family: string, unicodeRange: string, status = 'loaded'): Face => ({
  family,
  weight: '100 900',
  style: 'normal',
  unicodeRange,
  status,
})
/** A @font-face rule as a browser reports it (jsdom's own keeps neither its file, its letters nor a range of weights). */
const css = (family: string, file: string, range: string): CSSRule => {
  const style: Record<string, string> = {
    'font-family': `"${family}"`,
    'font-weight': '100 900',
    'font-style': 'normal',
    src: `url("${file}") format("woff2-variations")`,
    'unicode-range': range,
  }
  return Object.create(CSSFontFaceRule.prototype, {
    style: { value: { getPropertyValue: (name: string) => style[name] ?? '' } },
  })
}
/** The page's style sheets: one from another site, which a page may not read, and one built file under /assets. */
const sheets = (...cssRules: unknown[]) =>
  Object.defineProperty(document, 'styleSheets', {
    configurable: true,
    value: [
      {
        href: 'https://elsewhere.example.com/x.css',
        get cssRules(): never {
          throw new DOMException('not yours', 'SecurityError')
        },
      },
      { href: `${location.origin}/assets/index.css`, cssRules },
    ],
  })

let drawn: string[] = []
/** A served font file. Its body is jsdom's Blob, the kind jsdom's FileReader reads. */
const file = (body: string) =>
  ({ ok: true, blob: async () => new Blob([body], { type: 'font/woff2' }) }) as unknown as Response
const fetched = vi.fn<(url: string) => Promise<Response>>()

const fonts = (faces: Face[]) => Object.defineProperty(document, 'fonts', { configurable: true, value: faces })
/** The @font-face text inside the last document handed over to be drawn, or '' when it has none. */
const fontCss = () => {
  const svg = decodeURIComponent((drawn.at(-1) ?? '').replace(/^data:image\/svg\+xml;charset=utf-8,/, ''))
  // jsdom's serializer writes the wrapper's xmlns twice (browsers write it once), which no XML parser takes
  const once = svg.replace(/(<foreignObject[^>]*><div xmlns="[^"]*"[^>]*?) xmlns="[^"]*"/, '$1')
  const doc = new DOMParser().parseFromString(once, 'image/svg+xml')
  expect(doc.querySelector('parsererror')).toBeNull()
  expect(doc.querySelector('h1')?.textContent).toBe('Settings')
  return Array.from(doc.querySelectorAll('style'), (s) => s.textContent).join('\n')
}
const take = async () => {
  const { capturePage } = await import('../../src/features/bugreport/capture.ts')
  return capturePage()
}

beforeEach(() => {
  vi.resetModules()
  drawn = []
  fetched.mockReset()
  fetched.mockImplementation(async (url) => file(`bytes of ${url}`))
  vi.stubGlobal('fetch', fetched)
  vi.stubGlobal(
    'Image',
    class {
      onload: (() => void) | null = null
      set src(url: string) {
        drawn.push(url)
        queueMicrotask(() => this.onload?.())
      }
    },
  )
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: () => {},
    getImageData: () => ({}),
    fillRect: () => {},
    fillText: () => {},
  } as unknown as CanvasRenderingContext2D & null)
  document.body.innerHTML = '<h1>Settings</h1>'
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
  Reflect.deleteProperty(document, 'fonts')
  Reflect.deleteProperty(document, 'styleSheets')
})

describe('the picture for Report a bug carries the fonts on the screen', () => {
  it('puts every font the page has loaded into the picture, as data, under its own name and range', async () => {
    sheets(css('Cinzel Variable', 'cinzel.woff2', LATIN), css('Inter Variable', '/assets/inter.woff2', LATIN))
    fonts([face('"Cinzel Variable"', 'U+0-FF, U+2000-206F'), face('Inter Variable', 'U+0-FF, U+2000-206F')])
    expect((await take()).ok).toBe(true)
    const text = fontCss()
    expect(text.match(/@font-face/g)).toHaveLength(2)
    expect(text).toMatch(/Cinzel Variable/)
    expect(text).toMatch(/Inter Variable/)
    expect(text).toContain(`url("data:font/woff2;base64,${btoa(`bytes of ${location.origin}/assets/cinzel.woff2`)}")`)
    expect(text).toContain(`url("data:font/woff2;base64,${btoa(`bytes of ${location.origin}/assets/inter.woff2`)}")`)
    expect(text).toContain('100 900')
    expect(text).toContain('U+2000-206F')
    expect(text).not.toContain('.woff2)') // nothing left for the picture to fetch: it cannot
  })

  it('never fetches a font from another site', async () => {
    sheets(css('Inter Variable', 'https://fonts.example.com/inter.woff2', LATIN))
    fonts([face('Inter Variable', LATIN)])
    expect((await take()).ok).toBe(true)
    expect(fontCss()).toBe('')
    expect(fetched).not.toHaveBeenCalled()
  })

  it('a font that cannot be read, or never arrives, does not cost the picture or the other fonts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    sheets(
      css('Cinzel Variable', '/assets/slow.woff2', LATIN),
      css('JetBrains Mono Variable', '/assets/gone.woff2', LATIN),
      css('Inter Variable', '/assets/inter.woff2', LATIN),
    )
    fonts(['Cinzel Variable', 'JetBrains Mono Variable', 'Inter Variable'].map((f) => face(f, LATIN)))
    fetched.mockImplementation(async (url) => {
      if (url.endsWith('slow.woff2')) return new Promise<Response>(() => {})
      if (url.endsWith('gone.woff2')) return new Response('', { status: 404 })
      return file('x')
    })
    let done: { ok: boolean } | null = null
    void take().then((c) => {
      done = c
    })
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(500)
      expect(done).toMatchObject({ ok: true })
    })
    expect(fontCss().match(/@font-face/g)).toHaveLength(1)
    expect(fontCss()).toMatch(/Inter Variable/)
  })
})
