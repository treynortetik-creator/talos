// Typed fixtures in the shapes of the API (docs/API.md), for the mock core. Invented ordinary names; none from the boards, no real company, person or product.
// Times are written in a fixed zone (Asia/Tokyo, UTC+9, no daylight saving) so they read the same all year, and are sent as UTC instants (a trailing Z).
import { wikiLink } from '../../../test/fixture-links.ts';
import { PATHS } from '../../src/lib/server/paths.ts';

export const ZONE = 'Asia/Tokyo';
/** An instant: a day and a clock time in the fixtures' zone, as UTC with a Z, whole seconds. */
export const at = (day: string, clock: string): string => new Date(`${day}T${clock}:00+09:00`).toISOString().replace('.000Z', 'Z');
const NOW = at('2026-12-08', '09:20');
const LATE_NOW = at('2026-12-08', '07:52');

export const ME = { name: 'Tamsin Okafor', first: 'Tamsin' };
const bram = { name: 'Bram Ostrow', first: 'Bram' };
const lucinda = { name: 'Lucinda Varga', first: 'Lucinda' };
const dov = { name: 'Dov Pellegrin', first: 'Dov' };
const odette = { name: 'Odette Marsh', first: 'Odette' };
const idris = { name: 'Idris Calloway', first: 'Idris' };

