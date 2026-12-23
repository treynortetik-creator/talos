import { describe, expect, it } from 'vitest';

const plain = (t: string | undefined | null): string | undefined => t?.replace(/ /g, ' ') ?? undefined;
import { briefView, mineView } from '#lib/mine.ts';
import type { Brief, BriefStatus, MineSetUp } from '#lib/server/types.ts';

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
});

describe('the rest of Mine', () => {
  const item = { id: '1', text: 'a', due: '2026-12-08', done: false, source: 'chat' as const };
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

