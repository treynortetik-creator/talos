// @vitest-environment node
// A reply quote cut at 79 UTF-16 units must not end on half a surrogate pair (#864).
import { describe, expect, it } from 'vitest'
import { replyExcerpt } from '../src/lib/replyExcerpt.ts'

describe('replyExcerpt', () => {
  it('keeps short text as is', () => {
    expect(replyExcerpt('  hello\n world ')).toBe('hello world')
  })
  it('never splits an emoji at the cut', () => {
    const out = replyExcerpt(`${'a'.repeat(78)}🌙 and more text after`)
    expect(out.isWellFormed()).toBe(true)
    expect(out.endsWith('…')).toBe(true)
    expect(out.length).toBeLessThanOrEqual(80)
  })
  it('keeps an emoji that fits', () => {
    expect(replyExcerpt(`${'a'.repeat(77)}🌙${'b'.repeat(20)}`)).toBe(`${'a'.repeat(77)}🌙…`)
  })
})
