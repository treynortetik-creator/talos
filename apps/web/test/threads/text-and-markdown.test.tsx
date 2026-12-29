import { type AttachmentRefT, type MessageT, newId } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { BrowserRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Markdown } from '../../src/features/threads/Markdown.tsx'
import { MarkdownFileCard } from '../../src/features/threads/MarkdownFileCard.tsx'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { isMarkdownAtt } from '../../src/features/threads/markdownDoc.ts'
import { mermaidImage } from '../../src/features/threads/mermaidImage.ts'
import { runBlocks, runContextOf } from '../../src/features/threads/runBlock.ts'
import { TextFileCard } from '../../src/features/threads/TextFileCard.tsx'
import { TEXT_EXPAND_BYTES } from '../../src/features/threads/textFile.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'
import { setup } from '../cards/helpers.tsx'

function Where() {
  const l = useLocation()
  return <output data-testid="where">{l.pathname + l.search + l.hash}</output>
}

// A link to one of Talos's own pages inside an answer opens that page in the window it was clicked in. The real message row and the
// real router, so the click is followed to the page. Anything that is not a plain page of Talos stays plain text.
describe('markdown app link', () => {
  const START = '/t/general?m=1'
  const openExternal = vi.fn(() => true)
  const where = () => screen.getByTestId('where').textContent

  const reply = (text: string, author: MessageT['author'] = 'agent'): MessageT => ({
    id: newId('m'),
    thread_id: 'general',
    author,
    kind: 'text',
    text,
    format: 'markdown',
    attachments: [],
    via: 'app',
    created_at: '2026-01-01T00:00:00.000Z',
  })

  function answer(text: string, author: MessageT['author'] = 'agent') {
    const client = setup()
    render(
      <ClientProvider client={client}>
        <BrowserRouter>
          <Where />
          <MessageView
            message={reply(text, author)}
            cards={[]}
            inbox={[]}
            onOpenImage={() => {}}
            onOpenItem={() => {}}
          />
        </BrowserRouter>
      </ClientProvider>,
    )
    return screen.getByText('the link')
  }

  beforeEach(() => {
    history.replaceState(null, '', START)
    setPlatform({ ...webPlatform, openExternal })
  })
  afterEach(() => {
    cleanup()
    setPlatform(webPlatform)
    openExternal.mockClear()
  })

  it('an agent link opens the thread overview here', () => {
    fireEvent.click(answer('see [the link](/t/taxes/overview)'))
    expect(where()).toBe('/t/taxes/overview')
    expect(openExternal).not.toHaveBeenCalled()
  })
  it.each([
    // screens that start, send, sign in or take over something as they open, or that a link could fill in
    '/terminal',
    '/share?text=hello',
    '/enroll#code',
    '/search?q=secret',
    '/settings#devices',
    '//evil.example/home',
    '/settings/%2e%2e/terminal',
  ])('%s in an answer still does nothing', (href) => {
    const link = answer(`see [the link](<${href}>)`)
    const before = history.length
    fireEvent.click(link)
    fireEvent.keyDown(link, { key: 'Enter' })
    expect(where()).toBe(START)
    expect(history.length).toBe(before)
  })

  it('only an answer of the agent gets app links', () => {
    fireEvent.click(answer('see [the link](/settings)', 'owner'))
    expect(where()).toBe(START)
  })

  it("a file's own text does not get app links: /settings there means its own site", () => {
    render(
      <BrowserRouter>
        <Where />
        <Markdown text="see [the link](/settings)" />
      </BrowserRouter>,
    )
    const link = screen.getByText('the link')
    expect(link.getAttribute('role')).toBeNull()
    fireEvent.click(link)
    expect(where()).toBe(START)
  })
})

