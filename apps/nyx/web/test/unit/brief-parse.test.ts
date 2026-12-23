import { describe, expect, it } from 'vitest';
import { pastBriefView } from '#lib/mine.ts';
import { parseApiBrief } from '#lib/server/validate.ts';
import { B, BRIEFS, at } from '../mock/fixtures.ts';

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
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
});

describe('an earlier brief, read on another day', () => {
  it('is drawn as the arrived card is, from the same rules (a failed source, a link only when https)', () => {
    const v = pastBriefView(parseApiBrief(clone(BRIEFS[B(5)])), Z);
    if (v.kind !== 'arrived') throw new Error('arrived');
    expect(v.parts[0]?.items.map((i) => i.link)).toEqual([null]);
    const w = pastBriefView(parseApiBrief(clone(BRIEFS[B(1)])), Z);
    if (w.kind !== 'arrived') throw new Error('arrived');
    expect(w.sources.map((s) => [s.worked, s.reconnect])).toEqual([[true, null], [true, null], [false, null]]); // (no way back to a source on a morning that has gone)
    expect(w.parts[0]?.items[0]?.link).toBe('https://mail.example.test/m/7');
  });
});
