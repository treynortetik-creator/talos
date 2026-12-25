import { type AttachmentRefT, type MessageT, newId } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { BrowserRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttachmentView } from '../../src/features/threads/Attachments.tsx'
import { Markdown } from '../../src/features/threads/Markdown.tsx'
import { MarkdownFileCard } from '../../src/features/threads/MarkdownFileCard.tsx'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { isMarkdownAtt, isTextAtt, splitDoc } from '../../src/features/threads/markdownDoc.ts'
import { mermaidImage } from '../../src/features/threads/mermaidImage.ts'
import { runBlocks, runContextOf } from '../../src/features/threads/runBlock.ts'
import { TableCopyButtons } from '../../src/features/threads/TableCopy.tsx'
import { TextFileCard } from '../../src/features/threads/TextFileCard.tsx'
import { TEXT_EXPAND_BYTES } from '../../src/features/threads/textFile.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { renderMarkdown } from '../../src/lib/markdown.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

function Where() {
  const l = useLocation()
  return <output data-testid="where">{l.pathname + l.search + l.hash}</output>
}

// A link to one of Talos's own pages inside an answer opens that page in the window it was clicked in. The real message row and the
// real router, so the click is followed to the page. Anything that is not a plain page of Talos stays plain text.
describe('markdown app link', () => {
  const CARD = 'c_01JZ0000000000000000000000'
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

  it.each([
    ['/home', '/home'],
    ['/', '/'],
    ['/threads/', '/threads'],
    ['/t/taxes/overview', '/t/taxes/overview'],
    [`/card/${CARD}`, `/card/${CARD}`],
    ['/schedules/heartbeat/new', '/schedules/heartbeat/new'],
    ['/settings/health', '/settings/health'],
    ['/help', '/help'],
  ])('a link to %s in an answer opens that page here', (href, page) => {
    const link = answer(`see [the link](${href})`)
    fireEvent.click(link)
    expect(where()).toBe(page)
    expect(openExternal).not.toHaveBeenCalled()
  })

  it.each([
    // screens that start, send, sign in or take over something as they open, or that a link could fill in
    '/terminal',
    '/browser',
    '/drive',
    '/share',
    '/share?text=hello',
    '/open/abc',
    '/enroll',
    '/enroll#code',
    '/join',
    '/login',
    '/welcome',
    '/pdf/md_01JZ0000000000000000000000',
    // not a page of the app
    '/nope',
    '/homes',
    '/api/me',
    '/media/x',
    '/t/',
    '/t/all',
    '/t/Not-A-Thread',
    '/card/nope',
    '/settings/a/b',
    // a page with something added to it, or an address that only looks like one
    '/schedules/morning-brief?edit=1',
    '/search?q=secret',
    '/settings#devices',
    '//evil.example/home',
    '///home',
    '/\\evil.example',
    '/./terminal',
    '/settings/../terminal',
    '/settings/%2e%2e/terminal',
    '/t/%74erminal',
    'home',
    '#home',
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

  it('a full web link still leaves the app', () => {
    fireEvent.click(answer('see [the link](https://example.com/home)'))
    expect(openExternal).toHaveBeenCalledWith('https://example.com/home')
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
    await act(async () => {
      await new Promise((res) => setTimeout(res, 20))
    })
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

  describe('render', () => {
    it('headings, a table and a code block with a Copy button', async () => {
      await show('# Title\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```js\nconst x = 1\n```\n')
      expect(screen.getByRole('heading', { name: 'Title' })).toBeTruthy()
      expect(document.querySelector('table td')?.textContent).toBe('1')
      expect(document.querySelector('pre code')?.textContent).toContain('const x = 1')
      expect(document.querySelector('[data-copy-code]')).toBeTruthy()
    })
  })

  it('Contents lists the headings, and a tap goes to that heading', async () => {
    await show('# One\n\ntext\n\n## Two\n\ntext\n\n### Three\n\ntext\n')
    fireEvent.click(screen.getByRole('button', { name: 'Contents' }))
    fireEvent.click(screen.getByRole('button', { name: 'Three' }))
    await act(async () => {})
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Three' }))
  })

  describe('relative images resolve only from the same attachment set', () => {
    it('a bare name (or ./name) of an image attachment of the message shows that attachment', async () => {
      await show('![a chart](chart.png) ![b](./chart.png)', [doc, pic])
      const imgs = Array.from(document.querySelectorAll('img'))
      expect(imgs.map((i) => i.getAttribute('src'))).toEqual([
        `/media/${pic.media_id}?c=2`,
        `/media/${pic.media_id}?c=2`,
      ])
      expect(imgs[0]?.getAttribute('alt')).toBe('a chart')
    })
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
    it('the default renderer (messages) never draws an img, even with a sibling-looking name', () => {
      expect(renderMarkdown('![x](chart.png)')).not.toContain('<img')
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
      await act(async () => {
        await new Promise((res) => setTimeout(res, 20))
      })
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

  describe('large files (> 1 MB): chunked, drawn on demand', () => {
    const para = `${'word '.repeat(100)}\n\n`
    const big = () => {
      let s = '# Start\n\n'
      for (let i = 0; i < 2600; i++) s += i % 400 === 0 ? `## Part ${i}\n\n${para}` : para
      return `${s}# End\n\n\`\`\`\nthe last block\n\`\`\`\n`
    }
    it('draws only the first part, says so, and Show more / Show all draw the rest', async () => {
      const text = big()
      await show(text)
      const { chunks } = splitDoc(text)
      expect(screen.getByTestId('md-large-note').textContent).toContain(String(chunks.length))
      expect(document.querySelectorAll('[data-chunk]').length).toBe(1)
      expect(screen.queryByText('the last block')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: /Show more/ }))
      expect(document.querySelectorAll('[data-chunk]').length).toBe(2)
      fireEvent.click(screen.getByRole('button', { name: 'Show all' }))
      expect(document.querySelectorAll('[data-chunk]').length).toBe(chunks.length)
      expect(screen.queryByTestId('md-more')).toBeNull()
    })
    it('Find counts matches across every part, steps with Next/Previous, draws the part holding the match, and Close returns focus', async () => {
      await show(`${big()}\nzebra stripe\n`)
      const findBtn = screen.getByRole('button', { name: 'Find' })
      fireEvent.click(findBtn)
      fireEvent.change(screen.getByRole('searchbox', { name: 'Find in notes.md' }), { target: { value: 'ZEBRA' } })
      expect(screen.getByTestId('md-find-count').textContent).toBe('1 of 1')
      expect(document.querySelectorAll('[data-chunk]').length).toBeGreaterThan(1)
      expect(screen.getByText(/zebra stripe/)).toBeTruthy()
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'nomatchhere' } })
      expect(screen.getByTestId('md-find-count').textContent).toBe('No matches')
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'the last block' } })
      fireEvent.click(screen.getByRole('button', { name: 'Next match' }))
      fireEvent.click(screen.getByRole('button', { name: 'Previous match' }))
      expect(screen.getByTestId('md-find-count').textContent).toBe('1 of 1')
      fireEvent.click(screen.getByRole('button', { name: 'Close find' }))
      expect(screen.queryByRole('searchbox')).toBeNull()
      await act(async () => {
        await new Promise((res) => setTimeout(res, 10))
      })
      expect(document.activeElement).toBe(findBtn)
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

// Only an agent's reply draws Mermaid fences as diagrams; what the owner typed stays code.
describe('mermaid message', () => {
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => 'blob:diagram')
    URL.revokeObjectURL = vi.fn()
  })
  afterEach(cleanup)

  const text = '```mermaid\nflowchart LR\n  A --> B\n```'
  const row = (author: 'agent' | 'owner'): MessageT =>
    ({
      id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
      thread_id: 'general',
      author,
      kind: 'text',
      text,
      format: 'markdown',
      attachments: [],
      via: 'app',
      created_at: '2030-01-02T15:00:00.000Z',
    }) as MessageT

  function mount(m: MessageT) {
    return render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={setup({})}>
          <MetaProvider store={createMetaStore()}>
            <MessageView message={m} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
          </MetaProvider>
        </ClientProvider>
      </StorageProvider>,
    )
  }

  describe('Mermaid in a message', () => {
    it('is drawn for an agent reply', async () => {
      mount(row('agent'))
      expect(await screen.findByRole('button', { name: 'Expand diagram' })).toBeTruthy()
    })

    it('stays code for an owner message', async () => {
      mount(row('owner'))
      expect(document.querySelector('pre code')?.textContent).toContain('flowchart LR')
      await new Promise((r) => setTimeout(r, t(50)))
      expect(screen.queryByRole('button', { name: 'Expand diagram' })).toBeNull()
    })
  })
})

// Which untagged blocks may be run (#1480). The rest of this file was culled in 6caec60c8; these cases pin the
// untagged-markup rule #1480 added.
describe('run block', () => {
  describe('which blocks of a message can be run', () => {
    const run = (src: string) => runBlocks(src)

    it('shell commands can run, but other languages and indented blocks never get a button', () => {
      const b = run('```sh\na\n```\n\n```bash\nb\n```\n\n```zsh\nc\n```\n\n```shell\nd\n```\n\n```\ne\n```')
      expect(b.map((x) => x.runnable)).toEqual([true, true, true, true, true])
      const other = run('```python\nprint(1)\n```\n\n    indented\n\n```json\n{}\n```')
      expect(other.map((x) => x.runnable)).toEqual([false, false, false])
      expect(other.every((x) => x.blocked === undefined)).toBe(true) // no button and no note: it is not a script
    })

    it("gives an agent's message a Run button, but not one copied from an earlier chat", () => {
      const m = { author: 'agent', id: 'm_1', thread_id: 't' } as Parameters<typeof runContextOf>[0]
      expect(runContextOf(m)).toEqual({ threadId: 't', messageId: 'm_1' })
      expect(runContextOf({ ...m, imported: true })).toBeUndefined()
    })

    it.each([
      '\n  <unfinished',
      '#Title',
      '  - item',
      '* item',
      '| name | value |',
      'See <a href="/">home</a>',
      'First line\n<br/>',
      'End of section</div>',
      'Intro\n  ## Next steps',
      'Title\n===',
    ])('skips untagged markup without a Run warning: %j', (body) => {
      const [block] = run(`~~~\n${body}\n~~~`)
      expect(block?.runnable).toBe(false)
      expect(block?.blocked).toBeUndefined()
    })

    it.each(['git status', '\n  ./build --fast', 'cat < input | sort > output', 'echo "# heading"\npwd'])(
      'keeps one-tap Run on untagged commands: %j',
      (body) => {
        expect(run(`~~~\n${body}\n~~~`)[0]).toMatchObject({ runnable: true, oneTap: true })
      },
    )

    it.each(['sh', 'bash', 'zsh', 'shell', 'console'])('trusts the explicit %s tag even with markup', (lang) => {
      expect(run(`~~~${lang}\n# Example\necho "<b>hi</b>"\n~~~`)[0]?.runnable).toBe(true)
    })
  })
})

// A table in an answer has one Copy button above it, and it copies a table that pastes as a table.
describe('table copy', () => {
  afterEach(() => {
    cleanup()
    document.body.replaceChildren()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe('copying a table', () => {
    it('copies it as a table at one tap, with no choice of formats', async () => {
      const written: Record<string, Blob>[] = []
      vi.stubGlobal(
        'ClipboardItem',
        class {
          constructor(readonly parts: Record<string, Blob>) {}
        },
      )
      vi.stubGlobal('navigator', {
        clipboard: { write: async (items: { parts: Record<string, Blob> }[]) => void written.push(items[0]!.parts) },
      })
      const box = createRef<HTMLDivElement>()
      const chat = document.body.appendChild(document.createElement('div'))
      chat.innerHTML = '<table><tbody><tr><td>Tram</td><td>8:05</td></tr></tbody></table>'
      ;(box as { current: HTMLDivElement }).current = chat
      render(<TableCopyButtons box={box} html={chat.innerHTML} />)
      const button = await screen.findByRole('button', { name: 'Copy table' })
      expect(button.closest('.table-copy')?.nextElementSibling?.tagName).toBe('TABLE')
      await act(async () => void fireEvent.click(button))
      expect(screen.queryByRole('menu')).toBeNull()
      expect(written).toHaveLength(1)
      expect(Object.keys(written[0]!)).toContain('text/html')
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
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n')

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
  const settle = () =>
    act(async () => {
      await new Promise((res) => setTimeout(res, 20))
    })

  async function show(text: string, att = mk('run.log', 'text/plain')) {
    body = text
    render(
      <ClientProvider client={client}>
        <TextFileCard att={att} fallback={null} />
      </ClientProvider>,
    )
    await settle()
    return att
  }

  describe('which attachments draw the text card', () => {
    it.each(['txt', 'json', 'sh'])('.%s (any case) is a text file', (ext) => {
      expect(isTextAtt(mk(`a.${ext}`))).toBe(true)
      expect(isTextAtt(mk(`A.${ext.toUpperCase()}`))).toBe(true)
    })
  })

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

  describe('a binary file with a text name', () => {
    it('a .ts with a NUL in its first 8 KB is a plain file chip, not a text card', async () => {
      const att = mk('clip.ts', 'application/octet-stream')
      body = `\x47\x40\x00${'a'.repeat(100)}`
      render(
        <ClientProvider client={client}>
          <AttachmentView att={att} message={{ attachments: [att] } as never} onOpenImage={() => {}} />
        </ClientProvider>,
      )
      await settle()
      expect(screen.queryByTestId('text-card')).toBeNull()
      expect(screen.getByRole('link', { name: /clip\.ts/ })).toBeTruthy()
    })
  })

  describe('the card', () => {
    it('shows 200 of 250 lines with the note, Expand shows all 250, Escape closes and focus returns to Expand', async () => {
      await show(lines(250))
      const pre = screen.getByTestId('text-preview')
      expect(pre.textContent?.split('\n')).toHaveLength(200)
      expect(pre.textContent).toContain('line 200')
      expect(pre.textContent).not.toContain('line 201')
      expect(screen.getByText('Showing the first 200 lines of 250. Expand to see all.')).toBeTruthy()
      const expand = screen.getByRole('button', { name: 'Expand run.log to full screen' })
      expand.focus()
      await act(async () => {
        fireEvent.click(expand)
      })
      const dialog = screen.getByRole('dialog', { name: 'run.log' })
      expect(dialog.querySelector('pre')?.textContent?.split('\n')).toHaveLength(250)
      fireEvent.keyDown(dialog, { key: 'Escape' })
      expect(screen.queryByRole('dialog')).toBeNull()
      await settle()
      expect(document.activeElement).toBe(expand)
    })
    it('an empty file shows as empty text, not a read failure, though the relay answers its Range request with 416', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_u: string, init?: RequestInit) =>
          new Headers(init?.headers).has('range')
            ? new Response(null, { status: 416 })
            : new Response('', { status: 200 }),
        ),
      )
      await show('', { ...mk('empty.log', 'text/plain'), size: 0 })
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.queryByText(/Couldn.t read/)).toBeNull()
      expect(document.querySelector('pre')?.textContent).toBe('')
    })
    it('markup in the text shows literally', async () => {
      await show('<script>alert(1)</script> <b>bold</b>')
      expect(screen.getByTestId('text-preview').textContent).toBe('<script>alert(1)</script> <b>bold</b>')
      expect(document.querySelector('script')).toBeNull()
      expect(document.querySelector('b')).toBeNull()
    })
    it('a failed read says so with Retry', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_u: string, init?: RequestInit) =>
          init?.method === 'HEAD' ? new Response(null, { status: 200 }) : new Response('no', { status: 500 }),
        ),
      )
      render(
        <ClientProvider client={client}>
          <TextFileCard att={mk('run.log', 'text/plain')} fallback={null} />
        </ClientProvider>,
      )
      await settle()
      expect(screen.getByRole('alert').textContent).toContain("Couldn't read run.log")
      expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    })
  })

  describe('csv', () => {
    it('a .csv draws a table with the first row as the header', async () => {
      await show('name,qty\nnut,3\n"bolt, big",4\n', mk('stock.csv', 'text/csv'))
      expect(screen.getAllByRole('columnheader').map((c) => c.textContent)).toEqual(['name', 'qty'])
      expect(screen.getAllByRole('cell').map((c) => c.textContent)).toEqual(['nut', '3', 'bolt, big', '4'])
      expect(screen.queryByTestId('text-preview')).toBeNull()
    })
  })

  // A relay that honours Range like the real /media/:id (206 with Content-Range), or ignores it and sends everything (200).
  describe('a big file is not downloaded on mount', () => {
    type Call = { range: string | null }
    let calls: Call[]
    let _cancelled: boolean
    const relay = (data: string, honour: boolean) =>
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_u: string, init?: RequestInit) => {
          if (init?.method === 'HEAD') return new Response(null, { status: 200 })
          const range = (init?.headers as Record<string, string> | undefined)?.Range ?? null
          calls.push({ range })
          if (honour && range) {
            const m = /bytes=(\d+)-(\d+)/.exec(range) as RegExpExecArray
            const end = Math.min(Number(m[2]), data.length - 1)
            return new Response(data.slice(Number(m[1]), end + 1), {
              status: 206,
              headers: { 'Content-Range': `bytes ${m[1]}-${end}/${data.length}` },
            })
          }
          return new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode(data))
                c.close()
              },
              cancel() {
                _cancelled = true
              },
            }),
            { status: 200 },
          )
        }),
      )
    const mount = async (att: AttachmentRefT, fallback: React.ReactNode = null) => {
      render(
        <ClientProvider client={client}>
          <TextFileCard att={att} fallback={fallback} />
        </ClientProvider>,
      )
      await settle()
    }
    const big = `${lines(40_000)}\n` // about 400 KB
    beforeEach(() => {
      calls = []
      _cancelled = false
    })

    it('asks for the first 64 KB only, and the note says the rest waits for Expand', async () => {
      relay(big, true)
      await mount({ ...mk('big.log', 'text/plain'), size: big.length })
      expect(calls).toEqual([{ range: 'bytes=0-65535' }])
      expect(screen.getByTestId('text-preview').textContent).toContain('line 200')
      expect(screen.getByText('Showing the first 200 lines. Expand to see all.')).toBeTruthy()
    })
    it('Expand loads everything, with no Range', async () => {
      relay(big, true)
      await mount({ ...mk('big.log', 'text/plain'), size: big.length })
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Expand big.log to full screen' }))
      })
      await settle()
      expect(calls.map((c) => c.range)).toEqual(['bytes=0-65535', null])
      expect(screen.getByRole('dialog').querySelector('pre')?.textContent).toBe(big.slice(0, TEXT_EXPAND_BYTES))
      expect(screen.getByRole('dialog').querySelector('pre')?.textContent).toContain('line 40000')
    })
  })
})
