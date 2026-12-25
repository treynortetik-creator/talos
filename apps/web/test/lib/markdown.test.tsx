import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Markdown } from '../../src/features/threads/Markdown.tsx'
import { markdownPieces } from '../../src/features/threads/markdownPieces.ts'
import { runBlocks } from '../../src/features/threads/runBlock.ts'
import { parseFileRef } from '../../src/lib/fileRef.ts'
import { __loadMathForTests, renderMarkdown, sanitizeMarkdownHtml } from '../../src/lib/markdown.ts'
import { splitMarkdown } from '../../src/lib/markdownChunks.ts'

describe('file ref', () => {
  describe('parseFileRef', () => {
    it('normalizes inside the root and refuses to leave it', () => {
      expect(parseFileRef('a/../b/c.ts:2')).toEqual({ path: 'b/c.ts', line: 2 })
      expect(parseFileRef('../secret.txt')).toBeNull()
      expect(parseFileRef('a/../../x.ts')).toBeNull()
    })
  })

  describe('relative links in a reply', () => {
    it('become a file reference, not an external link', () => {
      const html = renderMarkdown('see [a](src/a.ts:12) and [w](https://x.dev)')
      expect(html).toContain('data-md-file="src/a.ts"')
      expect(html).toContain('data-md-line="12"')
      expect(html).not.toContain('href="src/a.ts')
      expect(html).toContain('href="https://x.dev"')
    })
  })
})

// 0.18: long Markdown is cut into pieces that are drawn one by one. These tests pin where it may cut (never inside a fence,
// table or list), that growing text keeps its earlier pieces, and that the pieces draw the same page as the whole text.
describe('markdown chunks', () => {
  const para = (n: number) => `Paragraph ${n}: ${'word '.repeat(60).trim()}.`
  const paras = (count: number, from = 0) => Array.from({ length: count }, (_, i) => para(from + i)).join('\n\n')
  const fenceCount = (text: string) => text.split('\n').filter((l) => /^ {0,3}(`{3,}|~{3,})/.test(l)).length

  describe('splitMarkdown: where it cuts', () => {
    it('never cuts inside a backtick, longer backtick or tilde fence', () => {
      const body = Array.from({ length: 200 }, (_, i) => `line ${i} of the code\n\n# not a heading ${i}`).join('\n')
      for (const [open, close] of [
        ['```sh', '```'],
        ['````md', '````'],
        ['~~~', '~~~'],
      ] as const) {
        const inner = open.startsWith('````') ? `${body}\n\`\`\`\nstill inside` : body
        const text = `${paras(3)}\n\n${open}\n${inner}\n${close}\n\n${paras(3, 10)}`
        const { chunks } = splitMarkdown(text)
        expect(chunks.length).toBeGreaterThan(1)
        const holding = chunks.filter((c) => c.text.includes(`${open}\n`))
        expect(holding).toHaveLength(1)
        expect(holding[0]?.text).toContain(`\n${close}`)
        expect(holding[0]?.text.split('\n').at(-1)).not.toBe(open)
        expect(holding[0]?.text).toContain('line 199 of the code')
        expect(chunks.map((c) => c.text).join('\n')).toBe(text)
      }
    })
  })

  describe('splitMarkdown: growing text', () => {
    it('keeps every earlier piece when more text is appended, and an open fence stays in the last piece', () => {
      const lines =
        `${paras(60)}\n\n\`\`\`sh\n${Array.from({ length: 400 }, (_, i) => `echo ${i}`).join('\n')}\n\`\`\`\n\n${paras(30, 90)}`.split(
          '\n',
        )
      let previous: readonly string[] = []
      for (let end = 1; end <= lines.length; end += 7) {
        const text = lines.slice(0, end).join('\n')
        const texts = splitMarkdown(text).chunks.map((c) => c.text)
        // every piece but the last is fixed once a later piece exists
        for (let i = 0; i < previous.length - 1; i++) expect(texts[i]).toBe(previous[i])
        const open = fenceCount(text) % 2 === 1
        if (open) expect(texts.at(-1)).toContain('```sh')
        previous = texts
      }
    })
  })

  describe('the pieces draw the same page as the whole text', () => {
    const doc = (n: number) =>
      [
        `# Title ${n}`,
        'Intro with a [link](https://example.com/a), `code`, :tada: and a [ref link][r1].',
        '',
        '- [ ] open task',
        '- [x] done task',
        '  - nested',
        '',
        '| a | b |',
        '|---|---|',
        '| 1 | 2 |',
        '',
        '```ts',
        'const x = 1',
        '',
        '# not a heading',
        '```',
        '',
        '> quote',
        '>',
        '> ```',
        '> quoted code',
        '> ```',
        '',
        '1. one',
        '',
        '2. two',
        '',
        '$$x^2$$',
        '',
        '<b>looks like html</b>',
        '',
        '[r1]: https://example.com/ref "Title"',
        '',
        paras(9, n * 10),
        '',
      ].join('\n')
    const norm = (html: string) => html.replace(/>\s+</g, '><').replace(/\s+$/g, '')

    it('matches renderMarkdown of the whole text for 12 documents', () => {
      for (let n = 0; n < 12; n++) {
        const text = Array.from({ length: 3 }, (_, i) => doc(n * 3 + i)).join('\n')
        const pieces = markdownPieces(text, 1024) ?? []
        expect(pieces.length).toBeGreaterThan(2)
        const joined = pieces.map((p) => renderMarkdown(p.text)).join('')
        // the one allowed difference: a link definition is copied into every piece, and a definition draws nothing
        expect(norm(joined)).toBe(norm(renderMarkdown(text)))
      }
    })

    it('resolves a reference link in a later piece from a definition in an earlier one', () => {
      const text = `[late]: https://example.com/late\n\n${paras(30)}\n\nSee [late] here.`
      const pieces = markdownPieces(text, 1024) ?? []
      const html = pieces.map((p) => renderMarkdown(p.text)).join('')
      expect(html).toContain('<a href="https://example.com/late"')
    })
  })
})