/** A page id: 00000000-0000-4000-8000-00000000000n */
export function P(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

type Json = Record<string, unknown>;
/** For the mock core's other files: a plain object as the API sends it. */
export type MockJson = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export const COMPANY_ID = '00000000-0000-0000-0000-00000000c0c0';
export const TEAM_ID = '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01';
const WORKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri'];
const uid = (n: number): string => `11111111-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;
const who = (p: { name: string }, n: number, me = false): Json => ({ id: uid(n), display_name: p.name, is_me: me });
const meP = who(ME, 1, true);
export const place = (kind: 'mine' | 'team' | 'company'): Json => (kind === 'mine' ? { kind, id: 'mine', name: 'Mine' } : kind === 'team' ? { kind, id: TEAM_ID, name: 'Dispatch' } : { kind, id: COMPANY_ID, name: 'Quillon Works' });

// ---- GET /api/me
export const ME_BODY: Json = {
  id: 'person-demo-4d21', display_name: ME.name, time_zone: ZONE, time_zone_set: true, reviews_waiting: 3,
  company: { id: COMPANY_ID, name: 'Quillon Works' }, company_role: 'member', teams: [{ id: TEAM_ID, name: 'Dispatch', role: 'member' }],
  settings: { brief: { enabled: true, time: '06:37', workdays: WORKDAYS } },
};
export const SECOND = { name: 'Quentin Ashby', first: 'Quentin', id: 'person-demo-9b07' };
export const ME_STATES: Record<string, Json> = {
  default: ME_BODY,
  zero: { ...ME_BODY, reviews_waiting: 0 },
  second: { ...ME_BODY, id: SECOND.id, display_name: SECOND.name },
  nozone: { ...ME_BODY, time_zone: null, time_zone_set: false },
  noteam: { ...ME_BODY, teams: [] },
  // Ana, a curator of Atlas and of the company (the seed's ana); Ben, a member of Atlas (the seed's ben). Neutral names, for the My team and Company lists.
  atlas: { ...ME_BODY, id: 'person-ana-1c07', display_name: 'Ana', company: { id: COMPANY_ID, name: 'Example Co' }, company_role: 'curator', teams: [{ id: TEAM_ID, name: 'Atlas', role: 'curator' }] },
  atlasmember: { ...ME_BODY, id: 'person-ben-5e33', display_name: 'Ben', company: { id: COMPANY_ID, name: 'Example Co' }, company_role: 'member', teams: [{ id: TEAM_ID, name: 'Atlas', role: 'member' }] },
  /** A curator of Atlas with no company role beyond member: the company's button is the suggestion. */
  atlasteamonly: { ...ME_BODY, id: 'person-ana-1c07', display_name: 'Ana', company: { id: COMPANY_ID, name: 'Example Co' }, company_role: 'member', teams: [{ id: TEAM_ID, name: 'Atlas', role: 'curator' }] },
  twoteams: { ...ME_BODY, teams: [{ id: TEAM_ID, name: 'Dispatch', role: 'member' }, { id: uid(90), name: 'Yard', role: 'curator' }] },
  badzone: { ...ME_BODY, time_zone: 'Nowhere/Land' },
};

// ---- GET /api/start
const row = (n: number, title: string, kind: 'mine' | 'team' | 'company', updated: string): Json => ({
  id: P(n), kind: 'page', title, one_line: 'One line.', place: place(kind), section: null, owner: meP, checked_date: '2026-12-01',
  review: { by: '2027-03-01', status: 'ok', days_left: 90 }, version: 1, updated_at: updated,
});
const proposal = (n: number, over: Json): Json => ({
  id: `e41b6f08-2d77-4c53-b9a0-3f1d8a6c7e${String(n).padStart(2, '0')}`, kind: 'change', state: 'open', place: place('team'), page: { id: P(2), title: 'x' }, title: 'x', summary: 'A reason.',
  proposer: who(ME, 1, true), reviewer: who(ME, 1, true), created_at: at('2026-12-07', '10:00'), expires_at: at('2026-12-14', '10:00'), waiting_days: 1,
  decided_at: null, decided_by: null, note: null, self_approved: false, decide_as: ['curator'], ...over,
});
const settled = {
  open_items: { total_open: 3, items: [
    { id: 'f7a2d5c1-6b94-4e08-a3d7-0c9e1b2f4a61', text: 'Send holiday phone hours to Lucinda Varga', due: '2026-12-08', source: { kind: 'chat', link: null }, done: false, done_at: null },
    { id: 'f7a2d5c1-6b94-4e08-a3d7-0c9e1b2f4a62', text: 'Answer Bram on the Larkin Road desks', due: '2026-12-08', source: { kind: 'mail', link: null }, done: false, done_at: null },
    { id: 'f7a2d5c1-6b94-4e08-a3d7-0c9e1b2f4a63', text: 'November returns figures for Odette', due: '2026-12-09', source: null, done: false, done_at: null },
  ] },
  reviews: { total: 3, items: [
    proposal(1, { title: 'Cracked pallets: who to call', proposer: who(lucinda, 3), created_at: at('2026-12-07', '10:00') }),
    proposal(2, { title: 'Credit note wording', proposer: who(dov, 4), created_at: at('2026-12-04', '10:00') }),
    proposal(3, { title: 'Weekend door cover', proposer: who(idris, 5), created_at: at('2026-12-03', '10:00') }),
  ] },
  suggestions: { items: [
    proposal(11, { state: 'merged', title: 'Freight times', page: { id: P(3), title: 'Freight times' }, reviewer: who(odette, 6), decided_by: who(odette, 6), decided_at: at('2026-12-07', '11:00'), note: 'Thanks.' }),
    proposal(12, { state: 'changes_requested', title: 'Guarantee wording', page: { id: P(4), title: 'Guarantee wording' }, reviewer: who(odette, 6), decided_by: who(odette, 6), decided_at: at('2026-12-07', '12:00'), note: 'Does this cover display models?' }),
    proposal(13, { state: 'rejected', title: 'Closing days', page: { id: P(2), title: 'Closing days' }, reviewer: who(dov, 4), decided_by: who(dov, 4), decided_at: at('2026-12-04', '12:00'), note: 'Already on the calendar page.' }),
    // not outcomes: never shown
    proposal(14, { state: 'open', title: 'Still waiting one' }),
    proposal(15, { state: 'withdrawn', title: 'Taken back one' }),
  ] },
  recent_pages: [row(1, 'Phone cover over the break', 'mine', at('2026-12-07', '09:00')), row(2, 'Returns: the window for sending back', 'team', at('2026-12-04', '09:00')), row(5, 'Notes on how I work', 'mine', at('2026-12-01', '09:00'))],
  expired_pages: { total: 1, items: [row(4, 'An old page', 'team', at('2026-10-01', '09:00'))] },
  reading: [{ place: place('team'), page_count: 14 }, { place: place('company'), page_count: 86 }],
};
const src = (kind: string, state: string, note: string | null = null, readUpTo: string | null = null): Json => ({ kind, name: kind, state, read_up_to: readUpTo, note });
const item = (text: string, kind: string | null, sender: string | null, when: string | null, link: string | null = null): Json => ({ text, source_kind: kind, sender, at: when, link });
const arrivedBrief = (over: Json = {}): Json => ({
  id: 'a6f0c9d4-1e83-4b27-8c15-5d2e7b9f0a31', date: '2026-12-08', is_today: true, state: 'partial', title: 'Tuesday, December 8',
  due_at: at('2026-12-08', '06:37'), arrived_at: at('2026-12-08', '06:41'), opened_at: null,
  run: { started_at: at('2026-12-08', '06:37'), ended_at: at('2026-12-08', '06:44') },
  sources: [
    src('mail', 'arrived', null, at('2026-12-08', '06:38')), src('calendar', 'arrived', 'Today and tomorrow'), src('chat', 'arrived', null, at('2026-12-08', '06:39')), src('meetings', 'missing', 'Signed out'),
  ],
  parts: {
    needs_you: [
      item('Bram Ostrow wants a yes or no on the Larkin Road replacement desks. The truck leaves at noon.', 'mail', null, at('2026-12-07', '16:12'), 'https://mail.example.test/m/1'),
      item('Lucinda Varga needs the holiday phone hours by the end of today.', 'chat', null, at('2026-12-07', '15:40'), 'http://chat.example.test/c/2'),
    ],
    today: [item('10:00 AM Dispatch check-in, 30 minutes.', null, null, null), item('2:00 PM Call about the Larkin Road school order, with Bram and Dov.', null, null, null)],
    changed: [item('Delivery is full for the week of December 21.', 'chat', 'Dov Pellegrin', at('2026-12-07', '17:05'), 'https://chat.example.test/c/3')],
    due_48h: [item('November returns figures to Odette Marsh, Wednesday at 12:00 PM.', null, null, null)],
  },
  body: 'Markdown for the assistant. <script>window.__pwned=1</script> It is never shown.',
  ...over,
});
const due = (status: string, over: Json = {}): Json => ({
  status, date: '2026-12-08', due_at: at('2026-12-08', '06:37'), time: '06:37', time_zone: ZONE, workdays: WORKDAYS, enabled: true, has_had_brief: true, ...over,
});
const start = (over: Json = {}): Json => ({
  generated_at: NOW, setup: { state: 'done' }, brief_due: due('arrived'), latest_brief: arrivedBrief(), ...settled, ...over,
});

export const START: Record<string, Json> = {
  arrived: start(),
  partial: start({ latest_brief: arrivedBrief({ state: 'partial', sources: [src('mail', 'arrived', null, at('2026-12-08', '06:38')), src('chat', 'missing', 'Something else'), src('meetings', 'missing', 'Signed out'), src('files', 'partial', null)], parts: { needs_you: [], today: [item('10:00 AM Dispatch check-in, 30 minutes.', null, null, null)], changed: [], due_48h: [] } }) }),
  // Due and nothing arrived: a brief of today with no parts that reported its run (state missing), or none of today at all.
  notarrived: start({ generated_at: LATE_NOW, brief_due: due('due'), latest_brief: arrivedBrief({ state: 'missing', arrived_at: at('2026-12-08', '06:44'), sources: [], parts: { needs_you: [], today: [], changed: [], due_48h: [] } }) }),
  stale: start({ generated_at: LATE_NOW, brief_due: due('due'), latest_brief: arrivedBrief({ date: '2026-12-07', is_today: false, state: 'arrived', run: null }) }),
  // today's brief with no arrival time, status arrived: shown, its header the date alone
  noarrival: start({ latest_brief: arrivedBrief({ arrived_at: null }) }),
  // never had one: no card, whatever the status
  none: start({ generated_at: LATE_NOW, brief_due: due('none_yet', { due_at: null, has_had_brief: false }), latest_brief: null }),
  // the core contradicting itself ("due" for a person who never had a brief): none_yet wins while has_had_brief is false
  contradict: start({ generated_at: LATE_NOW, brief_due: due('due', { has_had_brief: false }), latest_brief: null }),
  // off by default: a person who makes briefs by asking has today's, and it shows whatever the status says
  paused: start({ brief_due: due('paused', { enabled: false, due_at: null }) }),
  pausednone: start({ brief_due: due('paused', { enabled: false, due_at: null }), latest_brief: arrivedBrief({ date: '2026-12-07', is_today: false, run: null }) }),
  empty: start({ open_items: { total_open: 0, items: [] }, reviews: { total: 0, items: [] }, suggestions: { items: [] }, recent_pages: [], latest_brief: arrivedBrief({ parts: { needs_you: [], today: [item('10:00 AM Dispatch check-in, 30 minutes.', null, null, null)], changed: [], due_48h: [] } }) }),
  // An item that is done keeps showing as done.
  done: start({ open_items: { total_open: 2, items: (settled.open_items.items as Json[]).map((i, n) => (n === 0 ? { ...i, done: true, done_at: at('2026-12-08', '08:00') } : i)) } }),
  beforedue: start({ generated_at: at('2026-12-08', '05:50'), brief_due: due('not_yet'), latest_brief: arrivedBrief({ date: '2026-12-07', is_today: false, run: null }) }),
  dayoff: start({ brief_due: due('not_a_workday', { due_at: null }), latest_brief: arrivedBrief({ date: '2026-12-07', is_today: false, run: null }) }),
  // A brief dated tomorrow (a clock that is wrong): not today's.
  future: start({ generated_at: LATE_NOW, brief_due: due('due'), latest_brief: arrivedBrief({ date: '2026-12-09', is_today: false, run: null }) }),
  weeksold: start({ generated_at: LATE_NOW, brief_due: due('due'), latest_brief: arrivedBrief({ date: '2026-11-16', is_today: false, run: null }) }),
  expired: start({ suggestions: { items: [proposal(21, { state: 'expired', title: 'Weekend door cover', reviewer: who(odette, 6), expires_at: at('2026-12-06', '10:00') }), proposal(22, { state: 'expired', title: 'A new page nobody read', kind: 'new_page', page: null, reviewer: null })] } }),
  new: start({
    setup: { state: 'not_started' }, brief_due: due('none_yet', { due_at: null, has_had_brief: false }), latest_brief: null,
    open_items: { total_open: 0, items: [] }, reviews: { total: 0, items: [] }, suggestions: { items: [] }, recent_pages: [],
  }),
  /** Not set up, with pages already in Mine from an import: `mine.page_count` is in every set-up state. */
  newimported: start({
    setup: { state: 'not_started' }, brief_due: due('none_yet', { due_at: null, has_had_brief: false }), latest_brief: null,
    open_items: { total_open: 0, items: [] }, reviews: { total: 0, items: [] }, suggestions: { items: [] }, mine: { page_count: 12 },
    recent_pages: [row(1, 'Phone cover over the break', 'mine', at('2026-12-07', '09:00')), row(5, 'Notes on how I work', 'mine', at('2026-12-01', '09:00'))],
  }),
  /** The same with the count and no pages listed: the count is said, with no link. */
  newimportedone: start({
    setup: { state: 'not_started' }, brief_due: due('none_yet', { due_at: null, has_had_brief: false }), latest_brief: null,
    open_items: { total_open: 0, items: [] }, reviews: { total: 0, items: [] }, suggestions: { items: [] }, mine: { page_count: 1 }, recent_pages: [],
  }),
  /** A core that has the field and nothing in Mine. */
  newzero: start({
    setup: { state: 'not_started' }, brief_due: due('none_yet', { due_at: null, has_had_brief: false }), latest_brief: null,
    open_items: { total_open: 0, items: [] }, reviews: { total: 0, items: [] }, suggestions: { items: [] }, mine: { page_count: 0 }, recent_pages: [],
  }),
  newoff: start({ setup: { state: 'not_started' }, brief_due: due('none_yet', { due_at: null, has_had_brief: false, enabled: false }), latest_brief: null, open_items: { total_open: 0, items: [] }, reviews: { total: 0, items: [] }, suggestions: { items: [] }, recent_pages: [] }),
  newnoteam: start({ setup: { state: 'not_started' }, brief_due: due('none_yet', { due_at: null, has_had_brief: false }), latest_brief: null, reading: [{ place: place('company'), page_count: 86 }], open_items: { total_open: 0, items: [] }, reviews: { total: 0, items: [] }, suggestions: { items: [] }, recent_pages: [] }),
  inprogress: start({ setup: { state: 'in_progress' } }),
};
START.weird = start({
  // two sources of one kind, one of a kind we have no words for, a part from a kind we have no words for
  latest_brief: arrivedBrief({
    sources: [src('mail', 'arrived', null, at('2026-12-08', '06:38')), src('mail', 'missing', 'other'), src('carrier-pigeon', 'arrived')],
    parts: { needs_you: [item('From a pigeon.', 'carrier-pigeon', null, null)], today: [], changed: [], due_48h: [], extra_part: [item('Not a part.', null, null, null)] },
  }),
  recent_pages: [row(1, 'Phone cover over the break', 'mine', at('2026-12-07', '09:00')), row(1, 'Phone cover over the break', 'mine', at('2026-12-07', '10:00')), row(2, '', 'team', at('2026-12-04', '09:00'))],
  reviews: { total: 2, items: [proposal(1, { title: 'Backwards \u202Etitle\u202C here', proposer: who(lucinda, 3) }), proposal(1, { title: '   ', proposer: who(dov, 4) })] },
});
/** More than we show: the list is cut and the screen says so. */
START.huge = start({ open_items: { total_open: 2_300, items: Array.from({ length: 2_300 }, (_, i) => ({ ...(settled.open_items.items[0] as Json), id: `f7a2d5c1-6b94-4e08-a3d7-${String(i).padStart(12, '0')}`, text: `Item ${i}` })) } });
/** Shapes the core must never be trusted with: each must end as "failed", not as a screen that loads forever. */
export const BAD_START: Record<string, Json> = {
  baddue: start({ open_items: { total_open: 1, items: [{ ...(settled.open_items.items[0] as Json), due: '2026-12-8' }] } }),
  nullsug: start({ suggestions: null }),
  dupids: start({ reviews: { total: 2, items: [settled.reviews.items[0] as Json, settled.reviews.items[0] as Json] } }),
  badstate: start({ brief_due: due('sometime') }),
  noparts: start({ latest_brief: { ...arrivedBrief(), parts: { today: [] } } }),
};
Object.assign(START, BAD_START);

// ---- GET /api/pages/:id (docs/API.md 6.3 and 8.1): the whole page, in the API's own shape
export const TODAY = '2026-12-08';
const dayNum = (d: string): number => Date.parse(`${d}T00:00:00Z`) / 86_400_000;
export const reviewOf = (by: string | null): Json | null => {
  if (!by) return null;
  const left = dayNum(by) - dayNum(TODAY);
  return { by, status: left < 0 ? 'late' : left <= 7 ? 'due_soon' : 'ok', days_left: left };
};
export const who2 = (p: { name: string }, n: number, me = false): Json => ({ id: uid(n), display_name: p.name, is_me: me });
const sunniva = { name: 'Sunniva Roe', first: 'Sunniva' };
export interface PageIn {
  n: number; kind?: 'mine' | 'team' | 'company'; title: string; one: string; body: string; owner: { name: string }; ownerN: number; me?: boolean;
  source: { text: string; link: string | null; date: string | null } | null; checked: string; by: string | null; version: number;
  last: { at: string; by: { name: string }; byN: number; me?: boolean; self?: boolean };
  can: { edit?: boolean; propose?: boolean; decide?: boolean; check?: boolean }; linkedFrom?: Json[]; disagreements?: Json[]; links?: Json[];
}
export const fullPage = (o: PageIn): Json => ({
  id: P(o.n), kind: 'page', rule: null, place: place(o.kind ?? 'mine'), title: o.title, one_line: o.one, aliases: [], body: o.body, body_format: 'markdown', section: null,
  owner: who2(o.owner, o.ownerN, o.me), source: o.source, checked_date: o.checked, review: reviewOf(o.by), version: o.version, status: 'current',
  created_at: at('2026-09-01', '10:00'), updated_at: o.last.at, updated_by: who2(o.last.by, o.last.byN, o.last.me),
  last_change: { version: o.version, at: o.last.at, by: who2(o.last.by, o.last.byN, o.last.me), self_approved: o.last.self ?? false },
  links: o.links ?? [], linked_from: o.linkedFrom ?? [], linked_from_more: false, disagreements: o.disagreements ?? [],
  deciders: o.kind === 'mine' || !o.kind ? [] : [{ person: who2(o.owner, o.ownerN, o.me), role: 'owner' }], open_proposals: 0,
  can: { edit: o.can.edit ?? false, propose: o.can.propose ?? false, decide: o.can.decide ?? false, check: o.can.check ?? false },
});
const ref = (n: number, title: string, kind: 'mine' | 'team' | 'company', checked: string): Json => ({ id: P(n), title, place: place(kind), owner: null, checked_date: checked, review: null });

const RAW_PAGES: Record<string, Json> = {
  [P(1)]: fullPage({
    n: 1, title: 'Phone cover over the break', one: "Who answers the phones from December 21 to January 2, and what's still open.",
    body: 'Phones stay open 9:00 AM to 3:00 PM on working days between the holidays. Nobody covers December 25 or January 1. See ' + wikiLink('Weekend door cover') + ' and ' + wikiLink('Office calendar|the office calendar') + '.\n\n## What was said\n\n> "We can do nine to three if Idris takes the first week and I take the second. Need your yes by Tuesday."\n> Lucinda Varga, chat, Dec 7, 2026 at 3:40 PM. Saved by your Claude in this morning\'s brief.\n\n## Still open\n\n- Say yes to Lucinda by the end of today.\n- Ask Idris about the afternoon of December 23.',
    owner: ME, ownerN: 1, me: true, source: { text: 'Chat with Lucinda Varga', link: 'https://chat.example.test/c/9', date: '2026-12-07' }, checked: '2026-12-08', by: '2027-01-04', version: 3,
    last: { at: at('2026-12-08', '06:41'), by: ME, byN: 1, me: true }, can: { edit: true, check: true },
    linkedFrom: [{ id: P(2), title: 'Weekend door cover', place: place('team') }, { id: P(3), title: 'Office calendar', place: place('company') }],
    // the server resolved the first link only: "Office calendar" has no page this reader may open
    links: [{ raw: 'Weekend door cover', id: P(2) }],
  }),
  [P(2)]: fullPage({
    n: 2, kind: 'team', title: 'Returns: the window for sending back', one: 'Unopened shelving: 30 days to send back, desks 14.',
    body: 'Customers can send back unopened shelving within 30 days of delivery and desks within 14 days. The clock starts on the day the truck arrives, not the day they ordered.\n\n## Who pays for the truck\n\nIf we sent the wrong thing, we pay. If the customer changed their mind, they pay.\n\n## What we do not take back\n\n- Desks cut to a custom width.\n- Anything already screwed to a wall.',
    owner: dov, ownerN: 4, source: { text: 'Returns meeting', link: 'https://files.example.test/f/4', date: '2026-09-02' }, checked: '2026-09-03', by: '2026-12-01', version: 5,
    last: { at: at('2026-09-03', '10:00'), by: dov, byN: 4 }, can: { propose: true },
    linkedFrom: [{ id: P(4), title: 'Credit note letters', place: place('team') }],
    disagreements: [{ page: { ...ref(3, 'Returns policy', 'company', '2026-11-17'), owner: who2(odette, 6) }, one_line: 'Unopened shelving: 45 days to send back.', source_date: '2026-11-16', checked_date: '2026-11-17' }],
  }),
  [P(3)]: fullPage({
    n: 3, kind: 'company', title: 'Returns policy', one: 'The company rule for sending things back.',
    body: 'Unopened shelving may be sent back within **45 days** of delivery. See [the policy](https://files.example.test/f/policy) for the wording.',
    owner: odette, ownerN: 6, source: null, checked: '2026-11-17', by: '2027-05-17', version: 2, last: { at: at('2026-11-17', '10:00'), by: odette, byN: 6, self: true }, can: { propose: true },
  }),
  [P(4)]: fullPage({
    n: 4, kind: 'team', title: 'Credit note letters', one: 'The words we use when we credit an account.', body: 'Start with the order number. Say the amount once.', owner: sunniva, ownerN: 7,
    source: { text: 'Finance chat', link: 'http://finance.example.test/chat', date: '2026-10-12' }, checked: '2026-10-12', by: '2026-12-11', version: 1,
    last: { at: at('2026-10-12', '10:00'), by: sunniva, byN: 7 }, can: { propose: true },
  }),
  // Hostile text: none of it may become markup or a link.
  [P(5)]: fullPage({
    n: 5, title: 'Notes on how I work', one: 'Plain notes.',
    body: '<script>window.__pwned=1</script> [click me](javascript:window.__pwned=1) **bold** [fine](https://example.test/ok) <img src=x onerror="window.__pwned=1">\n\n- [data](data:text/html;base64,PHNjcmlwdD4=)',
    owner: ME, ownerN: 1, me: true, source: null, checked: '2026-12-01', by: '2027-03-01', version: 1, last: { at: at('2026-12-01', '09:00'), by: ME, byN: 1, me: true }, can: { edit: true, check: true },
  }),
  // Mine, with no source and no review date: the editor starts from nothing there.
  [P(6)]: fullPage({
    n: 6, title: 'Bare page', one: 'Nothing else filled in.', body: 'Just words.', owner: ME, ownerN: 1, me: true, source: null, checked: '2026-12-01', by: null, version: 1,
    last: { at: at('2026-12-01', '09:00'), by: ME, byN: 1, me: true }, can: { edit: true, check: true },
  }),
  // Long source names, with a link and without: the facts row must wrap them without a stray comma.
  [P(17)]: fullPage({
    n: 17, title: 'Long source with a link', one: 'A source whose name is long.', body: 'Words.', owner: ME, ownerN: 1, me: true,
    source: { text: 'Chat with Lucinda Varga and the whole dispatch group about the holiday phone cover', link: 'https://chat.example.test/c/17', date: '2026-12-07' }, checked: '2026-12-08', by: '2027-01-04', version: 1,
    last: { at: at('2026-12-08', '06:41'), by: ME, byN: 1, me: true }, can: { edit: true, check: true },
  }),
  [P(18)]: fullPage({
    n: 18, title: 'Long source with no link', one: 'A source whose name is long.', body: 'Words.', owner: ME, ownerN: 1, me: true,
    source: { text: 'Chat with Lucinda Varga and the whole dispatch group about the holiday phone cover', link: null, date: '2026-12-07' }, checked: '2026-12-08', by: '2027-01-04', version: 1,
    last: { at: at('2026-12-08', '06:41'), by: ME, byN: 1, me: true }, can: { edit: true, check: true },
  }),
  // A source with text and no date (the core sends `date: null`), without a link and with one: the facts row says the name and no date, and no stray comma.
  [P(20)]: fullPage({
    n: 20, title: 'Source with no date', one: 'A source that has no date.', body: 'Words.', owner: ME, ownerN: 1, me: true,
    source: { text: 'Chat with the dispatch group', link: null, date: null }, checked: '2026-12-08', by: '2027-01-04', version: 1,
    last: { at: at('2026-12-08', '06:41'), by: ME, byN: 1, me: true }, can: { edit: true, check: true },
  }),
  [P(21)]: fullPage({
    n: 21, title: 'Linked source with no date', one: 'A source with a link and no date.', body: 'Words.', owner: ME, ownerN: 1, me: true,
    source: { text: 'Dispatch group notes', link: 'https://chat.example.test/c/21', date: null }, checked: '2026-12-08', by: '2027-01-04', version: 1,
    last: { at: at('2026-12-08', '06:41'), by: ME, byN: 1, me: true }, can: { edit: true, check: true },
  }),
  // A page of mine that a search finds (test/mock/search.ts)
  [P(19)]: fullPage({
    n: 19, title: 'Order for the school hall', one: 'Four shelving units, ordered in October.', body: 'Asked about sending back four shelving units. Ordered in October, delivered November 12.',
    owner: ME, ownerN: 1, me: true, source: null, checked: '2026-12-01', by: null, version: 1, last: { at: at('2026-12-01', '09:00'), by: ME, byN: 1, me: true }, can: { edit: true, check: true },
  }),
};

/** A page of mine as the core makes it for POST /api/pages: version 1, today as the checked date, no review date, me as owner. */
export const minePage = (n: number, title: string, one: string, body: string): Json =>
  fullPage({ n, title, one, body, owner: ME, ownerN: 1, me: true, source: null, checked: TODAY, by: null, version: 1, last: { at: at(TODAY, '09:41'), by: ME, byN: 1, me: true }, can: { edit: true, check: true } });

export const PAGES: Record<string, Json> = RAW_PAGES;
/** Shapes the core must never be trusted with: each must end as "failed", not as a screen that loads forever. */
export const BAD_PAGE = P(13);
PAGES[BAD_PAGE] = { ...(PAGES[P(2)] as Json), id: BAD_PAGE, checked_date: 'yesterday' };
export const HANG_PAGE = P(12);
PAGES[HANG_PAGE] = { ...(PAGES[P(3)] as Json), id: HANG_PAGE, title: 'A page that is slow' };
export const WEIRD_PAGE = P(15);
PAGES[WEIRD_PAGE] = {
  ...(PAGES[P(2)] as Json), id: WEIRD_PAGE, title: '',
  disagreements: [{ page: { ...ref(3, 'This page', 'company', '2026-11-17'), owner: who2(odette, 6) }, one_line: 'Unopened shelving: 45 days to send back.', source_date: null, checked_date: '2026-11-17' }],
  linked_from: [{ id: P(1), title: 'Phone cover over the break', place: place('mine') }, { id: P(1), title: 'Phone cover over the break', place: place('mine') }],
};
export const HUGE_PAGE = P(16);
PAGES[HUGE_PAGE] = { ...(PAGES[P(4)] as Json), id: HUGE_PAGE, title: 'A page of great length', body: `Start of the text.\n\n${'A line of words that goes on. '.repeat(90_000)}` };

export const DOWN_PAGE = P(14);
export const MISSING = P(9);
export const FORBIDDEN = P(10);
export const SIGNED_OUT = P(11);

/** Which fixture answers /api/me, /api/start, the page, the set-up status and the briefs. Set at /__state by the tests. */
export interface MockState { shell: string; mine: string; setup: string; briefs: string }
export const DEFAULT_STATE: MockState = { shell: 'default', mine: 'arrived', setup: 'notconnected', briefs: 'default' };

export type Answer = { status: number; body: unknown; wait?: boolean };

export const UNAUTH: Answer = { status: 401, body: { error: { code: 'unauthenticated', message: 'Sign in to continue.', sign_in_url: '/sign-in' } } };

/** A failing core, the same for every set-up and brief path: signedout, forbidden, failed, unreachable. */
const FAILING: Record<string, Answer> = {
  signedout: UNAUTH,
  forbidden: { status: 403, body: { error: { code: 'forbidden', message: 'access off' } } },
  failed: { status: 500, body: { error: { code: 'server_error', message: 'secret detail' } } },
  unreachable: { status: 503, body: { error: { code: 'unavailable', message: 'down' } } },
  /** A core that is not finished: it has no such address (set-up is not ready on this server). */
  notready: { status: 404, body: { error: { code: 'not_found', message: 'not found' } } },
};

/** What the mock core answers to a GET. `state` picks the fixture; the web app never sees these names. `search` is the query of the request, with its "?". */
export function answer(path: string, state: MockState, search = '', pages: Record<string, Json> = PAGES): Answer {
  if (path === '/healthz') return { status: 200, body: { ok: true } };
  if (path === PATHS.setupStatus) {
    const failing = FAILING[state.setup];
    if (failing) return failing;
    if (state.setup === 'hang') return { status: 200, body: SETUP.connected, wait: true };
    const raw = SETUP[state.setup];
    return raw ? { status: 200, body: raw } : { status: 404, body: { error: { code: 'not_found', message: 'no such state' } } };
  }
  if (path === PATHS.briefsOn('').split('?')[0]) {
    const failing = FAILING[state.briefs];
    if (failing) return failing;
    const day = new URLSearchParams(search).get('date') ?? '';
    const id = BRIEF_ON[day];
    const item = id ? BRIEFS[id] : undefined;
    // the list of a day: at most one brief; the row's fields are the ones of API.md 14 (a row may carry a day other than the one asked for)
    return { status: 200, body: { items: item ? [{ ...(item as object), parts: undefined, sources: undefined, body: undefined, run: undefined }] : [], next_cursor: null } };
  }
  if (path.startsWith(`${PATHS.brief('')}`) && !path.slice(PATHS.brief('').length).includes('/')) {
    const failing = FAILING[state.briefs];
    if (failing) return failing;
    const id = decodeURIComponent(path.slice(PATHS.brief('').length));
    const b = BRIEFS[id];
    return b ? { status: 200, body: b } : { status: 404, body: { error: { code: 'not_found', message: 'not found' } } };
  }
  if (path === PATHS.me) {
    if (state.shell === 'signedout') return UNAUTH;
    if (state.shell === 'failed') return { status: 500, body: { error: { code: 'server_error', message: 'secret detail' } } };
    if (state.shell === 'forbidden') return { status: 403, body: { error: { code: 'forbidden', message: 'access off' } } };
    const me = ME_STATES[state.shell];
    return me ? { status: 200, body: me } : { status: 404, body: { error: { code: 'not_found', message: 'no such state' } } };
  }
  if (path === PATHS.start) {
    if (state.mine === 'signedout') return UNAUTH;
    if (state.mine === 'failed') return { status: 500, body: { error: { code: 'server_error', message: 'secret detail' } } };
    if (state.mine === 'forbidden') return { status: 403, body: { error: { code: 'forbidden', message: 'access off' } } };
    if (state.mine === 'unreachable') return { status: 503, body: { error: { code: 'unavailable', message: 'down' } } };
    if (state.mine === 'hang') return { status: 200, body: START.arrived, wait: true };
    const m = START[state.mine];
    return m ? { status: 200, body: m } : { status: 404, body: { error: { code: 'not_found', message: 'no such state' } } };
  }
  const prefix = PATHS.page('').replace(/\/$/, '');
  if (path.startsWith(`${prefix}/`) && !path.slice(prefix.length + 1).includes('/')) {
    const id = decodeURIComponent(path.slice(prefix.length + 1));
    if (id === SIGNED_OUT) return UNAUTH;
    if (id === FORBIDDEN) return { status: 403, body: { error: { code: 'forbidden', message: 'not yours' } } };
    if (id === DOWN_PAGE) return { status: 503, body: { error: { code: 'unavailable', message: 'down' } } };
    const page = pages[id];
    if (id === HANG_PAGE) return { status: 200, body: page, wait: true };
    return page ? { status: 200, body: page } : { status: 404, body: { error: { code: 'not_found', message: 'not found' } } };
  }
  return { status: 404, body: { error: { code: 'not_found', message: 'not found' } } };
}

// ---- Set-up (API.md 13): the core's own shape, with its own words for the questions, which the app must never show.
export const SETUP_LINES = ['claude mcp add --transport http --scope user nyx https://nyx.example.test/mcp', 'claude mcp login nyx'];
const KEYS = ['name_voice', 'work_team', 'off_plate', 'never', 'hours_brief', 'working_on'];
const CORE_TITLES = ['What to call the assistant, and how it should talk', 'What you really do, and who is on the team', 'What to take off your plate', 'What it must never do', 'Your hours, and when you want the brief', 'Three things you are working on'];
export const ANSWERS = [
  'Moth. Short and friendly, no long hellos.',
  'You run Dispatch for Quillon Works and report to Odette Marsh. Your team is Lucinda, Dov and Idris.',
  'Sorting the returns mailbox and the weekly figures.',
  'Promise a customer a delivery date.',
  '8:00 AM to 4:30 PM. Brief on workdays at 6:37 AM, your local time.',
  'Holiday phone cover, the returns clean-up, and the Larkin Road order.',
];
const ANSWER_AT = [at('2026-12-08', '09:05'), at('2026-12-08', '09:07'), at('2026-12-08', '09:08'), at('2026-12-08', '09:10'), at('2026-12-08', '09:12'), at('2026-12-08', '09:14')];
type RawState = 'answered' | 'asking' | 'not_yet';
const rq = (i: number, state: RawState, answer: string | null = state === 'answered' ? (ANSWERS[i] ?? null) : null) => ({
  n: i + 1, key: KEYS[i], title: CORE_TITLES[i], state, answer, answered_at: state === 'answered' ? (ANSWER_AT[i] ?? null) : null,
});
const SINCE = at('2026-12-08', '09:02');
/** API.md 6.2: a page reference (only the id and the title are read). */
const pref = (n: number, title: string) => ({ id: P(30 + n), title, place: place('mine'), owner: meP, checked_date: '2026-12-08', review: { by: '2027-03-08', status: 'ok', days_left: 90 } });
const FIRST_PAGES = [pref(1, 'How to work with me'), pref(2, 'My work'), pref(3, 'My open items')];
const rawSetup = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  state: 'not_connected',
  connection: { connected: false, since: null, last_seen_at: null, signed_in_as: null },
  connect: { mcp_url: 'https://nyx.example.test/mcp', lines: SETUP_LINES },
  sources: [],
  questions: KEYS.map((_, i) => rq(i, 'not_yet')),
  answered: 0, total: 6, current_question: null, last_activity_at: null, quiet_minutes: 0, missing_required: ['never'],
  done: false, done_at: null, first_pages: [], brief: { time: '06:37', time_zone: ZONE, first: 'none' },
  ...over,
});
const connection = { connected: true, since: SINCE, last_seen_at: at('2026-12-08', '09:12'), signed_in_as: ME.name };
// (not in the order of the screen: the app draws them in its own order)
const sources = [
  { kind: 'meetings', name: 'Meetings', on: false }, { kind: 'mail', name: 'Mail', on: true }, { kind: 'files', name: 'Files', on: true },
  { kind: 'chat', name: 'Chat messages', on: false }, { kind: 'calendar', name: 'Calendar', on: true },
];
const answeredThree = KEYS.map((_, i) => rq(i, i < 3 ? 'answered' : i === 3 ? 'asking' : 'not_yet'));
export const SETUP: Record<string, Record<string, unknown>> = {
  notconnected: rawSetup(),
  connected: rawSetup({ state: 'connected', connection, sources }),
  /** Connected before the assistant has said what it can read: `sources` is empty. */
  nosources: rawSetup({ state: 'connected', connection, sources: [] }),
  asking3: rawSetup({ state: 'asking', connection, sources, questions: answeredThree, answered: 3, current_question: 4, last_activity_at: at('2026-12-08', '09:08'), quiet_minutes: 1 }),
  asking1: rawSetup({ state: 'asking', connection, sources, questions: KEYS.map((_, i) => rq(i, i === 0 ? 'answered' : i === 1 ? 'asking' : 'not_yet')), answered: 1, current_question: 2, quiet_minutes: 0 }),
  paused3: rawSetup({ state: 'paused', connection, sources, questions: answeredThree, answered: 3, current_question: 4, last_activity_at: at('2026-12-08', '09:08'), quiet_minutes: 12 }),
  paused1: rawSetup({ state: 'paused', connection, sources, questions: KEYS.map((_, i) => rq(i, i === 0 ? 'answered' : i === 1 ? 'asking' : 'not_yet')), answered: 1, current_question: 2, quiet_minutes: 15 }),
  paused0: rawSetup({ state: 'paused', connection, sources, questions: KEYS.map((_, i) => rq(i, i === 0 ? 'asking' : 'not_yet')), answered: 0, current_question: 1, quiet_minutes: 30 }),
  ready: rawSetup({ state: 'ready_to_check', connection, sources, questions: KEYS.map((_, i) => rq(i, 'answered')), answered: 6, current_question: null, missing_required: [] }),
  /** Six answered, but the fourth, what it must never do, is empty: it can be read back, and cannot be saved. */
  missing: rawSetup({ state: 'ready_to_check', connection, sources, questions: KEYS.map((_, i) => rq(i, 'answered', i === 3 ? '' : undefined)), answered: 6, current_question: null, missing_required: ['never'] }),
  done: rawSetup({
    state: 'done', connection, sources, questions: KEYS.map((_, i) => rq(i, 'answered')), answered: 6, current_question: null, missing_required: [], done: true, done_at: at('2026-12-08', '09:20'),
    first_pages: FIRST_PAGES, brief: { time: '06:37', time_zone: ZONE, first: 'making' },
  }),
  /** The first brief has arrived. */
  donearrived: rawSetup({ state: 'done', connection, sources, questions: KEYS.map((_, i) => rq(i, 'answered')), answered: 6, current_question: null, missing_required: [], done: true, done_at: at('2026-12-08', '09:20'), first_pages: FIRST_PAGES, brief: { time: '06:37', time_zone: ZONE, first: 'arrived' } }),
  /** Saved, with nothing the core says about the pages or the time. */
  donebare: rawSetup({ state: 'done', connection, sources, questions: KEYS.map((_, i) => rq(i, 'answered')), answered: 6, current_question: null, missing_required: [], done: true, done_at: at('2026-12-08', '09:20'), brief: { time: null, time_zone: null, first: 'none' } }),
  /** A title that is only text, and a page id that is not an id (never put into an address). */
  donehostile: rawSetup({ state: 'done', connection, sources, questions: KEYS.map((_, i) => rq(i, 'answered')), answered: 6, current_question: null, missing_required: [], done: true, done_at: at('2026-12-08', '09:20'), first_pages: [{ ...FIRST_PAGES[0], title: '<img src=x onerror="window.__pwned=1"> **bold**' }, { ...FIRST_PAGES[1], id: '../settings' }, { ...FIRST_PAGES[2], title: `${'W'.repeat(400)}` }], brief: { time: '06:37', time_zone: ZONE, first: 'making' } }),
  oneline: rawSetup({ connect: { mcp_url: 'https://nyx.example.test/mcp', lines: [SETUP_LINES[0]] } }),
  manylines: rawSetup({ connect: { mcp_url: 'https://nyx.example.test/mcp', lines: [SETUP_LINES[0], 'claude plugin marketplace add example-market/nyx-plugins', 'claude plugin install nyx@example-market', SETUP_LINES[1]] } }),
  /** One line that is a single very long word: it must wrap, never scroll sideways. */
  longlines: rawSetup({ connect: { mcp_url: `https://nyx.example.test/${'m'.repeat(300)}`, lines: [`claude mcp add --transport http --scope user nyx https://nyx.example.test/${'a'.repeat(400)}`, SETUP_LINES[1]] } }),
  /** The person's own words are only ever text: none of this may become markup, a link or a script. */
  hostile: rawSetup({
    state: 'ready_to_check', connection: { ...connection, signed_in_as: '<img src=x onerror="window.__pwned=1">' }, sources,
    questions: KEYS.map((_, i) => rq(i, 'answered', i === 0 ? '<script>window.__pwned=1</script> **bold** [click](javascript:window.__pwned=1) {@html "<b>x</b>"}' : i === 1 ? `Line one\nLine two\n\nAfter a gap ${'w'.repeat(500)}` : i === 3 ? 'x'.repeat(5_000) : (ANSWERS[i] ?? null))),
    answered: 6, missing_required: [],
  }),
};
// Shapes the core must never be trusted with: each ends as "failed", never as a screen that loads for ever.
const withLines = (lines: unknown) => rawSetup({ connect: { mcp_url: 'https://nyx.example.test/mcp', lines } });
export const BAD_SETUP: Record<string, Record<string, unknown>> = {
  badstate: rawSetup({ state: 'half_done' }),
  badnoquestions: rawSetup({ questions: null }),
  badfive: rawSetup({ questions: KEYS.slice(0, 5).map((_, i) => rq(i, 'not_yet')) }),
  badorder: rawSetup({ questions: [...KEYS.map((_, i) => rq(i, 'not_yet'))].reverse() }),
  badnolines: withLines([]),
  badnull: withLines(null),
  badnewline: withLines([SETUP_LINES[0] + '\nrm -rf ~', SETUP_LINES[1]]),
  badbidi: withLines([`claude mcp add nyx \u202Ehttps://nyx.example.test/mcp`, SETUP_LINES[1]]),
  badlong: withLines([`claude mcp add nyx https://nyx.example.test/${'a'.repeat(2_100)}`, SETUP_LINES[1]]),
  badnumber: withLines([SETUP_LINES[0], 5]),
  badfirstpages: rawSetup({ first_pages: [{ id: 'x' }] }),
  badbrief: rawSetup({ brief: { time: '6:37', time_zone: null, first: 'none' } }),
  badfirst: rawSetup({ brief: { time: null, time_zone: null, first: 'soon' } }),
};
Object.assign(SETUP, BAD_SETUP);

