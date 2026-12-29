import { beforeAll, describe, expect, it } from 'vitest'
import { markdownPieces } from '../../src/features/threads/markdownPieces.ts'
import { parseFileRef } from '../../src/lib/fileRef.ts'
import { __loadMathForTests, renderMarkdown, sanitizeMarkdownHtml } from '../../src/lib/markdown.ts'

describe('file ref', () => {
  describe('parseFileRef', () => {
    it('normalizes inside the root and refuses to leave it', () => {
      expect(parseFileRef('a/../b/c.ts:2')).toEqual({ path: 'b/c.ts', line: 2 })
      expect(parseFileRef('../secret.txt')).toBeNull()
      expect(parseFileRef('a/../../x.ts')).toBeNull()
    })
  })
})

// 0.18: long Markdown is cut into pieces that are drawn one by one. These tests pin where it may cut (never inside a fence,
// table or list), that growing text keeps its earlier pieces, and that the pieces draw the same page as the whole text.
describe('markdown chunks', () => {
  const para = (n: number) => `Paragraph ${n}: ${'word '.repeat(60).trim()}.`
  const paras = (count: number, from = 0) => Array.from({ length: count }, (_, i) => para(from + i)).join('\n\n')

  describe('the pieces draw the same page as the whole text', () => {
    const doc = (n: number) =>
      [
        `# Title ${n}\nIntro with a [link](https://example.com/a), \`code\`, :tada: and a [ref link][r1].`,
        '- [ ] open task\n- [x] done task\n  - nested',
        '| a | b |\n|---|---|\n| 1 | 2 |',
        '```ts\nconst x = 1\n\n# not a heading\n```',
        '> quote\n>\n> ```\n> quoted code\n> ```',
        '1. one\n\n2. two',
        '$$x^2$$',
        '<b>looks like html</b>',
        '[r1]: https://example.com/ref "Title"',
        `${paras(9, n * 10)}\n`,
      ].join('\n\n')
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
  })
})

describe('markdown d34', () => {
  const dom = (html: string) => new DOMParser().parseFromString(html, 'text/html')

  // Audit D34: math renders instead of printing raw.
  describe('D34: math', () => {
    beforeAll(async () => {
      // First sight of a formula starts the lazy load; wait for it so the rest of the file sees MathML.
      renderMarkdown('$x$')
      await __loadMathForTests()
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
  })
})
