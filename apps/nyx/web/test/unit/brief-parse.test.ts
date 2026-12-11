import { describe, expect, it } from 'vitest';
import { briefView, pastBriefView } from '#lib/mine.ts';
import { ShapeError, parseApiBrief, parseBriefDay } from '#lib/server/validate.ts';
import { B, BRIEFS, at } from '../mock/fixtures.ts';

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const plain = (t: string | undefined | null): string | undefined => t?.replace(/ /g, ' ') ?? undefined;
const pathOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof ShapeError) return e.path;
    throw e;
  }
  return 'no error';
};
const Z = 'Asia/Tokyo';

describe("a brief from the core (API.md 6.7), read into the shape the card draws", () => {
  it('maps the sources, the parts and the times', () => {
    const b = parseApiBrief(clone(BRIEFS[B(1)]));
    expect(b).toEqual({
      truncated: false,
      date: '2026-12-07',
      arrivedAt: at('2026-12-07', '06:41'),
      state: 'partial',
      run: { start: at('2026-12-07', '06:37'), end: at('2026-12-07', '06:44') },
      sources: [
        { kind: 'mail', worked: true, readUpTo: at('2026-12-07', '06:38'), reason: null },
        { kind: 'calendar', worked: true, readUpTo: null, reason: null },
        { kind: 'meetings', worked: false, readUpTo: null, reason: 'signed_out' },
      ],
      parts: [
        { part: 'needs', text: 'Bram Ostrow asked for a yes or no on the Larkin Road desks.', source: { kind: 'mail', sender: null, at: at('2026-12-07', '05:50'), link: 'https://mail.example.test/m/7' } },
        { part: 'today', text: '10:00 AM Dispatch check-in, 30 minutes.', source: null },
      ],
    });
  });
  it('says when a text was cut (the page then says more is not shown), and that does not carry over to the next parse', () => {
    const long = clone(BRIEFS[B(1)]) as { parts: { today: { text: string }[] } };
    long.parts.today[0]!.text = 'x'.repeat(25_000);
    const b = parseApiBrief(long);
    expect(b.truncated).toBe(true);
    expect(b.parts.find((p) => p.part === 'today')?.text).toHaveLength(20_000);
    expect(parseApiBrief(clone(BRIEFS[B(2)])).truncated).toBe(false);
  });
  it('the state is the core\'s own (arrived, partial, missing); the markdown body and the core\'s other fields are not passed on', () => {
    expect(parseApiBrief(clone(BRIEFS[B(2)])).state).toBe('arrived');
    expect(parseApiBrief(clone(BRIEFS[B(1)])).state).toBe('partial');
    expect(parseApiBrief(clone(BRIEFS[B(3)])).state).toBe('missing');
    expect(Object.keys(parseApiBrief(clone(BRIEFS[B(1)]))).sort()).toEqual(['arrivedAt', 'date', 'parts', 'run', 'sources', 'state', 'truncated']);
    expect(JSON.stringify(parseApiBrief(clone(BRIEFS[B(1)])))).not.toContain('Markdown');
  });
  it('a failed source is "signed out" only when the core says so; any other reason is only "failed"', () => {
    const b = parseApiBrief(clone(BRIEFS[B(3)]));
    expect(b.sources.map((s) => s.reason)).toEqual(['signed_out', 'other']);
  });
  it('a wrong shape is named by its field, and nothing else is told', () => {
    expect(pathOf(() => parseApiBrief(clone(BRIEFS[B(4)])))).toBe('brief.parts');
    const ok = clone(BRIEFS[B(1)]) as Record<string, unknown>;
    expect(pathOf(() => parseApiBrief({ ...ok, date: '2026-12-7' }))).toBe('brief.date');
    expect(pathOf(() => parseApiBrief({ ...ok, state: 'late' }))).toBe('brief.state');
    expect(pathOf(() => parseApiBrief({ ...ok, sources: [{ kind: 'mail', name: 'x', state: 'late', read_up_to: null, note: null }] }))).toBe('brief.sources[0].state');
    // a kind we have no words for is dropped, as it is on Mine, not made an error
    expect(parseApiBrief({ ...ok, sources: [{ kind: 'fax', name: 'x', state: 'arrived', read_up_to: null, note: null }] }).sources).toEqual([]);
    expect(pathOf(() => parseApiBrief({ ...ok, parts: { needs_you: [], today: [], changed: [] } }))).toBe('brief.parts.due_48h');
    expect(pathOf(() => parseApiBrief(null))).toBe('brief');
  });
  it('the day\'s list holds at most one brief: its id and its own day, or nothing', () => {
    expect(parseBriefDay({ items: [], next_cursor: null })).toBeNull();
    expect(parseBriefDay({ items: [{ id: B(1), date: '2026-12-07', state: 'partial', title: 't', arrived_at: null, opened_at: null }], next_cursor: null })).toEqual({ id: B(1), date: '2026-12-07' });
    expect(pathOf(() => parseBriefDay({ items: 'none' }))).toBe('briefs.items');
    expect(pathOf(() => parseBriefDay({ items: [{ id: '', date: '2026-12-07' }] }))).toBe('briefs.items[0].id');
    // an id is a UUID (API.md 2); anything else is never put into an address
    for (const bad of ['abc', '../settings', B(1).toUpperCase().slice(0, 35), `${B(1)}/x`, '00000000-0000-4000-9000-00000000000g'])
      expect(pathOf(() => parseBriefDay({ items: [{ id: bad, date: '2026-12-07' }] })), bad).toBe('briefs.items[0].id');
    expect(pathOf(() => parseBriefDay({ items: [{ id: B(1), date: 'Monday' }] }))).toBe('briefs.items[0].date');
  });
});

