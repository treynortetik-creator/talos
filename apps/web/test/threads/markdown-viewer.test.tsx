// @vitest-environment jsdom
// The Markdown file viewer: a .md attachment renders in the app through the one markdown renderer. Real components, real media gate
// (fetch stubbed). Covers render, outline, source toggle, copy, the sibling-image rule, sanitization and the >1 MB chunked path.
import { type AttachmentRefT, newId } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttachmentView } from '../../src/features/threads/Attachments.tsx'
import { MarkdownFileCard } from '../../src/features/threads/MarkdownFileCard.tsx'
import { isMarkdownAtt, LARGE_BYTES, splitDoc } from '../../src/features/threads/markdownDoc.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { renderMarkdown, resolveSiblingImage } from '../../src/lib/markdown.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'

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
  it('the timeline attachment view shows the card, not the file chip, and keeps Share / Download under it', async () => {
    body = '# Hi'
    render(
      <ClientProvider client={client}>
        <AttachmentView att={doc} message={{ attachments: [doc, pic] } as never} onOpenImage={() => {}} />
      </ClientProvider>,
    )
    await act(async () => {
      await new Promise((res) => setTimeout(res, 20))
    })
    expect(screen.getByTestId('md-card')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Hi' })).toBeTruthy()
    expect(screen.getAllByTestId('attachment-share').length).toBeGreaterThan(0)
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
  it('a table takes keyboard focus, so one too wide for the screen can be scrolled with the arrow keys', async () => {
    await show('| a | b |\n|---|---|\n| 1 | 2 |\n')
    expect(document.querySelector('table')?.getAttribute('tabindex')).toBe('0')
  })
  it('Copy puts the code (without the button label) on the clipboard', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await show('```\nnpm test\n```\n')
    await act(async () => {
      fireEvent.click(document.querySelector('[data-copy-code]') as Element)
    })
    expect(writeText).toHaveBeenCalledWith('npm test\n')
  })
  it('a link leaves the app through platform.openExternal', async () => {
    const openExternal = vi.fn(() => true)
    setPlatform({ ...webPlatform, openExternal })
    await show('[site](https://example.com/x)')
    fireEvent.click(screen.getByRole('link', { name: 'site' }))
    expect(openExternal).toHaveBeenCalledWith('https://example.com/x')
  })
})

describe('outline (contents)', () => {
  const long = '# One\n\ntext\n\n## Two\n\ntext\n\n### Three\n\ntext\n'
  it('is offered from three headings, lists them, and a click jumps to the heading', async () => {
    await show(long)
    fireEvent.click(screen.getByRole('button', { name: 'Contents' }))
    const nav = screen.getByRole('navigation', { name: 'Contents of notes.md' })
    expect(
      within(nav)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['One', 'Two', 'Three'])
    fireEvent.click(within(nav).getByRole('button', { name: 'Three' }))
    await act(async () => {})
    const h3 = screen.getByRole('heading', { name: 'Three' })
    expect(h3.id).not.toBe('')
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled()
    expect(document.activeElement).toBe(h3)
  })
  it('a short note has no Contents button', async () => {
    await show('# One\n\ntext\n')
    expect(screen.queryByRole('button', { name: 'Contents' })).toBeNull()
  })
  it('keeps Contents aligned with rendered CRLF headings when a fence-like line has trailing text', async () => {
    const source = ['# One', '~~~', '~~~ still code', '# Inside the fence', '~~~', '## Two', '### Three'].join('\r\n')
    await show(source)
    expect(screen.getAllByRole('heading').map((heading) => heading.textContent)).toEqual(['One', 'Two', 'Three'])
    fireEvent.click(screen.getByRole('button', { name: 'Contents' }))
    expect(
      within(screen.getByRole('navigation'))
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['One', 'Two', 'Three'])
  })

  it('lists real CRLF headings, skips fenced text, and keeps the original source', async () => {
    const source = ['# One', '~~~', '# Inside the fence', '~~~', '## Two', '### Three', ''].join('\r\n\r\n')
    await show(source)
    expect(screen.getAllByRole('heading')).toHaveLength(3)
    const contents = screen.queryByRole('button', { name: 'Contents' })
    expect(contents).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Contents' }))
    expect(
      within(screen.getByRole('navigation'))
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['One', 'Two', 'Three'])
    fireEvent.click(screen.getByRole('button', { name: 'Source' }))
    expect(screen.getByTestId('md-source').textContent).toBe(source)
  })
})

