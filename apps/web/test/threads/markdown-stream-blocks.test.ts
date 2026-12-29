// Ported from t3code apps/web/src/components/chat/markdownStreamBlocks.test.ts, commit e783df70 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md).
// Changed from T3's: the blocks are drawn by this app's own renderer (lib/markdown.ts), and the check with math switched on is left out.
import { describe, expect, it } from 'vitest'
import { splitMarkdownBlocks } from '../../src/features/threads/markdownStreamBlocks.ts'
import { renderMarkdown } from '../../src/lib/markdown.ts'

// Whitespace between top-level blocks collapses in the rendered message.
const html = (source: string) => renderMarkdown(source).replace(/>\s+</g, '><').trim()

describe('splitMarkdownBlocks', () => {
  it('keeps the original text and rendering as a code fence streams in', () => {
    const text = 'First.\n\nNext.\n\n```html\n<div>\n\n</div>\n```\n\nDone.'

    expect(splitMarkdownBlocks(text)?.length).toBeGreaterThan(1)
    for (let end = 0; end <= text.length; end++) {
      const source = text.slice(0, end)
      const blocks = splitMarkdownBlocks(source) ?? [source]
      expect(blocks.join('')).toBe(source)
      expect(blocks.map(html).join('')).toBe(html(source))
    }
  })
})
