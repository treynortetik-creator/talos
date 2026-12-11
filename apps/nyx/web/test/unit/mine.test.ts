import { describe, expect, it } from 'vitest';

const plain = (t: string | undefined | null): string | undefined => t?.replace(/ /g, ' ') ?? undefined;
import { briefClock, briefView, mineView } from '#lib/mine.ts';
import type { Brief, BriefStatus, MineNew, MineSetUp } from '#lib/server/types.ts';

const Z = 'Asia/Tokyo'; // UTC+9, no daylight saving
const NOW = '2026-12-07T22:52:00Z'; // Tue Dec 8, 7:52 AM in Tokyo
const todays = (over: Partial<Brief> = {}): Brief => ({
  date: '2026-12-08', isToday: true, arrivedAt: '2026-12-07T21:41:00Z', state: 'arrived', run: { start: '2026-12-07T21:37:00Z', end: '2026-12-07T21:44:00Z' }, sources: [],
  parts: [{ part: 'today', text: 't', source: null }], ...over,
});
const base = (over: Partial<MineSetUp> = {}): MineSetUp => ({
  setUp: true, now: NOW, status: 'arrived', hasHadBrief: true, dueAt: '2026-12-07T21:37:00Z', truncated: false, brief: todays(), openItems: [], reviews: [], suggestions: [], recent: [], ...over,
});
const yesterday = (over: Partial<Brief> = {}): Brief => todays({ date: '2026-12-07', isToday: false, run: null, ...over });
const STATUSES: BriefStatus[] = ['none_yet', 'not_yet', 'due', 'arrived', 'paused', 'not_a_workday'];

describe("today's brief, by the core's own word (is_today)", () => {
  it("shows a brief that is today's, under today's date", () => {
    const v = briefView(base(), Z);
    expect(v).toMatchObject({ kind: 'arrived', title: "Today's brief" });
    expect(plain((v as { header: string }).header)).toBe('Tuesday, December 8, arrived 6:41 AM');
  });
  it("shows today's brief whatever the status says: the morning run is off by default, so a person who asks for briefs has one under `paused` or a day off", () => {
    for (const status of STATUSES) expect(briefView(base({ status }), Z).kind, status).toBe('arrived');
  });
  it('every state of a brief that is today\'s with something in it is the arrived card: arrived, partial, even missing with parts', () => {
    for (const state of ['arrived', 'partial', 'missing'] as const) expect(briefView(base({ brief: todays({ state }) }), Z).kind, state).toBe('arrived');
  });
  it('a brief of today that arrived `missing` with no parts is the not-arrived card only when the status is due; otherwise the arrived card with its sources', () => {
    const empty = todays({ state: 'missing', parts: [], sources: [{ kind: 'mail', worked: false, readUpTo: null, reason: 'other' }] });
    expect(briefView(base({ status: 'due', brief: empty }), Z)).toMatchObject({ kind: 'due' });
    for (const status of STATUSES.filter((s) => s !== 'due')) expect(briefView(base({ status, brief: empty }), Z), status).toMatchObject({ kind: 'arrived', sources: [expect.objectContaining({ text: 'Mail failed.' })] });
  });
  it('a brief that is today\'s but has no arrival time is still shown (the core says it is today\'s), its header the date alone; only `due` calls it late', () => {
    for (const status of STATUSES.filter((s) => s !== 'due')) {
      const v = briefView(base({ status, brief: todays({ arrivedAt: null }) }), Z);
      expect(v.kind, status).toBe('arrived');
      expect(plain((v as { header: string }).header), status).toBe('Tuesday, December 8');
    }
    expect(briefView(base({ status: 'due', brief: todays({ arrivedAt: null }) }), Z).kind).toBe('due');
  });
  it('the header\'s date is the brief\'s own date, not the day the page was made', () => {
    const v = briefView(base({ brief: todays({ date: '2026-12-07' }) }), Z);
    expect(plain((v as { header: string }).header)).toBe('Monday, December 7, arrived 6:41 AM');
  });
});

