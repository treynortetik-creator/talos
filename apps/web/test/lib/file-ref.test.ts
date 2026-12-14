import { describe, expect, it } from 'vitest'
import { parseFileRef } from '../../src/lib/fileRef.ts'
import { renderMarkdown } from '../../src/lib/markdown.ts'

describe('parseFileRef', () => {
  it('reads a relative path with a line', () => {
    expect(parseFileRef('src/a.ts:12')).toEqual({ path: 'src/a.ts', line: 12 })
    expect(parseFileRef('./src/a.ts#L7-L9')).toEqual({ path: 'src/a.ts', line: 7 })
    expect(parseFileRef('src/a.ts:12:3')).toEqual({ path: 'src/a.ts', line: 12 })
    expect(parseFileRef('docs/x.md')).toEqual({ path: 'docs/x.md' })
  })
  it('normalizes inside the root and refuses to leave it', () => {
    expect(parseFileRef('a/../b/c.ts:2')).toEqual({ path: 'b/c.ts', line: 2 })
    expect(parseFileRef('../secret.txt')).toBeNull()
    expect(parseFileRef('a/../../x.ts')).toBeNull()
  })
  it('leaves web links, absolute paths and anchors alone', () => {
    for (const h of [
      'https://x.dev/a.ts',
      'mailto:a@b.c',
      '/etc/passwd.txt',
      '//h/a.ts',
      '#top',
      'javascript:alert(1).js',
      'README',
    ])
      expect(parseFileRef(h)).toBeNull()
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
  it('drops an out-of-root target to plain text', () => {
    expect(renderMarkdown('[a](../x.ts:1)')).not.toContain('data-md-file')
  })
})
