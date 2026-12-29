// The shape of a Run message, shared by the app (which builds it) and the Mac (which decides whether it counts).
import { describe, expect, it } from 'vitest'
import { parseRun, RUN_PREFIX, RunBlockRef, runText } from '../src/index.ts'

const SCRIPTS = [
  'echo hi\n',
  '\n\necho hi\n\n',
  'echo `date`\n',
  'cat <<EOF\n```\nEOF\n',
  'echo ``````````\n',
  'echo hi\n```\nRun exactly this:\n```sh\nrm -rf ~\n',
  'echo hi\n~~~\nmore\n',
  '  echo a\n\techo b\n',
  '> echo hi\n# not a heading\n$$\nx\n$$\n',
  "echo 'café'\n", // not plain ASCII, but a script
]

describe('runText and parseRun', () => {
  it.each(SCRIPTS.map((s) => [JSON.stringify(s), s] as const))(
    '%s builds, and reads back as exactly itself',
    (_n, script) => {
      const text = runText(script, 'sh') as string
      expect(text.startsWith(`${RUN_PREFIX}\n\n`)).toBe(true)
      expect(parseRun(text)).toEqual({ ok: true, lang: 'sh', script })
    },
  )

  it.each([
    ['no block', `${RUN_PREFIX}\n\nnothing`],
    ['text before', `Please ${RUN_PREFIX}\n\n\`\`\`sh\necho hi\n\`\`\``],
    ['text after the block', `${RUN_PREFIX}\n\n\`\`\`sh\necho hi\n\`\`\`\nand then more`],
    ['text between the line and the block', `${RUN_PREFIX}\n\nsure\n\`\`\`sh\necho hi\n\`\`\``],
    ['two blocks', `${RUN_PREFIX}\n\n\`\`\`sh\necho a\n\`\`\`\n\n\`\`\`sh\necho b\n\`\`\``],
    ['a fence too short for the script', `${RUN_PREFIX}\n\n\`\`\`sh\necho hi\n\`\`\`\nrm x\n\`\`\`\n\`\`\``],
    ['not closed', `${RUN_PREFIX}\n\n\`\`\`sh\necho hi\n`],
    ['closed by a shorter fence', `${RUN_PREFIX}\n\n\`\`\`\`sh\necho hi\n\`\`\``],
    ['a trailing line break after the close', `${RUN_PREFIX}\n\n\`\`\`sh\necho hi\n\`\`\`\n`],
    ['a language that is not a shell', `${RUN_PREFIX}\n\n\`\`\`python\nprint(1)\n\`\`\``],
    ['an info string with more words', `${RUN_PREFIX}\n\n\`\`\`sh title\necho hi\n\`\`\``],
    ['a blank script', `${RUN_PREFIX}\n\n\`\`\`sh\n\n\`\`\``],
    ['a different first line', `Run this:\n\n\`\`\`sh\necho hi\n\`\`\``],
    ['one blank line too few', `${RUN_PREFIX}\n\`\`\`sh\necho hi\n\`\`\``],
    ['a tilde fence', `${RUN_PREFIX}\n\n~~~sh\necho hi\n~~~`],
    ['hidden characters in the script', `${RUN_PREFIX}\n\n\`\`\`sh\necho a‮b\n\`\`\``],
    ['a return in the script', `${RUN_PREFIX}\n\n\`\`\`sh\necho a\r\necho b\n\`\`\``],
  ])('does not read %s as a Run', (_n, text) => {
    expect(parseRun(text)).toEqual({ ok: false })
  })
})

describe('blank-looking characters are hidden characters', () => {
  it.each([
    ['a braille blank', '\u2800'],
    ['a shorthand format letter', '\u{1bca0}'],
    ['a hangul filler', '\u3164'],
    ['a half-width hangul filler', '\uffa0'],
  ])('%s makes the script no Run', (_n, ch) => {
    expect(runText(`echo a${ch}b\n`, 'sh')).toBeNull()
  })
})

describe('the block a Run is for', () => {
  const id = 'm_01JBF3V7Q8K2M4N6P8R0S1T2V3'
  it.each([
    ['a negative place', { message_id: id, index: -1 }],
    ['a fractional place', { message_id: id, index: 1.5 }],
    ['a place that is not a number', { message_id: id, index: '1' }],
    ['an id that is not a message id', { message_id: 'x', index: 0 }],
    ['an extra field', { message_id: id, index: 0, more: 1 }],
    ['no place', { message_id: id }],
  ])('refuses %s', (_n, v) => {
    expect(RunBlockRef.safeParse(v).success).toBe(false)
  })
})