// ---- Briefs (API.md 14): a day's brief and a brief by id, in the core's own shape.
export const B = (n: number): string => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`;
const apiBrief = (id: string, date: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id, date, is_today: false, state: 'partial', title: `Brief for ${date}`, due_at: at(date, '06:37'), arrived_at: at(date, '06:41'), opened_at: null,
  run: { started_at: at(date, '06:37'), ended_at: at(date, '06:44') },
  sources: [
    { kind: 'mail', name: 'Mail', state: 'arrived', read_up_to: at(date, '06:38'), note: null },
    { kind: 'calendar', name: 'Calendar', state: 'arrived', read_up_to: null, note: 'Today and tomorrow' },
    { kind: 'meetings', name: 'Meetings', state: 'missing', read_up_to: null, note: 'Signed out' },
  ],
  parts: {
    needs_you: [{ text: 'Bram Ostrow asked for a yes or no on the Larkin Road desks.', source_kind: 'mail', sender: null, at: at(date, '05:50'), link: 'https://mail.example.test/m/7' }],
    today: [{ text: '10:00 AM Dispatch check-in, 30 minutes.', source_kind: null, sender: null, at: null, link: null }],
    changed: [], due_48h: [],
  },
  body: 'Markdown for the assistant to read...',
  ...over,
});
export const BRIEFS: Record<string, unknown> = {
  [B(1)]: apiBrief(B(1), '2026-12-07'),
  [B(2)]: apiBrief(B(2), '2026-12-05', { state: 'arrived', sources: [{ kind: 'mail', name: 'Mail', state: 'arrived', read_up_to: at('2026-12-05', '06:38'), note: null }], parts: { needs_you: [], today: [{ text: 'A quiet Saturday.', source_kind: null, sender: null, at: null, link: null }], changed: [], due_48h: [] } }),
  // every source failed
  [B(3)]: apiBrief(B(3), '2026-12-04', { state: 'missing', sources: [{ kind: 'mail', name: 'Mail', state: 'missing', read_up_to: null, note: 'Signed out' }, { kind: 'chat', name: 'Chat messages', state: 'missing', read_up_to: null, note: 'Timed out' }], parts: { needs_you: [], today: [], changed: [], due_48h: [] } }),
  // a wrong shape
  [B(4)]: apiBrief(B(4), '2026-12-03', { parts: null }),
  // hostile text and links that are not https
  [B(5)]: apiBrief(B(5), '2026-12-02', { parts: { needs_you: [{ text: '<script>window.__pwned=1</script> **not bold**', source_kind: 'chat', sender: '<b>Dov</b>', at: at('2026-12-01', '16:00'), link: 'javascript:window.__pwned=1' }], today: [{ text: 'Plain.', source_kind: 'mail', sender: null, at: null, link: 'http://mail.example.test/m/8' }], changed: [], due_48h: [] } }),
  // a brief of another day than the one asked for
  [B(6)]: apiBrief(B(6), '2026-11-30'),
};
/** Which brief the core answers for a day. A day not here has none (an empty list). */
export const BRIEF_ON: Record<string, string> = { '2026-12-07': B(1), '2026-12-05': B(2), '2026-12-04': B(3), '2026-12-03': B(4), '2026-12-02': B(5), '2026-12-01': B(6) };
