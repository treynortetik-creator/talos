import { describe, expect, it } from 'vitest';
import { rows, whoLine } from '#lib/history.ts';
import type { ListRow, VersionRow } from '#lib/server/types-history.ts';

const ana = { name: 'Ana', first: 'Ana', me: true };
const ben = { name: 'Ben', first: 'Ben', me: false };
const alex = { name: 'Alex Example', first: 'Alex', me: false };
const row = (version: number, over: Partial<VersionRow> = {}): VersionRow => ({
  version, at: `2026-11-${String(10 + version).padStart(2, '0')}T02:00:00Z`, by: ana, kind: 'edit', via: 'web', summary: 'Changed two sentences', whatChanged: { fields: ['body'], addedLines: 1, removedLines: 1 },
  suggestedBy: null, approvedBy: null, selfApproved: false, broughtBackFrom: null, ...over,
});
const O = { zone: 'Asia/Tokyo', today: '2026-11-25', mine: false, cursor: null as string | null, from: 0, pageId: 'p' };
const words = (r: ListRow, o: Partial<typeof O> = {}) => rows([r], 99, null, { ...O, ...o })[0]!;

describe('the words of a row', () => {
  it('who suggested and who approved, for you and for others', () => {
    expect(whoLine(row(2, { suggestedBy: ana, approvedBy: ana, selfApproved: true }))).toBe('Suggested and approved by you');
    expect(whoLine(row(2, { suggestedBy: ben, approvedBy: ben, selfApproved: true }))).toBe('Suggested and approved by Ben');
    expect(whoLine(row(2, { suggestedBy: ben, approvedBy: alex }))).toBe('Suggested by Ben, approved by Alex Example');
    expect(whoLine(row(2, { suggestedBy: ana, approvedBy: ben }))).toBe('Suggested by you, approved by Ben');
    expect(whoLine(row(2, { suggestedBy: ben, approvedBy: ana }))).toBe('Suggested by Ben, approved by you');
    expect(whoLine(row(2))).toBeNull();
    expect(words(row(2, { by: alex, suggestedBy: ben, approvedBy: alex })).who).toBe('Suggested by Ben, approved by Alex Example');
  });
});

