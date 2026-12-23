import { describe, expect, it } from 'vitest';
import { diffPanels, firstChange, unifiedPanels } from '#lib/diffview.ts';
import { unified } from '../mock/reviews.ts';

const text = (rows: { segs: { text: string }[] }[]): string[] => rows.map((r) => r.segs.map((s) => s.text).join(''));
const marked = (rows: { segs: { text: string; mark: boolean }[] }[]): string[] => rows.flatMap((r) => r.segs.filter((s) => s.mark).map((s) => s.text));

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
  it('a change of spaces alone still marks the line (a change is never left unsaid)', () => {
    const p = diffPanels('one  two', 'one two')!;
    expect(p.left[0]?.segs.some((s) => s.mark)).toBe(true);
    expect(p.right[0]?.segs.some((s) => s.mark)).toBe(true);
  });
});

describe("the core's unified diff", () => {
  it('is the same as the panels of the two texts', () => {
    const before = 'Refunds over 500.\nRefunds over 500 need a second person.\nWho: Ana, Ben.';
    const after = 'Refunds over 500.\nRefunds over 800 need a second person.\nWho: Ana, Ben.';
    const a = unifiedPanels(unified(before, after, 4));
    const b = diffPanels(before, after)!;
    expect('tooLarge' in a).toBe(false);
    expect(a).toEqual(b);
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
});
