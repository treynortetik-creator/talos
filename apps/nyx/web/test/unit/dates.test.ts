import { describe, expect, it } from 'vitest';

const nb = (t: string): string => t.replace(/ /g, '\u00a0');
import { dayOf, formatTime } from '#lib/dates.ts';

describe('dates and times, in the person\'s own zone', () => {
  it('puts an instant on the right day in the zone, across midnight', () => {
    expect(dayOf('2026-12-08T04:59:59Z', 'America/New_York')).toBe('2026-12-07');
    expect(dayOf('2026-12-08T05:00:00Z', 'America/New_York')).toBe('2026-12-08');
    expect(formatTime('2026-12-08T05:00:00Z', 'America/New_York')).toBe(nb('12:00 AM'));
    expect(formatTime('2026-12-08T04:59:00Z', 'America/New_York')).toBe(nb('11:59 PM'));
    expect(dayOf('2026-12-07T16:00:00Z', 'Pacific/Auckland')).toBe('2026-12-08');
  });

  it('follows daylight saving: the same clock time is a different instant', () => {
    // New York springs forward on 2026-03-08 (02:00 becomes 03:00)
    expect(formatTime('2026-03-08T06:59:00Z', 'America/New_York')).toBe(nb('1:59 AM'));
    expect(formatTime('2026-03-08T07:00:00Z', 'America/New_York')).toBe(nb('3:00 AM'));
    // and falls back on 2026-11-01 (the 1:30 AM hour happens twice)
    expect(formatTime('2026-11-01T05:30:00Z', 'America/New_York')).toBe(nb('1:30 AM'));
    expect(formatTime('2026-11-01T06:30:00Z', 'America/New_York')).toBe(nb('1:30 AM'));
    expect(dayOf('2026-11-01T06:30:00Z', 'America/New_York')).toBe('2026-11-01');
    // London falls back on 2026-10-25
    expect(formatTime('2026-10-25T00:30:00Z', 'Europe/London')).toBe(nb('1:30 AM'));
    expect(formatTime('2026-10-25T01:30:00Z', 'Europe/London')).toBe(nb('1:30 AM'));
  });
});
