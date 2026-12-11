// Dates and times, always in the person's own zone. A "day" is a plain 'YYYY-MM-DD'; an "instant" is an ISO time with a zone.
// Words: dates "Dec 8, 2026", times "6:41 AM". The spaces inside a date or a time are no-break spaces, so a date or a time stays on one line
// wherever it is written (a line may still break between a date and a time).
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export type Day = string;
const NB = '\u00a0';

export const isDay = (v: unknown): v is Day => {
  try {
    parseDay(String(v));
    return typeof v === 'string';
  } catch {
    return false;
  }
};
export const isInstant = (v: unknown): v is string =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v) && Date.parse(v) >= 0 && Date.parse(v) < Date.UTC(2100, 0, 1);
export const isClock = (v: unknown): v is string => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
export function isZone(v: unknown): v is string {
  if (typeof v !== 'string' || !v) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: v });
    return true;
  } catch {
    return false;
  }
}

function parseDay(day: Day): { y: number; m: number; d: number; t: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) throw new Error('not a day');
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const t = Date.UTC(y, mo - 1, d);
  const back = new Date(t);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) throw new Error('not a day');
  return { y, m: mo, d, t };
}

export const formatDay = (day: Day): string => {
  const p = parseDay(day);
  return `${MONTHS[p.m - 1]}${NB}${p.d},${NB}${p.y}`;
};
/** "Dec 7", with the year when it is not the year of `today`. */
export const formatDayShort = (day: Day, today: Day): string => {
  const p = parseDay(day);
  return `${MONTHS[p.m - 1]}${NB}${p.d}${p.y === parseDay(today).y ? '' : `,${NB}${p.y}`}`;
};
/** "December 8" */
export const formatMonthDay = (day: Day): string => {
  const p = parseDay(day);
  return `${MONTHS_LONG[p.m - 1]}${NB}${p.d}`;
};
/** "Tuesday, December 8" */
export const formatDayLong = (day: Day): string => {
  const p = parseDay(day);
  return `${WEEKDAYS[new Date(p.t).getUTCDay()]},${NB}${MONTHS_LONG[p.m - 1]}${NB}${p.d}`;
};
export const weekdayName = (day: Day): string => WEEKDAYS[new Date(parseDay(day).t).getUTCDay()] ?? '';
export const weekdayShort = (day: Day): string => weekdayName(day).slice(0, 3);
/** "Dec 9" with the short weekday in front: "Wed Dec 9". */
export const formatDayWithWeekday = (day: Day, today: Day): string => `${weekdayShort(day)}${NB}${formatDayShort(day, today)}`;

export const addDays = (day: Day, n: number): Day => new Date(parseDay(day).t + n * 86_400_000).toISOString().slice(0, 10);
export const daysBetween = (a: Day, b: Day): number => Math.round((parseDay(b).t - parseDay(a).t) / 86_400_000);

const hm = (h: number, min: number): string => `${h % 12 === 0 ? 12 : h % 12}:${String(min).padStart(2, '0')}${NB}${h < 12 ? 'AM' : 'PM'}`;
/** '06:37' (a local clock time) becomes "6:37 AM". */
export function formatTimeHM(clock: string): string {
  const m = /^(\d{2}):(\d{2})$/.exec(clock);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error('not a time');
  return hm(Number(m[1]), Number(m[2]));
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function fields(instant: string, zone: string): { day: Day; h: number; min: number } {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    formatters.set(zone, f);
  }
  const ms = Date.parse(instant);
  if (Number.isNaN(ms)) throw new Error('not a time');
  const p = Object.fromEntries(f.formatToParts(ms).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, h: Number(p.hour) % 24, min: Number(p.minute) };
}

/** The day an instant falls on, for the person in their zone. */
export const dayOf = (instant: string, zone: string): Day => fields(instant, zone).day;
/** "6:41 AM" */
export const formatTime = (instant: string, zone: string): string => {
  const f = fields(instant, zone);
  return hm(f.h, f.min);
};
/** "Dec 8, 6:41 AM" */
export const formatDayTime = (instant: string, zone: string): string => {
  const f = fields(instant, zone);
  const p = parseDay(f.day);
  return `${MONTHS[p.m - 1]}${NB}${p.d}, ${hm(f.h, f.min)}`;
};
/** "Mon 4:12 PM" within the last 6 days, else "Dec 4, 4:12 PM". */
export const formatWeekdayTime = (instant: string, zone: string, today: Day): string => {
  const f = fields(instant, zone);
  const ago = daysBetween(f.day, today);
  return ago >= 0 && ago < 7 ? `${weekdayShort(f.day)}${NB}${hm(f.h, f.min)}` : `${formatDayShort(f.day, today)}, ${hm(f.h, f.min)}`;
};
/** "today", "yesterday", or the short date. With `dated`, always the short date (for a page that is read on another day). */
export const formatWhen = (instant: string, zone: string, today: Day, dated = false): string => {
  const d = dayOf(instant, zone);
  const ago = daysBetween(d, today);
  return !dated && ago === 0 ? 'today' : !dated && ago === 1 ? 'yesterday' : formatDayShort(d, today);
};

/** A deadline said so it stays true: "6:45 PM today", "6:45 PM tomorrow", else "Dec 8, 6:45 PM" (in the person's zone). */
export const formatUntil = (instant: string, zone: string, now: string): string => {
  const f = fields(instant, zone);
  const today = dayOf(now, zone);
  const t = hm(f.h, f.min);
  return f.day === today ? `${t} today` : f.day === addDays(today, 1) ? `${t} tomorrow` : formatDayTime(instant, zone);
};
