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
