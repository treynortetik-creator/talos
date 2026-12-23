// 0.18: long Markdown is cut into pieces that are drawn one by one. These tests pin where it may cut (never inside a fence,
// table or list), that growing text keeps its earlier pieces, and that the pieces draw the same page as the whole text.
import { describe, expect, it } from 'vitest'
import { markdownPieces } from '../../src/features/threads/markdownPieces.ts'
import { renderMarkdown } from '../../src/lib/markdown.ts'
import { splitMarkdown } from '../../src/lib/markdownChunks.ts'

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