describe('not arrived', () => {
  it('is only for `due`: the table of every status, with an older brief and with none', () => {
    for (const brief of [yesterday(), null]) {
      for (const status of STATUSES) {
        const v = briefView(base({ status, brief }), Z);
        expect(v.kind, `${status} ${brief ? 'old brief' : 'none'}`).toBe(status === 'due' ? 'due' : 'none');
      }
    }
  });
  it('a person who has never had a brief gets no card under any status (has_had_brief false)', () => {
    for (const status of STATUSES) expect(briefView(base({ status, hasHadBrief: false, brief: null }), Z), status).toEqual({ kind: 'none' });
    for (const status of STATUSES) expect(briefView(base({ status, hasHadBrief: false, brief: null, dueAt: null }), Z), status).toEqual({ kind: 'none' });
  });
  it('says the words with today\'s date, the due time and the time now', () => {
    const v = briefView(base({ status: 'due', brief: yesterday() }), Z);
    expect(plain((v as { when: string }).when)).toBe("Tuesday, December 8, due 6:37 AM, it's now 7:52 AM");
  });
  it('never shows an old brief under today\'s date, and keeps its weekday for the day it can be opened', () => {
    const v = briefView(base({ status: 'due', brief: yesterday({ arrivedAt: '2026-12-06T21:41:00Z' }) }), Z);
    expect(v).toMatchObject({ kind: 'due', run: null, previous: "Read Monday's brief" });
  });
  it('says the run only when it is today\'s run', () => {
    const own = briefView(base({ status: 'due', brief: todays({ state: 'missing', parts: [] }) }), Z) as { run: string };
    expect(plain(own.run)).toContain('started at 6:37 AM and ended at 6:44 AM');
    const old = briefView(base({ status: 'due', brief: yesterday({ run: { start: '2026-12-06T21:37:00Z', end: '2026-12-06T21:44:00Z' } }) }), Z) as { run: string | null };
    expect(old.run).toBeNull();
  });
  it('a due time that is not there is no card (a paused or off day has none)', () => expect(briefView(base({ status: 'due', dueAt: null, brief: null }), Z).kind).toBe('none'));
  it('offers an earlier brief by its weekday only for the last 6 days, and a brief dated tomorrow is not one', () => {
    const prev = (date: string) => (briefView(base({ status: 'due', brief: yesterday({ date }) }), Z) as { previous: string | null }).previous;
    expect(prev('2026-12-07')).toBe("Read Monday's brief");
    expect(prev('2026-12-02')).toBe("Read Wednesday's brief");
    expect(prev('2026-12-01')).toBeNull(); // 7 days ago would name the same weekday as today
    expect(prev('2026-11-16')).toBeNull(); // weeks ago
    expect(prev('2026-12-08')).toBeNull(); // not before today
    expect(prev('2026-12-09')).toBeNull(); // a clock that is wrong
  });
  it('the way to an earlier brief is its own day, so the link cannot name another', () => {
    const day = (date: string) => (briefView(base({ status: 'due', brief: yesterday({ date }) }), Z) as { previousDate: string | null }).previousDate;
    expect(day('2026-12-07')).toBe('2026-12-07');
    expect(day('2026-12-02')).toBe('2026-12-02');
    for (const d of ['2026-12-01', '2026-11-16', '2026-12-08', '2026-12-09']) expect(day(d), d).toBeNull();
    expect(briefView(base({ status: 'due', brief: null }), Z)).toMatchObject({ kind: 'due', previous: null, previousDate: null }); // nothing earlier is known
  });
  it('compares in the person\'s zone: the same instant is another day elsewhere', () => {
    const m = base({ now: '2026-12-08T00:30:00Z', status: 'due', brief: yesterday() });
    expect(plain((briefView(m, 'America/New_York') as { when: string }).when)).toContain('Monday, December 7');
    expect(plain((briefView(m, Z) as { when: string }).when)).toContain('Tuesday, December 8');
  });
});

