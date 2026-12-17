import { describe, expect, it } from 'vitest'
import { codeFenceShare } from '../src/driving.ts'
import { speakableText } from '../src/speak.ts'

describe('nested code fences', () => {
  const msg = [
    'Here is the README to paste:',
    '````markdown',
    '# Setup',
    '```bash',
    'export TOKEN=abc123 && rm -rf build',
    '```',
    '````',
    'After that, run the tests and tell me what fails.',
  ].join('\n')
  it('read aloud skips the whole outer block and still reads the sentence after it', () => {
    const t = speakableText(msg).text
    expect(t).not.toContain('TOKEN')
    expect(t).toContain('After that, run the tests')
  })
  it('driving code share counts the whole outer block as code', () => {
    expect(codeFenceShare(msg)).toBeGreaterThan(0.4)
  })
  it('a shorter or info-string fence line does not close the block', () => {
    const t = speakableText('a\n```\ncode ``` x\n```js\nmore\n```\nback').text
    expect(t).toBe('a\nback')
  })
})
