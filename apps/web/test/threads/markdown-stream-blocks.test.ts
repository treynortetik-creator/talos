// Ported from t3code apps/web/src/components/chat/markdownStreamBlocks.test.ts, commit e783df70 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md).
// Changed from T3's: the blocks are drawn by this app's own renderer (lib/markdown.ts), and the check with math switched on is left out.
import { describe, expect, it } from 'vitest'
import { splitMarkdownBlocks } from '../../src/features/threads/markdownStreamBlocks.ts'
import { renderMarkdown } from '../../src/lib/markdown.ts'

// Whitespace between top-level blocks collapses in the rendered message.
const html = (source: string) => renderMarkdown(source).replace(/>\s+</g, '><').trim()

// The fence opens after the second block; the HTML in it is code.
const fencedHtmlAfterTwoBlocks = [
  'If x < y, continue.\n\nSelect this paragraph.\n\n```html\n<div>\n\n</div>\n```\n\nDone.',
  '## Edit `file`\n\nIntro\n\n```html\n<div id="edit-file">\n```\n\n[back](#edit-file)',
]

describe('splitMarkdownBlocks', () => {
  it.each([
    '# Title\n\nFirst paragraph with `code` and **bold**.\n\nSecond [link](https://example.com).',
    '## Step 1: Install\n\n## Step 1: Install\n\n[second](#step-1-install-1)',
    '- one\n- two\n\n- loose three\n\n  continued\n\nAfter the list.',
    '1. first\n\n2. second\n\nText\n\n3) restarted',
    '```ts\nconst a = 1;\n\n\nconst b = 2;\n```\n\nafter\n\n~~~\nx\n\n~~~~\n\ny\n~~~\n\nend',
    '> quote\n\n> another quote\n\n> [!NOTE]\n> alert',
    '| a | b |\n| - | - |\n| 1 | 2 |\n\nAfter the table.',
    'para\n\n    indented code\n\nnext',
    'Setext\n===\n\nnext\n---\n\n- [ ] task\n- [x] done',
    'intro\n\n★ Insight ─────\nfirst\n\n```\n─────\n```\n\n- point\n─────\n\nafter\n\n`★ Insight ─────`\nsecond\n`─────`\n\nend',
    '\\[\nx\n\ny\n\\]',
    '> quote\n★ Insight ───\n\n  ★ Insight ───\n───\n\noutside',
    'Note: <details><summary>More</summary>\n\nBody</details>',
    'See <DIV\nclass=x>\n\ninside',
    'Hi <center>x\n\nb</center> c',
    'See \\\\`a` <details>x `b`\n\nbody</details>',
    'See \\``a` <details>x `b`\n\nbody</details>',
    'Look at `foo\nbar` <details><summary>More</summary> `baz`\n\nHidden body</details>',
    'a ` b\nUse `<details>` x\n\nbody</details>',
    '## `foo`\n\ntext\n\n## **foo**\n\n[back](#foo-1)',
    '## `foo`\n\nSee <a id="foo">x</a>\n\n[foo](#foo)',
    'See <a id="foo">x</a>\n\n## `foo`\n\n[foo](#foo)',
    ...fencedHtmlAfterTwoBlocks,
    '## Install\n\n[Plugin](#install-1)\n\n- First line\nsecond line\n\n  ```sh\n  bun install\n\t```\n  ## Install',
    '## Install\n\n[Plugin](#install-1)\n\n- ```sh\n  bun install\n  ```\n  <h3>Install</h3>',
    '## Install\n\n[Plugin](#install-1)\n\n- item\n\n    ```sh\n    bun install\n  ```\n  <h3>Install</h3>',
    '## `foo`\n\ntext\n\n```html\n<p>\n```\n\n<a id="foo">x</a>\n\n[foo](#foo)',
    '- item\n\n  ```html\n  <p>\n<details>\n\nbody\n\n</details>',
    '★ Insight ───\n```html\n<details>\n\nbody\n```\n───\n\nafter',
    '## Review\n\nIntro\n\n- one\n- two\n-  \n\n- three\n-\n---',
  ])('renders each block as the whole text renders it, at every streamed prefix: %j', (text) => {
    for (let end = 0; end <= text.length; end++) {
      const source = text.slice(0, end)
      const blocks = splitMarkdownBlocks(source) ?? [source]
      expect(blocks.join('')).toBe(source)
      expect(blocks.map(html).join('')).toBe(html(source))
    }
  })

  it.each(['[ref]\n\n[ref]: /later', '<details>\n\nbody\n\n</details>', '$$\na\n\nb\n$$'])(
    'keeps text with document-wide syntax whole: %j',
    (text) => {
      expect(splitMarkdownBlocks(text)).toBeNull()
    },
  )
})
