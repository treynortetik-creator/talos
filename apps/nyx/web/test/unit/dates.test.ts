import { describe, expect, it } from 'vitest';

const nb = (t: string): string => t.replace(/ /g, '\u00a0');
import {
  addDays, dayOf, formatUntil, isClock, isDay, isInstant, isZone, daysBetween, formatDay, formatDayLong, formatDayShort, formatDayTime, formatTime, formatTimeHM, weekdayName, weekdayShort,
} from '#lib/dates.ts';

describe('dates and times, in the person\'s own zone', () => {
  it('writes dates like "Dec 8, 2026" and times like "6:41 AM"', () => {
    expect(formatDay('2026-12-08')).toBe(nb('Dec 8, 2026'));
    expect(formatDayLong('2026-12-08')).toBe(nb('Tuesday, December 8'));
    expect(weekdayName('2026-12-07')).toBe('Monday');
    expect(weekdayShort('2026-12-09')).toBe('Wed');
    expect(formatTimeHM('06:37')).toBe(nb('6:37 AM'));
    expect(formatTimeHM('12:00')).toBe(nb('12:00 PM'));
    expect(formatTimeHM('00:05')).toBe(nb('12:05 AM'));
    expect(formatTime('2026-12-07T21:41:00Z', 'Asia/Tokyo')).toBe(nb('6:41 AM'));
    expect(formatDayTime('2026-12-07T21:41:00Z', 'Asia/Tokyo')).toBe(`${nb('Dec 8,')} ${nb('6:41 AM')}`);
  });

  it('keeps a date, and a time, on one line: the spaces inside them are no-break spaces (never the narrow one)', () => {
    expect(formatTime('2026-12-07T21:41:00Z', 'Asia/Tokyo')).toMatch(/^[0-9:]+\u00a0[AP]M$/);
    for (const t of [formatDay('2026-12-08'), formatDayLong('2026-12-08'), formatDayShort('2026-12-07', '2026-12-08'), formatDayShort('2025-12-07', '2026-12-08')])
      expect(t, t).not.toMatch(/ /);
    expect(`${formatDay('2026-12-08')}${formatTime('2026-12-07T21:41:00Z', 'Asia/Tokyo')}`).not.toContain('\u202f');
  });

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

  it('counts whole days between two dates, across month, year and a short February', () => {
    expect(daysBetween('2026-12-08', '2026-12-15')).toBe(7);
    expect(daysBetween('2026-12-15', '2026-12-08')).toBe(-7);
    expect(daysBetween('2026-12-31', '2027-01-01')).toBe(1);
    expect(daysBetween('2028-02-28', '2028-03-01')).toBe(2);
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('adds the year to a short date only when it is not this year', () => {
    expect(formatDayShort('2026-12-07', '2026-12-08')).toBe(nb('Dec 7'));
    expect(formatDayShort('2025-12-07', '2026-12-08')).toBe(nb('Dec 7, 2025'));
    expect(formatDayShort('2027-01-03', '2026-12-30')).toBe(nb('Jan 3, 2027'));
  });

  it('refuses a zone it does not know instead of guessing', () => {
    expect(() => formatTime('2026-12-08T00:00:00Z', 'Nowhere/Land')).toThrow();
    expect(() => formatDay('2026-13-40')).toThrow();
    expect([isDay('2026-12-08'), isDay('2026-12-8'), isDay('2026-02-30'), isDay(5), isDay('')]).toEqual([true, false, false, false, false]);
    expect([isZone('Europe/London'), isZone('Nowhere/Land'), isZone(''), isZone(null)]).toEqual([true, false, false, false]);
    expect([isInstant('2026-12-08T06:41:00+08:00'), isInstant('2026-12-08T06:41:00Z'), isInstant('2026-12-08 06:41'), isInstant('2026-13-08T06:41:00Z'), isInstant(7)]).toEqual([true, true, false, false, false]);
    expect([isClock('06:37'), isClock('24:00'), isClock('6:37'), isClock(null)]).toEqual([true, false, false, false]);
  });
  it('a deadline says today, tomorrow, or its date, in the person\'s zone (it stays true to the minute)', () => {
    const now = '2026-12-01T01:00:00Z'; // Dec 1, 10 AM in Tokyo (UTC+9)
    expect(formatUntil('2026-12-01T08:30:00Z', 'Asia/Tokyo', now)).toBe(`${nb('5:30 PM')} today`);
    expect(formatUntil('2026-12-02T01:00:00Z', 'Asia/Tokyo', now)).toBe(`${nb('10:00 AM')} tomorrow`);
    expect(formatUntil('2026-12-01T14:30:00Z', 'Asia/Tokyo', now)).toBe(`${nb('11:30 PM')} today`); // Dec 1 in Tokyo, Dec 1 in UTC too: the zone decides
    expect(formatUntil('2026-11-30T16:00:00Z', 'Asia/Tokyo', now)).toBe(`${nb('1:00 AM')} today`); // still Nov 30 in UTC, already Dec 1 in Tokyo
    expect(formatUntil('2026-12-04T01:00:00Z', 'Asia/Tokyo', now)).toBe(`${nb('Dec 4,')} ${nb('10:00 AM')}`);
  });

});
