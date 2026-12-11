// Turns what the core sent for Mine into what the screen shows. All the day arithmetic is here, in the person's zone, so it can be tested.
import { addDays, dayOf, type Day, daysBetween, formatDayLong, formatDayShort, formatDayWithWeekday, formatTime, formatTimeHM, formatWeekdayTime, formatWhen, weekdayName } from './dates.ts';
import { pageHref } from './links.ts';
import { httpsOnly } from './richtext.ts';
import type { Brief, BriefPartName, MineNew, MineSetUp, SourceKind } from './server/types.ts';
import { W } from './words.ts';

export interface SourceRow { kind: SourceKind; worked: boolean; text: string; reconnect: string | null }
export interface PartItem { text: string; from: string | null; link: string | null }
export type BriefView =
  | { kind: 'arrived'; title: string; header: string; sources: SourceRow[]; parts: { name: BriefPartName; title: string; items: PartItem[] }[] }
  /** The "hasn't arrived" card: only ever drawn for status `due`. `previous` (the weekday of the last brief) and `previousDate` (its day) are worked out for the day the older brief can be opened: the link to it cannot name another day. */
  | { kind: 'due'; when: string; run: string | null; previous: string | null; previousDate: Day | null }
  /** No card at all: a brief that is not due, a day off, a person who has never had one, a paused brief with none today (ruled). */
  | { kind: 'none' };

export interface MineView {
  brief: BriefView;
  openItems: { id: string; text: string; done: boolean; line: string }[];
  reviews: { id: string; href: string | null; title: string; line: string }[];
  truncated: boolean;
  suggestions: { key: string; href: string | null; title: string; state: 'approved' | 'question' | 'rejected' | 'expired'; label: string; line: string }[];
  recent: { id: string; href: string | null; title: string; line: string }[];
}

export interface ViewOptions {
  /** A page read on a day after the one it was made (a tab left open past midnight): "today" and "yesterday" are said as dates, the brief by its weekday. */
  dated?: boolean;
}

const PART_ORDER: BriefPartName[] = ['needs', 'today', 'changed', 'due'];
/** "Read Monday's brief" names a weekday, so it is only offered for the last 6 days (a longer ago would name the wrong week). */
const PREVIOUS_DAYS = 6;

type Arrived = Extract<BriefView, { kind: 'arrived' }>;

/** The card of a brief that arrived. `today` is the day it is read on; `dated` says dates in place of "today" and "yesterday" (a tab left open past midnight, or an earlier brief). */
function arrivedView(b: Omit<Brief, 'isToday'>, zone: string, today: Day, dated: boolean): Arrived {
  const parts = PART_ORDER.map((name) => ({
    name,
    title: dated && name === 'today' ? formatDayLong(today) : dated && name === 'changed' ? W.datedChanged(formatDayShort(addDays(today, -1), today)) : W.parts[name],
    items: b.parts
      .filter((p) => p.part === name)
      .map((p) => ({
        text: p.text,
        from: p.source ? W.partSource(p.source.kind, p.source.sender, p.source.at ? formatWeekdayTime(p.source.at, zone, today) : null) : null,
        link: httpsOnly(p.source?.link),
      })),
  })).filter((p) => p.items.length > 0);
  return {
    kind: 'arrived',
    title: dated ? W.datedBrief(weekdayName(today)) : W.sections.brief,
    // (A brief that has no arrival time is shown with its date alone: the spec has no word for "arrived" without a time.)
    header: b.arrivedAt ? W.briefHeader(formatDayLong(b.date), formatTime(b.arrivedAt, zone)) : formatDayLong(b.date),
    sources: b.sources.map((s) => ({
      kind: s.kind,
      worked: s.worked,
      text: W.source(s.kind, s.worked, s.readUpTo ? formatTime(s.readUpTo, zone) : null, s.reason, dated ? [formatDayShort(today, today), formatDayShort(addDays(today, 1), today)] : undefined),
      reconnect: !s.worked && s.kind === 'meetings' ? W.reconnect(s.kind) : null,
    })),
    parts,
  };
}

/** An earlier brief, read on another day: its own date, never "today" or "yesterday", and no way to reconnect. It cannot be drawn without the time it arrived. */
export function pastBriefView(b: Omit<Brief, 'isToday'>, zone: string): Arrived {
  if (!b.arrivedAt) throw new Error('a brief with no arrival time cannot be drawn');
  const v = arrivedView(b, zone, b.date, true);
  // a way back to a source that was signed out on a morning that has gone is no use: not drawn
  return { ...v, sources: v.sources.map((s) => ({ ...s, reconnect: null })) };
}