describe('markdown 2003', () => {
  const dom = (html: string) => new DOMParser().parseFromString(html, 'text/html')

  it('a code span is not eaten by a $ earlier on the line', () => {
    const d = dom(renderMarkdown('The fee is $5; `$?` holds the exit code.'))
    expect(d.querySelector('code')?.textContent).toBe('$?')
  })
})

describe('markdown 2004', () => {
  const dom = (html: string) => new DOMParser().parseFromString(html, 'text/html')

  it('a "$$x$$ text" line does not swallow the rest of the message', () => {
    const src = '$$E=mc^2$$ is the famous one.\n\nTo see your shell PID:\n\n```sh\necho $$\n```\n'
    const d = dom(renderMarkdown(src))
    expect(d.querySelector('pre code')?.textContent).toBe('echo $$\n')
    expect(runBlocks(src)[0]?.script).toBe('echo $$\n')
  })
})

describe('markdown d34', () => {
  const dom = (html: string) => new DOMParser().parseFromString(html, 'text/html')

  // Audit D34: task lists and math render instead of printing raw.
  describe('D34: task lists', () => {
    it('draw a glyph and the text, never an input', () => {
      const html = renderMarkdown('- [ ] write the brief\n- [x] book the room\n- [X] send it\n- plain')
      const d = dom(html)
      expect(d.querySelectorAll('input')).toHaveLength(0)
      const items = [...d.querySelectorAll('li')]
      expect(items.map((li) => li.textContent?.trim())).toEqual([
        '\u2610 write the brief',
        '\u2611 book the room',
        '\u2611 send it',
        'plain',
      ])
      expect(items[0]?.className).toContain('md-task-open')
      expect(items[1]?.className).toContain('md-task-done')
      expect(items[3]?.className).toBe('')
      expect(html).not.toContain('[ ]')
      expect(html).not.toContain('[x]')
    })
  })

  describe('D34: math', () => {
    beforeAll(async () => {
      // First sight of a formula starts the lazy load; wait for it so the rest of the file sees MathML.
      renderMarkdown('$x$')
      await __loadMathForTests()
    })

    it('renders inline and display formulas as MathML', () => {
      const d = dom(renderMarkdown('Area is $\\pi r^2$ and\n\n$$\\frac{a}{b} = \\sqrt{2}$$\n\ndone'))
      const maths = d.querySelectorAll('math')
      expect(maths).toHaveLength(2)
      expect(maths[0]?.getAttribute('display')).not.toBe('block')
      expect(maths[1]?.getAttribute('display')).toBe('block')
      expect(d.querySelectorAll('mfrac, msqrt, msup').length).toBeGreaterThanOrEqual(3)
      expect(d.body.textContent).not.toContain('\\frac')
    })

    it('leaves money and escaped dollars alone', () => {
      const d = dom(renderMarkdown('It costs $5 and $10 today, or \\$x\\$ literally.'))
      expect(d.querySelectorAll('math')).toHaveLength(0)
      expect(d.body.textContent).toContain('$5 and $10')
      expect(d.body.textContent).toContain('$x$')
    })

    it('carries no style attribute, no href and no element outside the MathML allow-list, whatever TeX asks for', () => {
      const hostile = [
        '$\\href{javascript:alert(1)}{x}$',
        '$\\url{https://evil.example}$',
        '$\\includegraphics{https://evil.example/a.png}$',
        '$\\htmlClass{x}{y}$',
        '$\\htmlStyle{color:red}{y}$',
        '$\\htmlId{x}{y}$',
        '$\\htmlData{a=b}{y}$',
        '$\\color{red}{x} \\textcolor{blue}{y} \\colorbox{red}{z} \\fcolorbox{red}{blue}{z}$',
        '$$\\begin{pmatrix}a&b\\\\c&d\\end{pmatrix}\\boxed{x}\\cancel{y}$$',
        '$\\rule{9999em}{9999em}$',
        '$\\mathchoice{a}{b}{c}{d}\\unicode{x41}\\char"41$',
        '$\\def\\a{\\a\\a}\\a$',
      ]
      for (const src of hostile) {
        const html = renderMarkdown(src)
        const d = dom(html)
        for (const el of d.body.querySelectorAll('*')) {
          const tag = el.tagName.toLowerCase()
          expect(['p', 'code', 'a', 'span', 'math'].includes(tag) || /^m[a-z]+$/.test(tag), `${src} -> <${tag}>`).toBe(
            true,
          )
          // style survives only on MathML, and only as plain box properties
          const style = el.getAttribute('style') ?? ''
          if (style) expect(/^m/.test(tag), `${src} style on <${tag}>`).toBe(true)
          expect(style, `${src} style value`).toMatch(/^(?:(?:padding|border)[a-z-]*:[0-9a-z.\s#+-]+;?)*$/i)
          if (tag !== 'a') expect(el.hasAttribute('href'), `${src} href on <${tag}>`).toBe(false)
          for (const a of el.getAttributeNames())
            expect(a.startsWith('on') || a.includes(':'), `${src} ${a}`).toBe(false)
        }
        expect(d.querySelectorAll('img, script, style, svg, iframe, a[href^="javascript"]')).toHaveLength(0)
        // the TeX of a refused formula may show as text; it must never be an attribute value
        expect(html).not.toMatch(/(?:href|src|action|xlink:href)=["']?(?:javascript:|https?:\/\/evil)/i)
      }
    })
  })

  describe('D34: the allow-list itself, fed hostile HTML directly', () => {
    const hostile = [
      '<math><mi href="https://evil.example">x</mi></math>',
      '<math><mi xlink:href="javascript:alert(1)">x</mi></math>',
      '<math><maction actiontype="statusline" xlink:href="javascript:alert(1)">x<mtext>y</mtext></maction></math>',
      '<math><mglyph src="https://evil.example/a.png"></mglyph></math>',
      '<math><mi style="background:url(https://evil.example)">x</mi></math>',
      '<math onload="alert(1)"><mi onclick="alert(2)">x</mi></math>',
      '<math><annotation-xml encoding="text/html"><img src=x onerror=alert(1)></annotation-xml></math>',
      '<math><semantics><annotation encoding="application/x-tex">x</annotation></semantics></math>',
      '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>',
      '<math><mtext><style><img title="</style><img src=x onerror=alert(1)>">',
      '<math><mi><svg onload=alert(1)></svg></mi></math>',
      '<math><mi><script>alert(1)</script></mi></math>',
      '<math><mi><a href="javascript:alert(1)">x</a></mi></math>',
      '<math><mi><iframe src="//evil.example"></iframe></mi></math>',
      '<math><mo form=prefix lspace="1em" data-x="y" id="gone">(</mo></math>',
    ]
    for (const src of hostile) {
      it(`is inert: ${src.slice(0, 70)}`, () => {
        const out = sanitizeMarkdownHtml(src)
        const d = dom(out)
        expect(
          d.querySelectorAll('script, iframe, svg, style, img, maction, mglyph, annotation, annotation-xml, semantics'),
        ).toHaveLength(0)
        for (const el of d.body.querySelectorAll('*')) {
          expect(el.getAttribute('style') ?? '').toBe('')
          if (el.tagName !== 'A') expect(el.hasAttribute('href')).toBe(false)
          for (const a of el.getAttributeNames())
            expect(a.startsWith('on') || a.includes(':') || a === 'id' || a.startsWith('data-'), a).toBe(false)
        }
        expect(out).not.toMatch(/javascript:|evil\.example|onerror|onload/i)
      })
    }

    it('keeps box styles on MathML, drops everything else, and refuses huge or negative-huge lengths', () => {
      const out = sanitizeMarkdownHtml(
        '<p style="padding:3pt">no</p>' +
          '<math><mrow style="padding:3pt;border:1px solid;background:url(https://evil.example/x);position:fixed;top:0"><mi>x</mi></mrow>' +
          '<mpadded voffset="-300em" height="-300em" depth="+300em" width="2em" style="padding:0 0 300em 0"><mi>y</mi></mpadded>' +
          '<mpadded voffset="-3em" style="padding:0 0 3em 0"><mi>z</mi></mpadded></math>',
      )
      const d = dom(out)
      expect(d.querySelector('p')?.hasAttribute('style')).toBe(false)
      expect(d.querySelector('mrow')?.getAttribute('style')).toBe('padding:3pt;border:1px solid')
      const [big, ok] = [...d.querySelectorAll('mpadded')]
      for (const a of ['voffset', 'height', 'depth']) expect(big?.hasAttribute(a), a).toBe(false)
      expect(big?.getAttribute('width')).toBe('2em')
      expect(big?.hasAttribute('style')).toBe(false)
      expect(ok?.getAttribute('voffset')).toBe('-3em')
      expect(ok?.getAttribute('style')).toBe('padding:0 0 3em 0')
      expect(out).not.toMatch(/evil|fixed|position/)
    })

    it('keeps legitimate MathML', () => {
      const out = sanitizeMarkdownHtml(
        '<math display="block"><mfrac><mi>a</mi><mn>2</mn></mfrac><mo form="prefix" stretchy="true">(</mo></math>',
      )
      const d = dom(out)
      expect(d.querySelector('math')?.getAttribute('display')).toBe('block')
      expect(d.querySelector('mfrac')).not.toBeNull()
      expect(d.querySelector('mo')?.getAttribute('stretchy')).toBe('true')
    })
  })

  describe('D34: display formulas, shell variables and what TeX may draw', () => {
    beforeAll(async () => {
      renderMarkdown('$x$')
      await __loadMathForTests()
    })
    const mathCount = (src: string) => dom(renderMarkdown(src)).querySelectorAll('math').length

    it('a $$ block right after a line of text is a formula, not raw dollars', () => {
      const d = dom(renderMarkdown('The formula is:\n$$\nE = mc^2\n$$\nand more'))
      expect(d.querySelectorAll('math[display="block"]')).toHaveLength(1)
      expect(d.body.textContent).not.toContain('$$')
      expect(d.body.textContent).toContain('The formula is:')
      expect(d.body.textContent).toContain('and more')
      // a block of its own between two paragraphs, not a formula squeezed into one with line breaks around it
      expect(d.querySelector('math')?.closest('p')).toBeNull()
      expect([...d.querySelectorAll('p')].map((p) => p.textContent?.trim())).toEqual(['The formula is:', 'and more'])
    })

    it('shell variables are not maths', () => {
      for (const src of ['run $HOME/$USER now', 'PATH=$HOME/bin:$PATH', 'echo "$A and $B"']) {
        const d = dom(renderMarkdown(src))
        expect(d.querySelectorAll('math'), src).toHaveLength(0)
        expect(d.body.textContent?.trim(), src).toBe(src)
      }
      // a real formula next to one still works
      expect(mathCount('use $HOME/$USER where $x^2$ holds')).toBe(1)
    })

    it('TeX cannot paint outside its message', () => {
      for (const src of [
        '$\\raisebox{-300em}{PAINTED}$',
        '$\\rule[-300em]{1em}{1em}$',
        '$\\raisebox{300em}{UP}$',
        '$\\vphantom{\\rule{1em}{-500em}}$',
      ]) {
        const html = renderMarkdown(src)
        for (const m of html.matchAll(/(?:voffset|height|depth|padding[a-z-]*)[=:]"?([^";]+)/g)) {
          for (const n of (m[1] ?? '').matchAll(/(-?[\d.]+)em/g))
            expect(Math.abs(Number(n[1])), `${src} ${m[0]}`).toBeLessThanOrEqual(20)
        }
      }
      // a small raise still works
      expect(renderMarkdown('$\\raisebox{-2em}{ok}$')).toContain('voffset="-2em"')
    })
  })

  describe('D34: raw HTML in the text is still escaped, not parsed', () => {
    it('a typed <math> tag is text', () => {
      const d = dom(renderMarkdown('<math><mi onclick=alert(1)>x</mi></math>'))
      expect(d.querySelectorAll('math, mi')).toHaveLength(0)
    })
  })
})

// 0.18 in the real component: a short reply is drawn exactly as before; a long one is drawn in pieces inside the one prose box.
describe('markdown chunks', () => {
  afterEach(cleanup)

  const para = (n: number) => `Paragraph ${n}: ${'word '.repeat(60).trim()}.`
  const paras = (count: number, from = 0) => Array.from({ length: count }, (_, i) => para(from + i)).join('\n\n')
  const code = (n: number) => `\`\`\`sh\necho ${n}\n\`\`\``

  describe('Markdown in pieces', () => {
    it('draws a long reply as pieces inside the one prose box, each code block with one Copy button', () => {
      const text = `${paras(30)}\n\n${code(1)}\n\n${paras(30, 40)}\n\n${code(2)}\n\n${paras(30, 80)}\n\n${code(3)}`
      const { container } = render(<Markdown text={text} />)
      expect(container.querySelectorAll('.prose-talos')).toHaveLength(1)
      const pieces = container.querySelectorAll('.prose-talos > [data-md-chunk]')
      expect(pieces.length).toBeGreaterThan(2)
      expect(container.querySelectorAll('pre')).toHaveLength(3)
      expect(container.querySelectorAll('[data-copy-code]')).toHaveLength(3)
      expect(container.textContent).toContain('Paragraph 0:')
      expect(container.textContent).toContain('Paragraph 109:')
    })
  })
})

// Wrapping long lines: a per-device default plus a local override on a source view and on a chat fence.
describe('code wrap', () => {
  beforeEach(() => localStorage.clear())
  afterEach(cleanup)

  const TOKEN = 'x'.repeat(400)

  describe('Markdown fence wrap', () => {
    it('a fence gets a Wrap button that toggles wrapping and leaves the copied text alone', () => {
      const { container } = render(<Markdown text={`\`\`\`\n${TOKEN}\n\`\`\``} />)
      const pre = container.querySelector('pre') as HTMLElement
      expect(pre.hasAttribute('data-wrap')).toBe(false)
      fireEvent.click(container.querySelector('[data-wrap-code]') as HTMLElement)
      expect(pre.hasAttribute('data-wrap')).toBe(true)
      expect(pre.textContent).toContain(TOKEN)
    })
  })
})