// The Markdown file viewer: a .md attachment renders in the app through the one markdown renderer. Real components, real media gate
// (fetch stubbed). Covers render, outline, source toggle, copy, the sibling-image rule, sanitization and the >1 MB chunked path.
describe('markdown viewer', () => {
  const mk = (name: string, kind: AttachmentRefT['kind'], mime: string, size = 100): AttachmentRefT => ({
    media_id: newId('md'),
    kind,
    role: 'attachment',
    mime,
    name,
    size,
    sha256: 'a'.repeat(64),
  })
  const doc = mk('notes.md', 'file', 'text/markdown')
  const pic = mk('chart.png', 'image', 'image/png')
  const client = { onFrame: () => () => {}, fetchMedia: () => {} } as unknown as TalosClient

  let body = ''
  beforeEach(() => {
    body = ''
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_u: string, init?: RequestInit) =>
        init?.method === 'HEAD' ? new Response(null, { status: 200 }) : new Response(body, { status: 200 }),
      ),
    )
    vi.stubGlobal('requestAnimationFrame', (f: () => void) => setTimeout(f, 0))
    Element.prototype.scrollIntoView = vi.fn()
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    setPlatform(webPlatform)
  })

  async function show(text: string, siblings: AttachmentRefT[] = [], att = doc) {
    body = text
    const r = render(
      <ClientProvider client={client}>
        <MarkdownFileCard att={att} siblings={siblings} />
      </ClientProvider>,
    )
    await screen.findByTestId('md-region')
    return r
  }

  describe('which attachments open in the viewer', () => {
    it('a .md or .markdown file or a text/markdown mime, never an html page or a plain file', () => {
      expect(isMarkdownAtt(doc)).toBe(true)
      expect(isMarkdownAtt(mk('README.MD', 'file', 'application/octet-stream'))).toBe(true)
      expect(isMarkdownAtt(mk('x', 'file', 'text/markdown; charset=utf-8'))).toBe(true)
      expect(isMarkdownAtt(mk('a.markdown', 'file', 'text/plain'))).toBe(true)
      expect(isMarkdownAtt(mk('a.txt', 'file', 'text/plain'))).toBe(false)
      expect(isMarkdownAtt(mk('a.md', 'html', 'text/html'))).toBe(false)
    })
  })

  describe('relative images resolve only from the same attachment set', () => {
    it('everything else stays a link chip with no img: other names, paths, parents, schemes, remote and absolute', async () => {
      await show(
        [
          '![1](other.png)',
          '![2](../chart.png)',
          '![3](sub/chart.png)',
          '![4](/etc/passwd)',
          '![5](file:///etc/passwd)',
          '![6](https://evil.example/x.png)',
          '![7](data:image/png;base64,AAAA)',
          '![8](chart.png?x=1)',
          '![9](%2e%2e%2fchart.png)',
        ].join('\n\n'),
        [doc, pic],
      )
      expect(document.querySelectorAll('img').length).toBe(0)
      expect(document.querySelectorAll('.md-image-chip').length).toBeGreaterThan(0)
    })
  })

  describe('sanitization: nothing in a .md executes', () => {
    it('a <script>, an onerror and a javascript: link do nothing', async () => {
      const g = globalThis as unknown as { __pwned?: number }
      g.__pwned = 0
      await show(
        [
          '<script>globalThis.__pwned = 1</script>',
          '<img src=x onerror="globalThis.__pwned = 2">',
          '<a href="javascript:globalThis.__pwned=3">raw</a>',
          '[click](javascript:globalThis.__pwned=4)',
          '![x](javascript:globalThis.__pwned=5)',
          '<iframe src="https://evil.example"></iframe>',
          '<svg onload="globalThis.__pwned=6"></svg>',
        ].join('\n\n'),
        [doc, pic],
      )
      const region = screen.getByTestId('md-region')
      expect(region.querySelector('script, iframe, svg, img, [onerror], [onload]')).toBeNull()
      expect(region.querySelector('a[href^="javascript:" i]')).toBeNull()
      // the markdown link with a javascript: target is not a link at all: it stays as the text it was
      expect(screen.queryByRole('link', { name: 'click' })).toBeNull()
      for (const a of Array.from(region.querySelectorAll('a'))) fireEvent.click(a)
      fireEvent.click(region)
      expect(g.__pwned).toBe(0)
      // the raw text stays readable as text, not as markup
      expect(region.textContent).toContain('globalThis.__pwned = 1')
    })
  })
})

