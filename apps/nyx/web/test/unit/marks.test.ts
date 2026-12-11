import { describe, expect, it } from 'vitest';
import { markSegments } from '#lib/marks.ts';

type M = [number, number][];
const bolds = (text: string, marks: unknown): string[] => markSegments(text, marks as M).filter((s) => s.bold).map((s) => s.text);
const joined = (text: string, marks: unknown): string => markSegments(text, marks as M).map((s) => s.text).join('');

describe('the match marks of a snippet: [start, end) in UTF-16 units', () => {
  it('splits the text into plain and bold parts, in order', () => {
    const t = 'Refunds over 500 need a second person.';
    expect(markSegments(t, [[0, 7], [13, 16]])).toEqual([
      { text: 'Refunds', bold: true }, { text: ' over ', bold: false }, { text: '500', bold: true }, { text: ' need a second person.', bold: false },
    ]);
  });
  it('no marks is the text in one plain part; no text is no parts', () => {
    expect(markSegments('Just words.', [])).toEqual([{ text: 'Just words.', bold: false }]);
    expect(markSegments('', [[0, 3]])).toEqual([]);
  });
  it('clamps a range to the text, and drops what is empty or backwards or not a number', () => {
    const t = 'abcdefghijkl';
    expect(bolds(t, [[-5, 3], [10, 999]])).toEqual(['abc', 'kl']);
    expect(bolds(t, [[5, 5], [7, 3], [Number.NaN, 4], [2, Number.POSITIVE_INFINITY], [20, 30], [-9, -2]])).toEqual([]);
  });
  it('sorts ranges that come in any order', () => {
    expect(bolds('abcdefghij', [[6, 8], [0, 2], [3, 4]])).toEqual(['ab', 'd', 'gh']);
  });
  it('merges ranges that overlap or touch', () => {
    expect(bolds('abcdefghij', [[0, 5], [3, 8]])).toEqual(['abcdefgh']);
    expect(bolds('abcdefghij', [[0, 3], [3, 5]])).toEqual(['abcde']);
    expect(bolds('abcdefghij', [[0, 9], [2, 4]])).toEqual(['abcdefghi']);
  });
  it('never splits a letter made of two units (an emoji): the range grows to hold it', () => {
    const t = 'a\u{1F600}b'; // a, a pair, b: length 4
    expect(bolds(t, [[2, 3]])).toEqual(['\u{1F600}']);
    expect(bolds(t, [[1, 2]])).toEqual(['\u{1F600}']);
    expect(bolds(t, [[0, 2]])).toEqual(['a\u{1F600}']);
    for (const s of markSegments(t, [[2, 3]])) expect(s.text).not.toMatch(/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/);
  });
  it('whatever the marks are, the parts put back together are the text', () => {
    const t = 'one two three four five six seven';
    for (const marks of [[], [[0, 3]], [[-1, 99]], [[4, 3], [2, 9], [8, 12]], [[0.5, 2.5]], 'x', null, [null, [1], ['a', 'b'], [1, 2, 3]]]) expect(joined(t, marks)).toBe(t);
  });
  it('a fraction is not a position, and is dropped', () => {
    expect(bolds('abcdef', [[0.5, 2.5], [3, 5]])).toEqual(['de']);
  });
  it('handles a great many marks without trouble, and keeps every character', () => {
    const t = 'x'.repeat(5_000);
    const marks: M = Array.from({ length: 50_000 }, (_, i) => [(i * 7) % 5_000, ((i * 7) % 5_000) + 2]);
    expect(joined(t, marks)).toBe(t);
  });
  it('is text only: markup in the snippet is just text in a part', () => {
    const t = '<b>x</b> & "q"';
    expect(markSegments(t, [[0, 3]])).toEqual([{ text: '<b>', bold: true }, { text: 'x</b> & "q"', bold: false }]);
  });
});
