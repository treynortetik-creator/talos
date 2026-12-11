import { describe, expect, it } from 'vitest';
import { PAGE, historyHref, nextLink, readN, rows, whoLine, when } from '#lib/history.ts';
import { FLASH_NAME, flashBrought, readFlash } from '#lib/flash.ts';
import { W } from '#lib/words.ts';
import type { CheckRow, ListRow, VersionRow } from '#lib/server/types-history.ts';

const ana = { name: 'Ana', first: 'Ana', me: true };
const ben = { name: 'Ben', first: 'Ben', me: false };
const alex = { name: 'Alex Example', first: 'Alex', me: false };
const plain = (t: string): string => t.replace(/\u00a0/g, ' ');
const row = (version: number, over: Partial<VersionRow> = {}): VersionRow => ({
  version, at: `2026-11-${String(10 + version).padStart(2, '0')}T02:00:00Z`, by: ana, kind: 'edit', via: 'web', summary: 'Changed two sentences', whatChanged: { fields: ['body'], addedLines: 1, removedLines: 1 },
  suggestedBy: null, approvedBy: null, selfApproved: false, broughtBackFrom: null, ...over,
});
const check = (over: Partial<CheckRow> = {}): CheckRow => ({ version: null, at: '2026-11-15T02:00:00Z', by: alex, kind: 'check', via: 'web', summary: 'Checked, no changes', ...over });
const O = { zone: 'Asia/Tokyo', today: '2026-11-25', mine: false, cursor: null as string | null, from: 0, pageId: 'p' };
const words = (r: ListRow, o: Partial<typeof O> = {}) => rows([r], 99, null, { ...O, ...o })[0]!;