describe('the card itself', () => {
  it('a failed source is a cross with its words and a way back; only meetings has one', () => {
    const v = briefView(base({ brief: todays({ sources: [{ kind: 'meetings', worked: false, readUpTo: null, reason: 'signed_out' }, { kind: 'mail', worked: false, readUpTo: null, reason: 'other' }] }) }), Z);
    if (v.kind !== 'arrived') throw new Error('arrived');
    expect(v.sources.map((s) => [s.text, s.reconnect])).toEqual([['Meetings failed: signed out.', 'Reconnect meetings'], ['Mail failed.', null]]);
  });
  it('a link from the core is a link only when it is https', () => {
    const part = (link: string | null) => ({ part: 'needs' as const, text: 't', source: { kind: 'mail' as const, sender: null, at: '2026-12-07T07:12:00Z', link } });
    const v = briefView(base({ brief: todays({ parts: [part('https://m.example.test/1'), part('http://m.example.test/1'), part('javascript:alert(1)'), part(null)] }) }), Z);
    if (v.kind !== 'arrived') throw new Error('arrived');
    expect(v.parts[0]?.items.map((i) => i.link)).toEqual(['https://m.example.test/1', null, null, null]);
    expect(plain(v.parts[0]?.items[0]?.from)).toBe('mail, Mon 4:12 PM');
  });
  it('a part from a source of a kind we have no words for says who and when, not which', () => {
    const v = briefView(base({ brief: todays({ parts: [{ part: 'needs', text: 't', source: { kind: null, sender: 'Dov', at: null, link: null } }] }) }), Z);
    if (v.kind !== 'arrived') throw new Error('arrived');
    expect(v.parts[0]?.items[0]?.from).toBe('Dov');
  });
  it('keeps the four parts in order and leaves out an empty one', () => {
    const mk = (part: 'needs' | 'today' | 'changed' | 'due') => ({ part, text: part, source: null });
    const v = briefView(base({ brief: todays({ parts: [mk('due'), mk('needs'), mk('changed')] }) }), Z);
    if (v.kind !== 'arrived') throw new Error('arrived');
    expect(v.parts.map((p) => p.title)).toEqual(['Needs you', 'Changed since yesterday', 'Due in the next 48 hours']);
  });
});

