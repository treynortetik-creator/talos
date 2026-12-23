import { describe, expect, it } from 'vitest'
import { parseFileRef } from '../../src/lib/fileRef.ts'
import { renderMarkdown } from '../../src/lib/markdown.ts'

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
