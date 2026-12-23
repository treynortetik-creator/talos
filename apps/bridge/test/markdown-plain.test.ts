import { describe, expect, test } from 'bun:test'
import { markdownToPlain } from '../src/markdown-plain.ts'

describe('markdownToPlain', () => {
  test('strips emphasis markers', () => {
    expect(markdownToPlain('a **bold** and *it* and __b2__ and _i2_ and ~~gone~~ and ***both***')).toBe(
      'a bold and it and b2 and i2 and gone and both',
    )
  })
  test('links become "text (url)", bare-url links collapse', () => {
    expect(markdownToPlain('see [the **docs**](https://x.test/a_b_c) ok')).toBe(
      'see the docs (https://x.test/a_b_c) ok',
    )
    expect(markdownToPlain('[https://x.test](https://x.test)')).toBe('https://x.test')
  })
})
