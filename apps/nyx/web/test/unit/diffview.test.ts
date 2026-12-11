import { describe, expect, it } from 'vitest';
import { TOO_LARGE, diffPanels, firstChange, lineOps, panelsFrom, parseUnified, unifiedPanels, withContext } from '#lib/diffview.ts';
import { unified } from '../mock/reviews.ts';

const text = (rows: { segs: { text: string }[] }[]): string[] => rows.map((r) => r.segs.map((s) => s.text).join(''));
const marked = (rows: { segs: { text: string; mark: boolean }[] }[]): string[] => rows.flatMap((r) => r.segs.filter((s) => s.mark).map((s) => s.text));

describe('the difference of two texts, line by line', () => {
  it('has nothing to say of the same text', () => {
    expect(lineOps('a\nb\n', 'a\nb\n')?.every((o) => o.t === ' ')).toBe(true);
  });
  it('finds the line that went and the line that came', () => {
    expect(lineOps('a\nb\nc', 'a\nB\nc')).toEqual([{ t: ' ', s: 'a' }, { t: '-', s: 'b' }, { t: '+', s: 'B' }, { t: ' ', s: 'c' }]);
  });
  it('a line added or taken out at the end', () => {
    expect(lineOps('a', 'a\nb')).toEqual([{ t: ' ', s: 'a' }, { t: '+', s: 'b' }]);
    expect(lineOps('a\nb', 'a')).toEqual([{ t: ' ', s: 'a' }, { t: '-', s: 'b' }]);
  });
  it('does not work out what is too big', () => {
    const big = Array.from({ length: 5001 }, (_, i) => `line ${i}`).join('\n');
    expect(lineOps(big, 'x')).toBeNull();
    expect(diffPanels(big, 'x')).toBeNull();
  });
});

describe('the two panels', () => {
  it('cross out what is only in the old text and underline what is only in the new', () => {
    const p = diffPanels('If a box arrives damaged, ask the customer to describe it by phone.', 'If a box arrives damaged, ask the customer to send one photo.')!;
    expect(p.left).toHaveLength(1);
    expect(p.left[0]?.kind).toBe('gone');
    expect(p.right[0]?.kind).toBe('new');
    expect(marked(p.left)).toEqual(['describe it by phone.']);
    expect(marked(p.right)).toEqual(['send one photo.']);
    // the words that did not change are not marked
    expect(text(p.left)[0]).toBe('If a box arrives damaged, ask the customer to describe it by phone.');
    expect(p.removed).toBe(1);
    expect(p.added).toBe(1);
  });
  it('marks a whole line that has no partner', () => {
    const p = diffPanels('a\nb\nc', 'a\nc')!;
    expect(p.left.map((r) => r.kind)).toEqual(['same', 'gone', 'same']);
    expect(marked(p.left)).toEqual(['b']);
    expect(p.right.map((r) => r.kind)).toEqual(['same', 'same']);
    const q = diffPanels('a\nc', 'a\nb\nc')!;
    expect(marked(q.right)).toEqual(['b']);
  });
  it('a change of spaces alone still marks the line (a change is never left unsaid)', () => {
    const p = diffPanels('one  two', 'one two')!;
    expect(p.left[0]?.segs.some((s) => s.mark)).toBe(true);
    expect(p.right[0]?.segs.some((s) => s.mark)).toBe(true);
  });
  it('keeps three lines either side of a change and says where lines were left out', () => {
    const old = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    const neu = [...old];
    neu[5] = 'changed five';
    neu[25] = 'changed twenty-five';
    const p = diffPanels(old.join('\n'), neu.join('\n'))!;
    expect(p.left.map((r) => r.kind)).toEqual(['same', 'same', 'same', 'gone', 'same', 'same', 'same', 'gap', 'same', 'same', 'same', 'gone', 'same', 'same', 'same']);
    expect(text(p.left)[0]).toBe('line 2');
  });
  it('is the same on both sides for the lines that did not change', () => {
    const p = diffPanels('a\nb\nc\nd\ne', 'a\nb\nX\nd\ne')!;
    expect(text(p.left).filter((_, i) => p.left[i]?.kind === 'same')).toEqual(text(p.right).filter((_, i) => p.right[i]?.kind === 'same'));
  });
  it('withContext leaves a text that did not change with no rows', () => {
    expect(withContext([{ t: ' ', s: 'a' }, { t: ' ', s: 'b' }])).toEqual([]);
  });
  it('pairs runs of different lengths whole (no guess at which words belong together)', () => {
    const p = panelsFrom([{ t: '-', s: 'a b' }, { t: '+', s: 'x' }, { t: '+', s: 'y' }]);
    expect(marked(p.left)).toEqual(['a b']);
    expect(marked(p.right)).toEqual(['x', 'y']);
  });
});

