// @vitest-environment node
// A reply quote cut at 79 UTF-16 units must not end on half a surrogate pair (#864).
import { describe, expect, it } from 'vitest'
import { replyExcerpt } from '../src/lib/replyExcerpt.ts'

describe('replyExcerpt', () => {
  it('never splits an emoji at the cut', () => {
    const out = replyExcerpt(`${'a'.repeat(78)}🌙 and more text after`)
    expect(out.isWellFormed()).toBe(true)
    expect(out.endsWith('…')).toBe(true)
    expect(out.length).toBeLessThanOrEqual(80)
  })
  it('drops the marks of a formatted message', () => {
    const table = '| Hotel | Nightly |\n| --- | --- |\n| Alto | 120 |'
    expect(replyExcerpt(`### Hotel comparison\n\n${table}`, 'markdown')).toBe('Hotel comparison')
    expect(
      replyExcerpt('## Book these first\n\n- **Train** to `Porto`\n- [Hotel](https://example.com)', 'markdown'),
    ).toBe('Book these first Train to Porto Hotel')
    expect(replyExcerpt(table, 'markdown')).toBe('Hotel · Nightly Alto · 120')
    expect(replyExcerpt('```sh\nls | wc -l\n```', 'markdown')).toBe('ls | wc -l')
  })
})