describe('an earlier brief, read on another day', () => {
  it('says its own date and weekday and never "today" or "yesterday"; it offers nothing to make', () => {
    const v = pastBriefView(parseApiBrief(clone(BRIEFS[B(1)])), Z);
    if (v.kind !== 'arrived') throw new Error('arrived');
    expect(v.title).toBe("Monday's brief");
    expect(plain(v.header)).toBe('Monday, December 7, arrived 6:41 AM');
    expect(v.parts.map((p) => plain(p.title))).toEqual(['Needs you', 'Monday, December 7']);
    expect(plain(v.sources[1]?.text)).toBe('Calendar, Dec 7 and Dec 8');
    expect(JSON.stringify(v).replace(/"(text|from|name)":"[^"]*"/g, '')).not.toMatch(/\b(today|yesterday)\b/i);
  });
  it('is drawn as the arrived card is, from the same rules (a failed source, a link only when https)', () => {
    const v = pastBriefView(parseApiBrief(clone(BRIEFS[B(5)])), Z);
    if (v.kind !== 'arrived') throw new Error('arrived');
    expect(v.parts[0]?.items.map((i) => i.link)).toEqual([null]);
    const w = pastBriefView(parseApiBrief(clone(BRIEFS[B(1)])), Z);
    if (w.kind !== 'arrived') throw new Error('arrived');
    expect(w.sources.map((s) => [s.worked, s.reconnect])).toEqual([[true, null], [true, null], [false, null]]); // (no way back to a source on a morning that has gone)
    expect(w.parts[0]?.items[0]?.link).toBe('https://mail.example.test/m/7');
  });
  it('cannot be drawn without the time it arrived (a view that fails is a failed page, never half a page)', () => {
    const b = parseApiBrief(clone({ ...(BRIEFS[B(1)] as object), arrived_at: null }));
    expect(() => pastBriefView(b, Z)).toThrow();
  });
  it('the card for today is made by the same function, so the two cannot drift apart', () => {
    const b = parseApiBrief(clone(BRIEFS[B(1)]));
    const today = briefView({ setUp: true, now: at('2026-12-07', '09:00'), status: 'arrived', hasHadBrief: true, dueAt: at('2026-12-07', '06:37'), brief: { ...b, isToday: true }, openItems: [], reviews: [], suggestions: [], recent: [], truncated: false }, Z);
    const past = pastBriefView(b, Z);
    if (today.kind !== 'arrived' || past.kind !== 'arrived') throw new Error('arrived');
    expect(past.sources).toEqual(today.sources.map((s) => ({ ...s, reconnect: null, text: s.text.replace('today and tomorrow', 'Dec\u00a07 and Dec\u00a08') })));
    expect(past.parts.map((p) => p.items)).toEqual(today.parts.map((p) => p.items));
  });
});
