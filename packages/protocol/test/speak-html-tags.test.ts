import { describe, expect, it } from 'vitest'
import { speakableText } from '../src/speak.ts'

const say = (md: string) => speakableText(md).text

// Review points on #1970 (three earlier cloud patches were rejected): prose with < and > is kept, every real tag is
// still stripped (bare attributes, spaced "=", JSX props, custom elements), and no input makes the matcher slow.
describe('angle brackets in prose are read aloud', () => {
  it.each([
    ['Retry while count<limit and the size>0, then stop.', 'limit and the size'],
    ['returns a Map<string, number> of totals', 'string, number'],
    ['if a<b and c>d', 'b and c'],
    ['a Set<T> of keys', 'Set<T>'],
    ['a Vec<u8> buffer', 'Vec<u8>'],
    ['copy to <branch> now', '<branch>'],
    ['sent to <owner> today', '<owner>'],
    ['x<b and c>d', 'b and c'],
  ])('keeps %j', (input, kept) => {
    expect(say(input)).toContain(kept)
  })
})

describe('real HTML tags are still dropped', () => {
  it.each([
    ['Hi <b>there</b> <a href="x">link</a><br/> ok', 'Hi there link ok'],
    ['<details open><summary>Logs</summary>x</details>', 'Logs x'],
    ['<input type="checkbox" checked> done', 'done'],
    ['<video controls src="a.mp4"></video> clip', 'clip'],
    ['<cite>A</cite> <var>x</var> <tt>y</tt>z<wbr>w', 'A x y z w'],
    ['<a href = "x">go</a>', 'go'],
    ['<img src="a.png" alt> hi', 'hi'],
    ['<span aria-hidden>x</span>', 'x'],
    ['<td colspan=2 nowrap>x', 'x'],
    ['<div {...props}>x</div>', 'x'],
    ['<my-el data-x="1">e</my-el> <my-widget>w</my-widget>', 'e w'],
    ['<Foo bar="1">x</Foo>', 'x'],
    ['a<Foo />b', 'a b'],
    ['<menu>m</menu> <slot>s</slot> <marquee>q</marquee> <nobr>n</nobr> <math>x</math>', 'm s q n x'],
  ])('%j', (input, spoken) => {
    expect(say(input)).toBe(spoken)
  })
})

describe('no input makes the tag matcher slow', () => {
  // A time limit in milliseconds would flake on a loaded runner, so each hostile input is compared with plain text of
  // the same length, run just before it. A matcher that backtracks is far slower than that; a linear one is not.
  const cost = (md: string): number => {
    const start = performance.now()
    speakableText(md)
    return performance.now() - start
  }
  const n = 200_000 // the longest message the speaker reads (SPEAK_INPUT_CAP)
  const hostile: [string, string][] = [
    ['a long hyphen run', `See a<b${'-'.repeat(n)} and done.`],
    ['an unclosed custom name', `<my-${'-a'.repeat(n / 2)}`],
    ['hyphenated words, never closed', `<state-of-the-art-${'x-'.repeat(n / 2)}thing and stop.`],
    ['repeated open braces', '<div {'.repeat(n / 6)],
    ['repeated open braces after an attribute', '<div a {'.repeat(n / 8)],
    ['repeated openers with no end', '<div '.repeat(n / 5)],
    ['repeated one-letter openers', '<b a=1 '.repeat(n / 7)],
  ]
  it.each(hostile)('%s', (_name, md) => {
    cost('x'.repeat(md.length)) // warm up
    const plain = Math.max(cost('x'.repeat(md.length)), 1)
    expect(cost(md)).toBeLessThan(plain * 10 + 200)
  })
})