describe('the words of a row', () => {
  it('the headline is the core\'s own summary, and the row says who unless the headline does', () => {
    expect(words(row(3), { mine: true })).toMatchObject({ title: 'Changed two sentences', who: 'You' });
    expect(words(row(3, { by: alex }))).toMatchObject({ title: 'Changed two sentences', who: 'Alex Example' });
    expect(words(row(3, { summary: 'Shelving changed from 30 to 45 days' })).title).toBe('Shelving changed from 30 to 45 days');
  });
  it('what a person\'s Claude did on their own page reads "Your Claude ...", and only there', () => {
    expect(words(row(4, { via: 'claude', summary: 'Added a quote from chat' }), { mine: true })).toMatchObject({ title: 'Your Claude: Added a quote from chat', who: null });
    expect(words(row(4, { via: 'claude', summary: 'Added a quote from chat' })).title).toBe('Added a quote from chat');
    expect(words(row(4, { via: 'brief', summary: 'Added a line from the morning brief' }), { mine: true }).title).toBe('Added a line from the morning brief');
  });
  it('a check is in the list with its summary and who, and is no choice', () => {
    const c = words(check());
    expect(c).toMatchObject({ key: 'check-0', version: null, title: 'Checked, no changes', who: 'Alex Example', lines: null, current: false, selected: false, href: null });
    expect(words(check({ by: ana })).who).toBe('You');
    expect(words(check({ by: null })).who).toBe('Someone');
    // (and never the one the page now is)
    expect(rows([check(), row(3)], 3, 3, { ...O }).map((r) => [r.href, r.selected])).toEqual([[null, false], [null, true]]);
  });
  it('an old row has no person (by is null): the person is "Someone", at the start of a sentence too, and it has no channel (via is null): no "Your Claude"', () => {
    expect(words(row(3, { by: null, via: null }), { mine: true })).toMatchObject({ title: 'Changed two sentences', who: 'Someone' });
    expect(words(row(3, { by: null, via: null })).who).toBe('Someone');
    expect(words(row(3, { by: null, via: null }), { mine: true }).title).toBe('Changed two sentences');
    // "Your Claude:" only when the channel is claude, whoever the person is
    expect(words(row(3, { by: null, via: 'claude', summary: 'Added a quote' }), { mine: true })).toMatchObject({ title: 'Your Claude: Added a quote', who: null });
    expect(words(row(3, { by: null, via: null, summary: 'Added a quote' }), { mine: true }).title).toBe('Added a quote');
    const back = row(5, { by: null, via: null, kind: 'bring_back', summary: 'Brought back version 2', broughtBackFrom: { version: 2, at: '2026-11-12T02:00:00Z' } });
    expect(plain(words(back).title)).toBe('Someone brought back the Nov 12 version');
    expect(words(back).who).toBeNull();
    expect(words(check({ by: null, via: null }))).toMatchObject({ title: 'Checked, no changes', who: 'Someone' });
    expect(W.edit.someone).toBe('Someone');
  });
  it('version 1 of a page that began as a suggestion says who suggested and who approved, like a merge', () => {
    const one = row(1, { kind: 'create', via: 'proposal', summary: 'Wrote the first version', by: alex, suggestedBy: ben, approvedBy: alex });
    expect(words(one)).toMatchObject({ title: 'Wrote the first version', who: 'Suggested by Ben, approved by Alex Example' });
    expect(words(row(1, { kind: 'create', via: 'proposal', by: ana, suggestedBy: ben, approvedBy: ana })).who).toBe('Suggested by Ben, approved by you');
  });
  it('who suggested and who approved, for you and for others', () => {
    expect(whoLine(row(2, { suggestedBy: ana, approvedBy: ana, selfApproved: true }))).toBe('Suggested and approved by you');
    expect(whoLine(row(2, { suggestedBy: ben, approvedBy: ben, selfApproved: true }))).toBe('Suggested and approved by Ben');
    expect(whoLine(row(2, { suggestedBy: ben, approvedBy: alex }))).toBe('Suggested by Ben, approved by Alex Example');
    expect(whoLine(row(2, { suggestedBy: ana, approvedBy: ben }))).toBe('Suggested by you, approved by Ben');
    expect(whoLine(row(2, { suggestedBy: ben, approvedBy: ana }))).toBe('Suggested by Ben, approved by you');
    expect(whoLine(row(2))).toBeNull();
    expect(words(row(2, { by: alex, suggestedBy: ben, approvedBy: alex })).who).toBe('Suggested by Ben, approved by Alex Example');
  });
  it('two people who are one person by the core\'s own word are one, whatever their names look like', () => {
    // (the same person, spelt two ways: self_approved says so; two others with the same name who are not, are two)
    expect(whoLine(row(2, { suggestedBy: { name: 'Ana', first: 'Ana', me: true }, approvedBy: { name: 'Ana B.', first: 'Ana', me: true }, selfApproved: true }))).toBe('Suggested and approved by you');
    expect(whoLine(row(2, { suggestedBy: { name: 'Sam', first: 'Sam', me: false }, approvedBy: { name: 'Sam', first: 'Sam', me: false }, selfApproved: false }))).toBe('Suggested by Sam, approved by Sam');
  });
  it('a row that brought a version back says which, by the day the core gives, and says who does not need saying twice', () => {
    const r = row(5, { kind: 'bring_back', summary: 'Brought back version 2', broughtBackFrom: { version: 2, at: '2026-11-12T02:00:00Z' } });
    expect(plain(words(r, { mine: true }).title)).toBe('You brought back the Nov 12 version');
    expect(words(r, { mine: true }).who).toBeNull();
    expect(plain(words(row(5, { by: alex, broughtBackFrom: { version: 2, at: '2025-11-12T02:00:00Z' } })).title)).toBe('Alex Example brought back the Nov 12, 2025 version');
    expect(words(row(5, { by: ana, suggestedBy: ana, approvedBy: ana, selfApproved: true, broughtBackFrom: { version: 2, at: '2026-11-12T02:00:00Z' } })).who).toBe('Suggested and approved by you');
  });
  it('the lines that went and came, and the time', () => {
    expect(words(row(3, { whatChanged: { fields: ['body'], addedLines: 2, removedLines: 1 } })).lines).toBe('2 lines added, 1 line removed');
    expect(words(row(3, { whatChanged: { fields: ['body'], addedLines: 1, removedLines: 0 } })).lines).toBe('1 line added');
    expect(words(row(3, { whatChanged: { fields: ['title'], addedLines: 0, removedLines: 0 } })).lines).toBeNull();
    expect(plain(when('2026-11-25T00:20:00Z', 'Asia/Tokyo', '2026-11-25'))).toBe('Today, 9:20 AM');
    expect(plain(when('2026-11-12T21:41:00Z', 'Asia/Tokyo', '2026-11-25'))).toBe('Nov 13, 6:41 AM');
    expect(plain(when('2025-11-12T21:41:00Z', 'Asia/Tokyo', '2026-11-25'))).toBe('Nov 13, 2025, 6:41 AM');
  });
  it('the page now is marked and is not a choice; every other row is a link that keeps the part of the list and where it began', () => {
    const r = rows([row(6), row(5)], 6, 5, { ...O, cursor: 'abc', from: 25 });
    expect(r.map((x) => [x.current, x.selected, x.href])).toEqual([[true, false, null], [false, true, '/page/p/history?cursor=abc&from=25&v=5']]);
  });
});