describe("the core's unified diff", () => {
  const diff = '--- base (version 4)\n+++ proposed\n@@ -1,3 +1,3 @@\n Refunds over 500.\n-Refunds over 500 need a second person.\n+Refunds over 800 need a second person.\n Who: Ana, Ben.\n@@ -20,2 +20,2 @@\n-old tail\n+new tail\n';
  it('is read hunk by hunk, with a gap between two', () => {
    expect(parseUnified(diff)).toEqual([
      { t: ' ', s: 'Refunds over 500.' }, { t: '-', s: 'Refunds over 500 need a second person.' }, { t: '+', s: 'Refunds over 800 need a second person.' }, { t: ' ', s: 'Who: Ana, Ben.' },
      { t: 'gap' }, { t: '-', s: 'old tail' }, { t: '+', s: 'new tail' },
    ]);
  });
  it('is the same as the panels of the two texts', () => {
    const before = 'Refunds over 500.\nRefunds over 500 need a second person.\nWho: Ana, Ben.';
    const after = 'Refunds over 500.\nRefunds over 800 need a second person.\nWho: Ana, Ben.';
    const a = unifiedPanels(unified(before, after, 4));
    const b = diffPanels(before, after)!;
    expect('tooLarge' in a).toBe(false);
    expect(a).toEqual(b);
  });
  it('says so when the core would not work it out', () => {
    expect(unifiedPanels(TOO_LARGE)).toEqual({ tooLarge: true });
    expect(unifiedPanels(`${TOO_LARGE}\n`)).toEqual({ tooLarge: true });
  });
  it('a header with no hunk, or lines that are not a diff, are nothing', () => {
    expect(parseUnified('')).toEqual([]);
    expect(parseUnified('--- a\n+++ b\n')).toEqual([]);
    expect(parseUnified('x\n+y')).toEqual([]);
  });
  it('text that looks like markup stays text', () => {
    const p = unifiedPanels('@@ -1,1 +1,1 @@\n-<b>x</b>\n+<script>alert(1)</script>\n');
    expect('tooLarge' in p).toBe(false);
    if (!('tooLarge' in p)) expect(marked(p.right)).toEqual(['<script>alert(1)</script>']);
  });
});

describe('what a change took away and what it put in, in the plainest way', () => {
  it('is the first changed line, as plain words, when it is short (a list or heading mark is left off)', () => {
    const p = diffPanels('Customers can send back shelving within 30 days of delivery.', 'Customers can send back shelving within 45 days of delivery.')!;
    expect(firstChange(p)).toEqual({ old: 'Customers can send back shelving within 30 days of delivery.', neu: 'Customers can send back shelving within 45 days of delivery.' });
    expect(firstChange(diffPanels('# Old title', '- New item')!)).toEqual({ old: 'Old title', neu: 'New item' });
  });
  it('is the words that changed, when the line is long', () => {
    const pad = 'word '.repeat(30);
    const p = diffPanels(`${pad}30 days`, `${pad}45 days`)!;
    expect(firstChange(p)).toEqual({ old: '30', neu: '45' });
  });
  it('has no old words for an addition, and no new ones for a removal', () => {
    expect(firstChange(diffPanels('a', 'a\nnew line')!)).toEqual({ old: null, neu: 'new line' });
    expect(firstChange(diffPanels('a\nold line', 'a')!)).toEqual({ old: 'old line', neu: null });
  });
  it('cuts a long passage', () => {
    const long = 'x'.repeat(200);
    const f = firstChange(diffPanels('a', long)!);
    expect([...(f.neu ?? '')].length).toBe(80);
    expect(f.neu?.endsWith('…')).toBe(true);
  });
});

describe('old and new words come from one hunk only', () => {
  it('a line added in one hunk and one taken out in a later one are not a pair', () => {
    const old = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    const neu = [...old];
    neu.splice(25, 1); // taken out, late
    neu.splice(5, 0, 'new early line'); // added, early
    expect(firstChange(diffPanels(old.join('\n'), neu.join('\n'))!)).toEqual({ old: null, neu: 'new early line' });
  });
  it('a line that went and one that came in the same hunk are the pair', () => {
    expect(firstChange(diffPanels('a\nold words\nb', 'a\nnew words\nb')!)).toEqual({ old: 'old words', neu: 'new words' });
  });
});
