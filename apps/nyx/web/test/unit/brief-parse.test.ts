import { describe, expect, it } from 'vitest';
import { parseApiBrief } from '#lib/server/validate.ts';
import { B, BRIEFS, at } from '../mock/fixtures.ts';

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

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
