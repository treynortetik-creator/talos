// What the Reviews board and one review say, worked out from what the core sent, in the person's zone, so it can be tested.
import { dayOf, formatDayShort, formatTime, type Day } from './dates.ts';
import type { PagePerson } from './server/types.ts';
import type { Proposal, ProposalRow, ProposalState } from './server/types-reviews.ts';
import { W } from './words.ts';

/** Days waiting from which the mark "Waiting [n] days" is drawn (my choice, UI-SPEC section 8). */
export const WAITING_FROM = 5;
export const waitingNote = (days: number): string | null => (days >= WAITING_FROM ? W.board.waiting(days) : null);

export type Tab = 'foryou' | 'yours' | 'decided';
export const isTab = (v: unknown): v is Tab => v === 'foryou' || v === 'yours' || v === 'decided';
/** The core's `view` for each tab (docs/API.md 11.3). */
export const VIEW: Record<Tab, 'waiting' | 'mine' | 'decided'> = { foryou: 'waiting', yours: 'mine', decided: 'decided' };

/** "today at 3:20 PM", "yesterday at 3:20 PM", or "Dec 4". */
export function recently(at: string, zone: string, today: Day): string {
  const d = dayOf(at, zone);
  const ago = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${d}T00:00:00Z`)) / 86_400_000);
  return ago === 0 ? `today at ${formatTime(at, zone)}` : ago === 1 ? `yesterday at ${formatTime(at, zone)}` : formatDayShort(d, today);
}
/** "Dec 7 at 3:20 PM" (the year only when it is not this year). */
export const dayAt = (at: string, zone: string, today: Day): string => `${formatDayShort(dayOf(at, zone), today)} at ${formatTime(at, zone)}`;
/** "Today at 9:14 AM", or "Dec 8 at 9:14 AM". */
export function todayAt(at: string, zone: string, today: Day): string {
  const r = recently(at, zone, today);
  return r.startsWith('today') ? `Today${r.slice(5)}` : r.startsWith('yesterday') ? `Yesterday${r.slice(9)}` : dayAt(at, zone, today);
}

export interface BoardRowView {
  id: string;
  href: string;
  title: string;
  what: string;
  line: string;
  waiting: string | null;
  chip: { text: string; tone: 'lake' | 'amber' | 'brick' | 'plain' } | null;
}

const TONE: Record<ProposalState, 'lake' | 'amber' | 'brick' | 'plain'> = { open: 'plain', changes_requested: 'amber', merged: 'lake', rejected: 'brick', withdrawn: 'plain', expired: 'amber' };
const why = (r: ProposalRow, tab: Tab): string => (tab === 'yours' ? W.board.yoursWhy : r.decideAs.includes('owner') ? W.board.owns : r.decideAs.includes('curator') ? W.board.curator : '');

export function boardRow(r: ProposalRow, tab: Tab, zone: string, today: Day): BoardRowView {
  const place = W.placeName(r.place.kind);
  const openable = r.decideAs.length > 0 && (tab !== 'yours' || r.state === 'open');
  const waiting = r.state === 'open' || r.state === 'changes_requested' ? waitingNote(r.waitingDays) : null;
  const line =
    tab === 'decided'
      ? `${place}. ${W.board.decidedLine(W.board.state[r.state], r.decidedBy ? (r.decidedBy.me ? W.you.toLowerCase() : r.decidedBy.name) : null, recently(r.decidedAt ?? r.createdAt, zone, today))}`
      : [`${place}.`, why(r, tab), waiting ? '' : `${W.board.sent(recently(r.createdAt, zone, today))}`].filter(Boolean).join(' ');
  return {
    id: r.id,
    href: tab === 'yours' && !openable ? `/suggestion/${r.id}` : `/reviews/${r.id}`,
    title: W.titleOf(r.title),
    what: r.proposer.me ? W.board.mineWhat(r.summary) : W.board.what(r.proposer.name, r.summary),
    line,
    waiting,
    chip: tab === 'foryou' ? null : { text: W.board.state[r.state], tone: TONE[r.state] },
  };
}

export type ReviewKind = 'open' | 'own' | 'ownDone' | 'decidedByMe' | 'decidedByOther' | 'asked' | 'closed' | 'mineOnly';
/** Which screen one review is, from the proposal alone (the server decides again on every write). */
export function reviewKind(p: Proposal): ReviewKind {
  switch (p.state) {
    case 'open':
      return p.can.decide ? (p.proposer.me ? 'own' : 'open') : 'mineOnly';
    case 'changes_requested':
      return p.can.decide ? 'asked' : 'mineOnly';
    case 'merged':
      return p.selfApproved && p.decidedBy?.me ? 'ownDone' : p.decidedBy?.me ? 'decidedByMe' : 'decidedByOther';
    case 'rejected':
      return p.decidedBy?.me ? 'decidedByMe' : 'decidedByOther';
    default:
      return 'closed';
  }
}

export type Did = 'approved' | 'rejected' | 'asked' | 'withdrawn' | 'expired';
/** What last happened to a proposal that is no longer open for a decision, and who did it. `asOwner` is null when the core does not say. */
export function outcomeOf(p: Proposal): { did: Did; who: PagePerson | null; at: string; asOwner: boolean | null } | null {
  const last = (kind: string) => [...p.events].reverse().find((e) => e.kind === kind);
  if (p.state === 'merged' || p.state === 'rejected') {
    return { did: p.state === 'merged' ? 'approved' : 'rejected', who: p.decidedBy, at: p.decidedAt ?? last(p.state === 'merged' ? 'approved' : 'rejected')?.at ?? p.createdAt, asOwner: p.decidedAs === null ? null : p.decidedAs === 'owner' };
  }
  const kind = p.state === 'changes_requested' ? 'asked' : p.state === 'withdrawn' ? 'withdrawn' : p.state === 'expired' ? 'expired' : null;
  if (!kind) return null;
  const e = last(kind);
  return { did: kind, who: e?.by ?? null, at: e?.at ?? p.createdAt, asOwner: null };
}

export const nameOf = (x: PagePerson | null | undefined, fallback = ''): string => (x ? (x.me ? W.you : x.name) : fallback);

import { firstChange, unifiedPanels, type Panels } from './diffview.ts';
import type { ProposalView } from './server/types-reviews.ts';

/** The two panels of a proposal's change (from the core's own diff), 'tooLarge' when the core would not work it out. No rows when the words of the page are not changed. */
export function changePanels(v: ProposalView): Panels | 'tooLarge' {
  if (v.diffText === '') return { left: [], right: [], removed: 0, added: 0 };
  const p = unifiedPanels(v.diffText);
  return 'tooLarge' in p ? 'tooLarge' : p;
}

/** What the change took away and what it put in: the one line or title when they changed, else the first changed words of the page. */
export function summaryOf(v: ProposalView): { old: string | null; neu: string | null } {
  const f = v.fields.find((x) => x.field === 'one_line') ?? v.fields.find((x) => x.field === 'title');
  if (f) return { old: f.before || null, neu: f.after || null };
  const p = changePanels(v);
  return p === 'tooLarge' ? { old: null, neu: null } : firstChange(p);
}

/** Who decided first, and what, for the note on a decision that was refused: from the proposal as the core answered it. When it does not say, `did` is "unknown": nothing is guessed. */
export function beatenOf(o: ReturnType<typeof outcomeOf>): { did: string; who: string | null; asOwner: boolean | null; at: string | null } {
  return o ? { did: o.did, who: o.who ? (o.who.me ? 'You' : o.who.name) : null, asOwner: o.asOwner, at: o.at } : { did: 'unknown', who: null, asOwner: null, at: null };
}
