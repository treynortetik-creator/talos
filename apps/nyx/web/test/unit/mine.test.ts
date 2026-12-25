import { describe, expect, it } from 'vitest';

const plain = (t: string | undefined | null): string | undefined => t?.replace(/ /g, ' ') ?? undefined;
import { briefView } from '#lib/mine.ts'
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
});

