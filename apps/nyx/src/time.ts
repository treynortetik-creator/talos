/** Zone helpers. An unset zone is UTC everywhere (API.md section 2). */
const fmt = (tz: string) => new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' });

export const isoZ = (d: Date | string): string => new Date(d).toISOString().slice(0, 19) + 'Z';

export function isKnownZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !/^(UTC|GMT|[A-Za-z]+(\/[A-Za-z0-9_+-]+)+)$/.test(tz)) return false;
  try { fmt(tz); return true; } catch { return false; }
}

function parts(tz: string, ms: number) {
  const o: Record<string, string> = {};
  for (const p of fmt(tz).formatToParts(new Date(ms))) o[p.type] = p.value;
  return o;
}
/** { date: 'YYYY-MM-DD', weekday: 'mon'.. } of an instant in a zone. */
export function localDay(ms: number, tz: string): { date: string; weekday: string } {
  const p = parts(tz, ms);
  return { date: `${p.year}-${p.month}-${p.day}`, weekday: p.weekday.toLowerCase().slice(0, 3) };
}
const offset = (tz: string, ms: number) => {
  const p = parts(tz, ms);
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
};
/** The instant at which the clock in `tz` reads `date` `HH:MM`. */
export function zonedToUtc(date: string, hhmm: string, tz: string): Date {
  const [y, m, d] = date.split('-').map(Number); const [h, mi] = hhmm.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, h, mi);
  let t = guess - offset(tz, guess);
  const o2 = offset(tz, t);
  t = guess - o2;
  return new Date(t);
}
export const dayDiff = (a: string, b: string): number => Math.round((Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / 86_400_000);
/** A real calendar day Postgres can store (there is no year 0000). */
export const validDate = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && s >= '0001-01-01' && !Number.isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
/** A review date a proposal may ask for: a real day in the years 2000 to 2999 (the database trigger checks the same range). */
export const reviewByOk = (s: unknown): s is string => validDate(s) && s >= '2000-01-01' && s <= '2999-12-31';