/**
 * The card, by the core's own words. A brief it says is today's (`is_today`) is today's card whatever the status says: the morning run is off by default, so a person
 * with none makes briefs by asking, and `paused` or a day off must not hide one that is there. Without one of today, only `due` (and only for a person who has had briefs) is late.
 * An older brief is never shown under today's date.
 */
export function briefView(m: MineSetUp, zone: string, o: ViewOptions = {}): BriefView {
  const today = dayOf(m.now, zone);
  const b = m.brief;
  // (A brief that is today's but has no arrival time is shown too, its header the date alone: the spec has no word for "arrived" without a time. Only `due` calls that late.)
  if (b?.isToday && (b.arrivedAt || m.status !== 'due') && !(b.state === 'missing' && b.parts.length === 0 && m.status === 'due')) return arrivedView(b, zone, today, o.dated === true);
  // A tab left open past midnight with no connection (`dated`): "Today's brief hasn't arrived" was about a day that has gone, and may not be true any more
  // (it could have been made since), so it is not said. The arrived card above is a fact that stays true, so it is kept, in dates.
  if (o.dated) return { kind: 'none' };
  // Not arrived: late only when the core says `due`, for a person who has had a brief. Before the due time, on a day off, paused, or never: nothing is drawn.
  if (m.status !== 'due' || !m.hasHadBrief || !m.dueAt) return { kind: 'none' };
  const todays = b?.isToday ? b : null;
  const prev = b && !b.isToday ? b.date : null;
  const ago = prev ? daysBetween(prev, today) : 0;
  return {
    kind: 'due',
    when: W.notArrivedWhen(formatDayLong(today), formatTime(m.dueAt, zone), formatTime(m.now, zone)),
    // Run times are only told for today's own run.
    run: todays?.run ? W.notArrivedRun(formatTime(todays.run.start, zone), formatTime(todays.run.end, zone)) : null,
    previous: prev && ago >= 1 && ago <= PREVIOUS_DAYS ? W.readPrevious(weekdayName(prev)) : null,
    previousDate: prev && ago >= 1 && ago <= PREVIOUS_DAYS ? prev : null,
  };
}

export function mineView(m: MineSetUp, zone: string, o: ViewOptions = {}): MineView {
  const today = dayOf(m.now, zone);
  const dated = o.dated === true;
  return {
    brief: briefView(m, zone, o),
    truncated: m.truncated,
    openItems: m.openItems.map((i) => ({
      id: i.id,
      text: i.text,
      done: i.done,
      line: W.openItemDue(i.due ? { when: i.due === today && !dated ? 'today' : formatDayWithWeekday(i.due, today), time: null } : null, i.source ? { kind: i.source, on: null } : null),
    })),
    reviews: m.reviews.map((r) => ({ id: r.id, href: pageHref(r.id)?.replace('/page/', '/reviews/') ?? null, title: W.titleOf(r.title), line: W.reviewSent(r.suggester.name, formatWhen(r.sentAt, zone, today, dated)) })),
    suggestions: m.suggestions.map((s) => ({
      key: s.id,
      // the suggestion's own page (what happened to it, and what can be done)
      href: pageHref(s.id)?.replace('/page/', '/suggestion/') ?? null,
      title: W.titleOf(s.title),
      state: s.state,
      label: W.suggestionLabel[s.state],
      line:
        s.state === 'expired'
          ? W.suggestionExpired(s.by?.name ?? null)
          : s.state === 'approved'
            ? W.suggestionApproved(s.by?.name ?? '', formatDayShort(dayOf(s.on, zone), today))
            : W.suggestionAnswer(s.answer ?? '', s.by?.first ?? '', formatDayShort(dayOf(s.on, zone), today)),
    })),
    recent: m.recent.map((r) => ({ id: r.id, href: pageHref(r.id), title: W.titleOf(r.title), line: W.recentLine(r.place, formatWhen(r.at, zone, today, dated)) })),
  };
}

export const briefClock = (m: MineNew): string | null => (m.welcome.briefEnabled && m.welcome.briefTime ? formatTimeHM(m.welcome.briefTime) : null);