describe('addresses and the next part of a long list', () => {
  it('say only the part of the list, where it began, the version and the question', () => {
    expect(historyHref('p')).toBe('/page/p/history');
    expect(historyHref('p', { v: 3 })).toBe('/page/p/history?v=3');
    expect(historyHref('p', { cursor: 'c_-', from: 25, v: 3, confirm: true })).toBe('/page/p/history?cursor=c_-&from=25&v=3&confirm=1');
    expect(historyHref('p', { from: 25 })).toBe('/page/p/history'); // (where a part began is only said with its cursor)
    expect(historyHref('p', { confirm: true })).toBe('/page/p/history'); // (a question needs a version)
  });
  it('a version from an address is a whole number from 1, or nothing', () => {
    expect([readN('3'), readN('0'), readN('-1'), readN('1.5'), readN('x'), readN(null), readN('1234567890'), readN('007')]).toEqual([3, null, null, null, null, null, null, 7]);
  });
  it('"Next n versions" is what the core\'s total says is left, never more than a part, and never 0', () => {
    const items = [row(60), row(59), row(36)];
    const o = { total: 60, from: 0, pageId: 'p', v: null };
    expect(nextLink(items, null, o)).toBeNull();
    expect(nextLink([], 'c', o)).toBeNull();
    expect(nextLink(items, 'c', o)).toEqual({ href: '/page/p/history?cursor=c&from=3', label: `Next ${PAGE} versions` });
    expect(nextLink([row(12)], 'c', { ...o, total: 30, from: 24, v: 4 })).toEqual({ href: '/page/p/history?cursor=c&from=25&v=4', label: 'Next 5 versions' });
    // (checks are rows too: the total counts them, and so does where a part began)
    expect(nextLink([row(12), check()], 'c', { ...o, total: 27, from: 24 })?.label).toBe('Next 1 version');
    expect(nextLink([row(2)], 'c', { ...o, total: 1, from: 0 })?.label).toBe('Next 1 version');
  });
});

describe('the words that were made up for History, and the one-time note', () => {
  it('fill in as the spec says', () => {
    const w = W.history;
    expect(w.nextTo('Dec 2')).toBe('Dec 2 next to the page now');
    expect(w.confirmTitle('Dec 2')).toBe('Bring back the Dec 2 version?');
    expect(w.doneTitle('Dec 2')).toBe('The version from Dec 2 is back');
    expect(w.reason('Dec 2')).toBe('Bring back the Dec 2 version');
    expect(w.reason('Dec\u00a02,\u00a02026')).toBe('Bring back the Dec 2, 2026 version');
    expect(w.owner).toBe('You own this page, so you can bring this back yourself. The history will say you did.');
    expect(w.problemBody).toBe('Nyx had a problem. Nothing was changed.');
    expect(w.failedBody).toBe("Nyx couldn't be reached. Nothing was changed.");
    expect(w.refusedBody).toBe('Nyx refused it. Nothing changed.');
    expect(w.movedBody('Bram', '9:41 AM')).toBe('Bram saved a new version at 9:41 AM. Nothing was brought back. The page now is shown again below.');
    expect(w.movedBody('Bram', '')).toBe('Bram saved a new version. Nothing was brought back. The page now is shown again below.');
    expect(w.broughtBack('You', 'Dec 2')).toBe('You brought back the Dec 2 version');
    expect(w.intro).toBe('Every version of this page, newest first. Nothing here is ever deleted unless the page is.');
    expect(w.legend).toBe('Crossed out is only in the old version. Underlined is only in the page now.');
    expect([w.bring, w.yes, w.leave, w.suggestBack, w.openPage, w.pageNow]).toEqual(['Bring this version back', 'Yes, bring it back', 'Leave it as it is', 'Suggest bringing this back', 'Open the page', 'The page now']);
    expect(w.curator).toBe("You're the curator, so you can bring this back yourself. The history will say you did.");
  });
  it('the note is said for the page and the version it was made for, and for nothing a person can write', () => {
    const id = '5e0d3a72-91c4-4c1b-8d25-6a7f0b9e3c14';
    expect(FLASH_NAME).toBe('nyx-flash');
    expect(readFlash(flashBrought(id, 3, '2026-11-12'))).toEqual({ kind: 'brought', id, n: 3, day: '2026-11-12' });
    for (const v of ['brought', `brought:${id}`, `brought:${id}:3`, `brought:${id}:x:2026-11-12`, `brought:nope:3:2026-11-12`, `brought:${id}:3:2026-13-45`, `brought:${id}:3:2026-11-12:x`, 'brought::3:2026-11-12']) expect(readFlash(v), v).toBeNull();
  });
});