describe('source toggle', () => {
  it('Source shows the raw text and Rendered goes back; the state is on the buttons', async () => {
    await show('# Title\n\n**bold**')
    const src = screen.getByRole('button', { name: 'Source' })
    expect(src.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(src)
    expect(screen.getByTestId('md-source').textContent).toBe('# Title\n\n**bold**')
    expect(screen.queryByRole('heading', { name: 'Title' })).toBeNull()
    expect(src.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Rendered' }))
    expect(screen.getByRole('heading', { name: 'Title' })).toBeTruthy()
  })
})

describe('relative images resolve only from the same attachment set', () => {
  it('a bare name (or ./name) of an image attachment of the message shows that attachment', async () => {
    await show('![a chart](chart.png) ![b](./chart.png)', [doc, pic])
    const imgs = Array.from(document.querySelectorAll('img'))
    expect(imgs.map((i) => i.getAttribute('src'))).toEqual([`/media/${pic.media_id}?c=2`, `/media/${pic.media_id}?c=2`])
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
  it('only images count: a sibling that is not an image is never an img', async () => {
    const other = mk('data.csv', 'file', 'text/csv')
    await show('![x](data.csv)', [doc, other])
    expect(document.querySelectorAll('img').length).toBe(0)
  })
  it('resolveSiblingImage is an exact-name lookup', () => {
    const m = new Map([['a.png', '/media/x?c=2']])
    expect(resolveSiblingImage(m, 'a.png')).toBe('/media/x?c=2')
    expect(resolveSiblingImage(m, 'A.png')).toBeUndefined()
    expect(resolveSiblingImage(m, 'constructor')).toBeUndefined()
    expect(resolveSiblingImage(m, '%')).toBeUndefined()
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
  it('splitDoc: one chunk under the limit, many above, never inside a code fence, heading list is complete', () => {
    expect(splitDoc('# a\n\ntext').chunks.length).toBe(1)
    const text = big()
    expect(text.length).toBeGreaterThan(LARGE_BYTES)
    const { chunks, headings } = splitDoc(text)
    expect(chunks.length).toBeGreaterThan(5)
    expect(chunks.map((c) => c.text).join('\n')).toBe(text)
    expect(headings.map((h) => h.text)).toContain('End')
    const fenced = `${'x\n\n'.repeat(10)}\`\`\`\n${'code line\n\n'.repeat(40_000)}\`\`\`\n\nafter\n`
    for (const c of splitDoc(fenced, 1000).chunks) expect((c.text.match(/^```/gm) ?? []).length % 2).toBe(0)
  })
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
  it('a Contents jump to a heading in an undrawn part draws that part and lands on the heading', async () => {
    await show(big())
    fireEvent.click(screen.getByRole('button', { name: 'Contents' }))
    fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'End' }))
    await act(async () => {})
    const h = screen.getByRole('heading', { name: 'End' })
    expect(document.activeElement).toBe(h)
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
  it('the 30 MB case: the split is a single cheap pass and one part is drawn', () => {
    const huge = 'line of text here\n\n'.repeat(1_700_000)
    const t0 = performance.now()
    const { chunks } = splitDoc(huge)
    expect(performance.now() - t0).toBeLessThan(3000)
    expect(chunks.length).toBeGreaterThan(100)
  })
})

describe('reference links in a large file', () => {
  const ref = '[Read the guide][guide]'
  const padding = `${'x'.repeat(65536)}\n\n`
  const guide = 'https://example.com/guide'
  const large = (...parts: string[]) => [ref, padding.repeat(17), ...parts].join('\n\n')
  const link = () => within(screen.getByTestId('md-region')).queryByRole('link', { name: 'Read the guide' })

  it('resolves a reference in the visible chunk using a definition later in the file', async () => {
    const definition = `[guide]: ${guide}`
    const text = [ref, padding.repeat(17), definition].join('\n\n')
    expect(splitDoc(text).chunks.length).toBeGreaterThan(1)
    const control = await show([ref, definition, padding.repeat(17)].join('\n\n'))
    expect(screen.getByRole('link', { name: 'Read the guide' }).getAttribute('href')).toBe(guide)
    control.unmount()
    await show(text)
    const region = screen.getByTestId('md-region')
    expect(region.textContent).toContain('Read the guide')
    expect(link()?.getAttribute('href')).toBe(guide)
  })
  it('the first of two definitions with one label wins, and labels match without regard to case', async () => {
    await show(large(`[GUIDE]: ${guide}`, '[guide]: https://example.com/second'))
    expect(link()?.getAttribute('href')).toBe(guide)
  })
  it('a definition-looking line inside a fenced block is not a definition, so the real one later still wins', async () => {
    const fenced = '```\n[guide]: https://example.com/fenced\n```'
    await show([ref, fenced, padding.repeat(17), `[guide]: ${guide}`].join('\n\n'))
    expect(link()?.getAttribute('href')).toBe(guide)
  })
  it('a fenced definition alone gives no link at all', async () => {
    await show([ref, padding.repeat(17), '```\n[guide]: https://example.com/fenced\n```'].join('\n\n'))
    expect(screen.getByTestId('md-region').textContent).toContain('Read the guide')
    expect(link()).toBeNull()
  })
  it('Source shows the chunk exactly as written, with no definitions added', async () => {
    await show(large(`[guide]: ${guide}`))
    fireEvent.click(screen.getByRole('button', { name: 'Source' }))
    const first = screen.getAllByTestId('md-source')[0] as HTMLElement
    expect(first.textContent).toBe(splitDoc(large(`[guide]: ${guide}`)).chunks[0]?.text)
    expect(first.textContent).not.toContain(guide)
  })
  it('focuses the selected heading after an underlined heading of the same level', async () => {
    await show('Preface\n=======\n\n# Setup\n\n# Install\n\n# Finish')
    fireEvent.click(screen.getByRole('button', { name: 'Contents' }))
    fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Setup' }))
    expect(document.activeElement?.textContent).toBe('Setup')
  })
  it('splitDoc lists underlined headings in order, not a rule after a blank line', () => {
    const { headings } = splitDoc('Preface\n=======\n\n# Setup\n\nSub\n---\n\n---\n\n# End')
    expect(headings.map((h) => [h.level, h.text])).toEqual([
      [1, 'Preface'],
      [1, 'Setup'],
      [2, 'Sub'],
      [1, 'End'],
    ])
  })
  it('explains retention removal when the Mac refuses a Markdown fetch', async () => {
    const att = mk('old.md', 'file', 'text/markdown')
    const handlers = new Map<string, (f: unknown) => void>()
    const fetchMedia = vi.fn()
    const c = {
      onFrame: (type: string, cb: (f: unknown) => void) => {
        handlers.set(type, cb)
        return () => handlers.delete(type)
      },
      fetchMedia,
    } as unknown as TalosClient
    vi.stubGlobal('fetch', async () => new Response(null, { status: 410 }))
    render(
      <ClientProvider client={c}>
        <MarkdownFileCard att={att} />
      </ClientProvider>,
    )
    await screen.findByTestId('media-fetching')
    expect(fetchMedia).toHaveBeenCalledWith(att.media_id)
    act(() =>
      handlers.get('error')?.({
        type: 'error',
        media_id: att.media_id,
        code: 'media_removed',
        message: 'Removed from this Mac after 30 days.',
      }),
    )
    expect(screen.getByRole('status').textContent).toContain('removed from your Mac after 30 days')
  })
})

describe('outline matches the drawn headings', () => {
  const dom = (html: string) => new DOMParser().parseFromString(html, 'text/html')
  it('Contents lists an underlined heading that starts with a digit', () => {
    const src = '2025 Roadmap\n============\n\ntext\n\nQ1 goals\n--------\n'
    expect(dom(renderMarkdown(src)).querySelectorAll('h1,h2')).toHaveLength(2)
    expect(splitDoc(src).headings.map((h) => h.text)).toEqual(['2025 Roadmap', 'Q1 goals'])
  })
  it('a numbered list item is not an underlined heading', () => {
    expect(splitDoc('1. item\n---\n').headings).toEqual([])
  })
  it('Contents keeps headings after a line that starts with an inline ```code```', () => {
    const src = '# One\n\n```js``` is how you start a fence.\n\n## Two\n\n## Three\n'
    expect(dom(renderMarkdown(src)).querySelectorAll('h1,h2')).toHaveLength(3)
    expect(splitDoc(src).headings.map((h) => h.text)).toEqual(['One', 'Two', 'Three'])
  })
})

describe('Contents ids match the drawn headings (#2007)', () => {
  const jump = async (src: string, name: string) => {
    await show(src)
    fireEvent.click(screen.getByRole('button', { name: 'Contents' }))
    fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name }))
    await act(async () => {})
    return document.activeElement?.textContent
  }
  it('jumps to the real heading, not one quoted above it', async () => {
    const src =
      '# Guide\n\n> ## Setup\n> (quoted from the old README)\n\n## Install\n\ntext\n\n## Setup\n\nreal setup\n'
    expect(await jump(src, 'Install')).toBe('Install')
  })
  it('a quoted heading with the same text as a later real one is skipped', async () => {
    expect(await jump('# Guide\n\n> ## Setup\n\n## Setup\n\nreal\n\n## Last\n', 'Setup')).toBe('Setup')
    expect(document.activeElement?.closest('blockquote')).toBeNull()
  })
  it('a list-item heading that Contents lists still gets its id', async () => {
    const src = '# Guide\n\n- step one\n\n  ## Nested\n\n  detail\n\n## Install\n\ntext\n'
    expect(await jump(src, 'Nested')).toBe('Nested')
  })
  it('the entry after a listed list-item heading keeps its id', async () => {
    const src = '# Guide\n\n- step one\n\n  ## Nested\n\n  detail\n\n## Install\n\ntext\n'
    expect(await jump(src, 'Install')).toBe('Install')
  })
  it('a list-item heading that Contents does not list does not shift the ids', async () => {
    expect(await jump('# Guide\n\n- ## Step\n\n## Install\n\ntext\n\n## Last\n', 'Install')).toBe('Install')
  })
  it('a label that differs from the drawn text (snake_case) still lands on its heading', async () => {
    expect(await jump('# Guide\n\n- ## Step\n\n## snake_case\n\n## Last\n', 'snakecase')).toBe('snake_case')
  })
  it('a label that differs from the drawn text (:shortcode:) still lands on its heading', async () => {
    const src = '# Guide\n\n- ## Step\n\n## :rocket: Launch\n\n## Last\n'
    expect(await jump(src, ':rocket: Launch')).toBe('🚀 Launch')
  })
  it('a heading whose label repeats later does not skip the ones between', async () => {
    expect(await jump('# G\n\n## a\\_b\n\n## Mid\n\n## a\\b\n\n## End\n', 'Mid')).toBe('Mid')
  })
})
