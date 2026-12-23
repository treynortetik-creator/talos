// Which untagged blocks may be run (#1480). The rest of this file was culled in 6caec60c8; these cases pin the
// untagged-markup rule #1480 added.
import { describe, expect, it } from 'vitest'
import { runBlocks, runContextOf } from '../../src/features/threads/runBlock.ts'

describe('which blocks of a message can be run', () => {
  const run = (src: string) => runBlocks(src)

  it('shell commands can run, but other languages and indented blocks never get a button', () => {
    const b = run('```sh\na\n```\n\n```bash\nb\n```\n\n```zsh\nc\n```\n\n```shell\nd\n```\n\n```\ne\n```')
    expect(b.map((x) => x.runnable)).toEqual([true, true, true, true, true])
    const other = run('```python\nprint(1)\n```\n\n    indented\n\n```json\n{}\n```')
    expect(other.map((x) => x.runnable)).toEqual([false, false, false])
    expect(other.every((x) => x.blocked === undefined)).toBe(true) // no button and no note: it is not a script
  })

  it("gives an agent's message a Run button, but not one copied from an earlier chat", () => {
    const m = { author: 'agent', id: 'm_1', thread_id: 't' } as Parameters<typeof runContextOf>[0]
    expect(runContextOf(m)).toEqual({ threadId: 't', messageId: 'm_1' })
    expect(runContextOf({ ...m, imported: true })).toBeUndefined()
  })

  it.each([
    '\n  <unfinished',
    '#Title',
    '  - item',
    '* item',
    '| name | value |',
    'See <a href="/">home</a>',
    'First line\n<br/>',
    'End of section</div>',
    'Intro\n  ## Next steps',
    'Title\n===',
  ])('skips untagged markup without a Run warning: %j', (body) => {
    const [block] = run(`~~~\n${body}\n~~~`)
    expect(block?.runnable).toBe(false)
    expect(block?.blocked).toBeUndefined()
  })

  it.each(['git status', '\n  ./build --fast', 'cat < input | sort > output', 'echo "# heading"\npwd'])(
    'keeps one-tap Run on untagged commands: %j',
    (body) => {
      expect(run(`~~~\n${body}\n~~~`)[0]).toMatchObject({ runnable: true, oneTap: true })
    },
  )

  it.each(['sh', 'bash', 'zsh', 'shell', 'console'])('trusts the explicit %s tag even with markup', (lang) => {
    expect(run(`~~~${lang}\n# Example\necho "<b>hi</b>"\n~~~`)[0]?.runnable).toBe(true)
  })
})