describe('mermaid image', () => {
  describe('mermaidImage', () => {
    it('leaves no links, images, scripts or foreign content in the SVG, whatever the source asks for', async () => {
      const source =
        'flowchart LR\nA@{ img: "https://example.com/picture", label: "Agent" } --> B\nclick A href "https://example.com/link"\nB["<script>alert(1)</script><img src=x onerror=alert(1)>"]'
      const svg = new DOMParser().parseFromString(await (await mermaidImage(source)).text(), 'image/svg+xml')
      expect(svg.querySelectorAll('a, image, img, foreignObject, script, style, [href], [src], [onerror]').length).toBe(
        0,
      )
    })

    it('keeps a hostile diagram inert: click callbacks, javascript: links and an img onerror label', async () => {
      const source = [
        'flowchart LR',
        'A["<img src=x onerror=alert(1)>"] --> B["<b onclick=alert(2)>bold</b>"]',
        'click A call alert(3)',
        'click B "javascript:alert(4)" "tip"',
        'click A href "javascript:alert(5)"',
      ].join('\n')
      const text = await (await mermaidImage(source)).text()
      const svg = new DOMParser().parseFromString(text, 'image/svg+xml')
      expect(svg.querySelectorAll('a, image, img, foreignObject, script, style, [href], [src]').length).toBe(0)
      const attrs = [...svg.querySelectorAll('*')].flatMap((el) => [...el.attributes].map((a) => a.name))
      expect(attrs.filter((n) => n.startsWith('on'))).toEqual([])
      expect(text).not.toMatch(/<img|<script|javascript:|onerror=|onclick=/i)
    })
  })
})

// Which untagged blocks may be run (#1480). The rest of this file was culled in 6caec60c8; these cases pin the
// untagged-markup rule #1480 added.
describe('run block', () => {
  describe('which blocks of a message can be run', () => {
    const run = (src: string) => runBlocks(src)

    it("gives an agent's message a Run button, but not one copied from an earlier chat", () => {
      const m = { author: 'agent', id: 'm_1', thread_id: 't' } as Parameters<typeof runContextOf>[0]
      expect(runContextOf(m)).toEqual({ threadId: 't', messageId: 'm_1' })
      expect(runContextOf({ ...m, imported: true })).toBeUndefined()
    })

    it.each(['#Title', 'See <a href="/">home</a>'])('skips untagged markup without a Run warning: %j', (body) => {
      const [block] = run(`~~~\n${body}\n~~~`)
      expect(block?.runnable).toBe(false)
      expect(block?.blocked).toBeUndefined()
    })
  })
})

// A common text file (.txt .log .csv .json ...) in a reply shows as a card like a Markdown file: first 200 lines inline, Expand for
// all, Copy all, Download. Real components and media gate, fetch stubbed. Text is only ever drawn as text nodes.
describe('text file card', () => {
  const mk = (
    name: string,
    mime = 'application/octet-stream',
    kind: AttachmentRefT['kind'] = 'file',
  ): AttachmentRefT => ({
    media_id: newId('md'),
    kind,
    role: 'attachment',
    mime,
    name,
    size: 100,
    sha256: 'a'.repeat(64),
  })
  const client = { onFrame: () => () => {}, fetchMedia: () => {} } as unknown as TalosClient

  let body = ''
  beforeEach(() => {
    body = ''
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_u: string, init?: RequestInit) =>
        init?.method === 'HEAD' ? new Response(null, { status: 200 }) : new Response(body, { status: 200 }),
      ),
    )
    vi.stubGlobal('requestAnimationFrame', (f: () => void) => setTimeout(f, 0))
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })
  async function show(text: string, att = mk('run.log', 'text/plain')) {
    body = text
    render(
      <ClientProvider client={client}>
        <TextFileCard att={att} fallback={null} />
      </ClientProvider>,
    )
    await screen.findByTestId('text-preview')
    return att
  }

  describe('Expand is capped', () => {
    it('draws at most 2 MB, says so, and Copy all still writes the whole text', async () => {
      const writeText = vi.fn(async () => {})
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
      const huge = `${'q'.repeat(1000)}\n`.repeat(2600) // about 2.6 MB
      await show(huge)
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Expand run.log to full screen' }))
      })
      const dialog = screen.getByRole('dialog', { name: 'run.log' })
      expect(dialog.querySelector('pre')?.textContent?.length).toBe(TEXT_EXPAND_BYTES)
      expect(screen.getByText('Showing the first 2 MB. Download for the whole file.')).toBeTruthy()
      fireEvent.keyDown(dialog, { key: 'Escape' })
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Copy all of run.log' }))
      })
      expect(writeText).toHaveBeenCalledWith(huge)
    })
  })

  describe('the card', () => {
    it('markup in the text shows literally', async () => {
      await show('<script>alert(1)</script> <b>bold</b>')
      expect(screen.getByTestId('text-preview').textContent).toBe('<script>alert(1)</script> <b>bold</b>')
      expect(document.querySelector('script')).toBeNull()
      expect(document.querySelector('b')).toBeNull()
    })
  })
})