describe('the rest of Mine', () => {
  const item = { id: '1', text: 'a', due: '2026-12-08', done: false, source: 'chat' as const };
  it('words each line with days relative to the person\'s today', () => {
    const v = mineView(
      base({
        openItems: [item, { ...item, id: '2', due: '2026-12-09', source: null }, { ...item, id: '3', due: null, source: null }, { ...item, id: '4', due: null }],
        reviews: [{ id: 'r', title: 'T', suggester: { name: 'Ada Quill', first: 'Ada' }, sentAt: '2026-12-07T08:00:00Z' }],
        recent: [{ id: 'p', title: 'P', place: 'team', at: '2026-12-04T08:00:00Z' }],
      }),
      Z,
    );
    expect(v.openItems.map((i) => plain(i.line))).toEqual(['Due today, from chat', 'Due Wed Dec 9', '', 'From chat']);
    expect(plain(v.reviews[0]?.line)).toBe('Ada Quill, sent yesterday');
    expect(plain(v.recent[0]?.line)).toBe('My team, changed Dec 4');
  });
  it('words a suggestion by its outcome, expired included, and links the suggestion\'s own page (only a real id makes an address)', () => {
    const by = { name: 'Odette Marsh', first: 'Odette' };
    const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const v = mineView(base({ suggestions: [
      { id: U(1), pageId: U(3), title: 'A', state: 'approved', answer: null, by, on: '2026-12-07T03:00:00Z' },
      { id: U(2), pageId: null, title: 'B', state: 'question', answer: 'Why?', by, on: '2026-12-07T04:00:00Z' },
      { id: 'not-an-id', pageId: 'not-a-page', title: 'C', state: 'rejected', answer: 'No.', by, on: '2026-12-04T04:00:00Z' },
      { id: U(4), pageId: U(3), title: 'D', state: 'expired', answer: null, by, on: '2026-12-05T04:00:00Z' },
      { id: U(5), pageId: null, title: 'E', state: 'expired', answer: null, by: null, on: '2026-12-05T04:00:00Z' },
    ] }), Z);
    expect(v.suggestions.map((s) => [s.label, plain(s.line), s.href])).toEqual([
      ['Approved', "By Odette Marsh on Dec 7. It's live.", `/suggestion/${U(1)}`],
      ['Question for you', '"Why?" Odette, Dec 7', `/suggestion/${U(2)}`],
      ['Rejected', '"No." Odette, Dec 4', null],
      ['Expired', "Odette Marsh didn't decide within 7 days. Nothing changed.", `/suggestion/${U(4)}`],
      ['Expired', 'Nobody decided within 7 days. Nothing changed.', `/suggestion/${U(5)}`],
    ]);
  });
  it('a page read on another day (a tab left open past midnight) says dates, and calls the brief by its weekday', () => {
    const m = base({
      openItems: [item],
      reviews: [{ id: 'r', title: 'T', suggester: { name: 'Ada Quill', first: 'Ada' }, sentAt: '2026-12-07T08:00:00Z' }],
      recent: [{ id: 'p', title: 'P', place: 'mine', at: '2026-12-07T08:00:00Z' }],
      brief: todays({ sources: [{ kind: 'calendar', worked: true, readUpTo: null, reason: null }], parts: [{ part: 'today', text: 't', source: null }, { part: 'changed', text: 'c', source: null }] }),
    });
    const live = mineView(m, Z);
    const dated = mineView(m, Z, { dated: true });
    if (live.brief.kind !== 'arrived' || dated.brief.kind !== 'arrived') throw new Error('arrived');
    expect(live.brief.title).toBe("Today's brief");
    expect(live.brief.parts.map((p) => plain(p.title))).toEqual(['Today', 'Changed since yesterday']);
    expect(dated.brief.title).toBe("Tuesday's brief");
    expect(dated.brief.parts.map((p) => plain(p.title))).toEqual(['Tuesday, December 8', 'Changed since Dec 7']);
    expect(plain(dated.brief.sources[0]?.text)).toBe('Calendar, Dec 8 and Dec 9');
    expect(plain(dated.openItems[0]?.line)).toBe('Due Tue Dec 8, from chat');
    expect(plain(dated.reviews[0]?.line)).toBe('Ada Quill, sent Dec 7');
    expect(plain(dated.recent[0]?.line)).toBe('Mine, changed Dec 7');
    expect(JSON.stringify(dated).replace(/"(text|name)":"[^"]*"/g, '')).not.toMatch(/\b(today|yesterday)\b/i);
  });
  it('a page read on another day does not say "hasn\'t arrived": that was about a day that has gone, so no card (live, the same data is the late card)', () => {
    for (const brief of [null, yesterday(), todays({ state: 'missing', parts: [] })]) {
      const m = base({ status: 'due', brief });
      expect(briefView(m, Z).kind, String(brief?.state)).toBe('due');
      expect(briefView(m, Z, { dated: true }), String(brief?.state)).toEqual({ kind: 'none' });
      expect(mineView(m, Z, { dated: true }).brief).toEqual({ kind: 'none' });
    }
  });
});

describe('Welcome', () => {
  const w = (over: Partial<MineNew['welcome']> = {}): MineNew => ({ setUp: false, now: NOW, welcome: { briefTime: '06:37', briefEnabled: true, team: null, company: null, minePages: null, mineFirst: null, ...over } });
  it('promises a morning run only when it is on, and only with a time', () => {
    expect(plain(briefClock(w()))).toBe('6:37 AM');
    expect(briefClock(w({ briefEnabled: false }))).toBeNull();
    expect(briefClock(w({ briefTime: null }))).toBeNull();
  });
});
