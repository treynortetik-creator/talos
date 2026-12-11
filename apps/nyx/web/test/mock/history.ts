// The mock core's History routes, in the shape the web app was given (GET /api/pages/:id/versions, GET /api/pages/:id/versions/:n?compare=m,
// POST /api/pages/:id/versions/:n/bring-back), as far as the web app can get them wrong. Not the real core's: those routes do not exist yet.
//   - a version is read the way its page is: a page that is not there (deleted, archived, a brief's id) is 404, whatever is asked;
//   - `by` is the version's editor; for a merged proposal it is the person who applied it, and `suggested_by` is the proposer;
//   - the diff has the proposal's shape (`fields` and a unified `body` text), "The change is too large to show." over 5,000 lines;
//   - contract v2: a row has `summary`, `via` and `kind`; a check (from the audit) has `version: null` and no `what_changed`; `brought_back_from` is {version, at};
//     the list has `total` (every row, checks too); a bad cursor is 400. Bring back works on a Mine page and for an owner or curator of a shared one (suggested_by =
//     approved_by = the caller, self_approved); a member gets 403 not_yours; `write: 'conflict'` is a 409 that carries no page.
//   - a Mine page's bring back is 200 {page, saved_at}, 409 with the page now, 403 not_yours, 404, 422; a proposal that carries `brought_back_from`
//     puts it on the new version when it is approved (reviews.ts tells this file, through `onMerge`).
//   - core as it really is: `via` and `by` can each be null on old rows; a check row carries `what_changed`, `suggested_by`, `approved_by`, `brought_back_from` as null and
//     `self_approved` false (present, not left out); a source with text and no day has `date: null`; version 1 of a page made from a suggestion is `create` via `proposal`
//     with `suggested_by` and `approved_by` set; the summaries are the core's own ("Changed the title and 2 lines of the body", "Checked, no changes", "Brought back version 1",
//     "Deleted the page", "Brought the page back from Deleted");
//   - bring back, in the core's order: 404 when the caller cannot read the page (before the body is read), 400 for a body that is not JSON, 403 not_yours (a member), 404 for a
//     version that is not there, 422 for the body, 409 version_conflict, 422 version/bad_format (n is the current version), 422 version/not_allowed (version n says what the page says
//     now); it puts the old review date back, or today + 180 days when that day has passed, and a curator's bring back on a page someone else owns tells the owner (a write
//     named `notified` in /__writes).
// Names are neutral: Tamsin Okafor (the default person), Ana, Ben and Alex Example (team Atlas, as in places.ts).
import { lineOps, type Op } from '../../src/lib/diffview.ts';
import { COMPANY_ID, ME_STATES, P, PAGES, TEAM_ID, TODAY, at, fullPage, reviewOf, who2, type MockJson } from './fixtures.ts';
import { TOO_LARGE, onMerge, unified, withDeciders } from './reviews.ts';

type J = MockJson;
const NUMBER: Record<string, number> = { Ana: 21, Ben: 22, 'Alex Example': 23, 'Tamsin Okafor': 1, 'Bram Ostrow': 2 };
const ME = 'Tamsin Okafor';
const LINES_MAX = 5000;

/** The pages History is drawn from. */
export const H = { mine: P(801), team: P(803), large: P(804), long: P(805), company: P(806), old: P(807), suggested: P(808), restored: P(809) } as const;

/** An instant `days` ago at a clock time, in the fixtures' zone (Tokyo): what the screens say is worked out from the real clock, as the tests do. */
export function agoAt(days: number, clock: string): string {
  const localDay = new Date(Date.now() + 9 * 3_600_000 - days * 86_400_000).toISOString().slice(0, 10);
  return at(localDay, clock);
}

interface V {
  version: number;
  at: string;
  by: string | null;
  title: string;
  one: string;
  body: string;
  aliases: string[];
  source: { text: string; link: string | null; date: string | null } | null;
  reviewBy: string | null;
  checked: string;
  section: string | null;
  kind: string;
  via: string | null;
  summary: string;
  suggestedBy: string | null;
  approvedBy: string | null;
  self: boolean;
  from: number | null;
}
/** A check, from the audit: no version of its own. */
interface C { at: string; by: string | null; via: string | null; summary: string }
const SRC = { text: 'Chat with the dispatch group', link: null as string | null, date: '2026-11-02' as string | null };
const v = (version: number, ago: number, clock: string, by: string | null, body: string, over: Partial<V> = {}): V => ({
  version, at: agoAt(ago, clock), by, title: 'Holiday phone hours', one: 'Who answers the phones between the holidays.', body, aliases: [], source: SRC, reviewBy: '2027-03-01', checked: '2026-11-02', section: null,
  kind: version === 1 ? 'create' : 'edit', via: 'web', summary: version === 1 ? 'Wrote the first version' : 'Changed the page',
  suggestedBy: null, approvedBy: null, self: false, from: null, ...over,
});

const PHONES = 'Phones stay open 9:00 AM to noon on working days between the holidays.\n';
const NOBODY = 'Nobody covers December 25 or January 1.\n';
const WEN = 'Wen takes the first week, Hana the second.\n';
function seeds(): Record<string, V[]> {
  const out: Record<string, V[]> = {};
  checks = {};
  // a Mine page with six versions; the fifth brought the second back
  out[H.mine] = [
    v(1, 24, '11:05', ME, PHONES),
    v(2, 20, '09:12', ME, `${PHONES}${NOBODY}`, { summary: 'Added a line about holiday dates' }),
    v(3, 12, '16:40', ME, `Phones stay open 9:00 AM to 3:00 PM on working days between the holidays.\n${NOBODY}${WEN}`, { title: 'Phone cover over the break', summary: 'Changed the title and 2 lines of the body' }),
    v(4, 6, '06:41', ME, `Phones stay open 9:00 AM to 3:00 PM on working days between the holidays.\n${NOBODY}${WEN}Calls after 3:00 PM go to voicemail.\n`, { title: 'Phone cover over the break', via: 'claude', summary: 'Added a quote from chat' }),
    v(5, 3, '10:30', ME, `${PHONES}${NOBODY}`, { from: 2, kind: 'bring_back', summary: 'Brought back version 2' }),
    v(6, 1, '09:20', ME, `${PHONES}${NOBODY}Hana is away on January 2.\n`, { summary: 'Added a line about Hana' }),
  ];
  // a team page: a suggestion approved by someone else, an edit, a curator's own change, a suggestion the curator approved; and a check, which is no version
  const t = (n: number, ago: number, clock: string, by: string, body: string, over: Partial<V> = {}): V => v(n, ago, clock, by, body, { title: 'Shelving returns window', one: 'How long customers have to send shelving back.', source: { text: 'Returns meeting', link: null, date: '2026-10-30' }, ...over });
  const T1 = 'Customers can send back unopened shelving within 30 days of delivery and desks within 10 days.\n';
  const T2 = 'Customers can send back unopened shelving within 30 days of delivery and desks within 14 days.\n';
  const T4 = 'Customers can send back unopened shelving within 45 days of delivery and desks within 14 days.\n';
  // (version 2 differs from the page now in every field a bring back must put back)
  const V2 = { one: 'How long customers have to send shelving and desks back.', aliases: ['returns window'], source: { text: 'Returns meeting', link: 'https://files.example.test/f/returns', date: '2026-10-30' }, section: 'Returns', reviewBy: '2027-02-01' };
  const NOW = { source: { text: 'Returns meeting', link: null as string | null, date: '2026-10-30' }, title: 'Shelving and desk returns', one: 'How long customers have to send shelving or desks back.', aliases: ['returns', 'send back'], section: 'Returns and refunds', reviewBy: '2027-06-01' };
  out[H.team] = [
    t(1, 60, '10:00', 'Alex Example', T1),
    t(2, 40, '11:15', 'Alex Example', T2, { ...V2, kind: 'merge', via: 'proposal', summary: 'Desks changed from 10 to 14 days', suggestedBy: 'Ben', approvedBy: 'Alex Example' }),
    t(3, 20, '09:30', 'Alex Example', T2, { ...V2, aliases: ['returns window', 'send back'], summary: 'Added another name for the page' }),
    t(4, 8, '09:14', 'Ana', T4, { ...V2, ...NOW, kind: 'merge', via: 'proposal', summary: 'Shelving changed from 30 to 45 days', suggestedBy: 'Ana', approvedBy: 'Ana', self: true }),
    t(5, 2, '14:05', 'Ana', `${T4}Opened shelving is never taken back.\n`, { ...V2, ...NOW, kind: 'merge', via: 'proposal', summary: 'Added a line about opened shelving', suggestedBy: 'Ben', approvedBy: 'Ana' }),
  ];
  checks[H.team] = [{ at: agoAt(30, '09:30'), by: 'Alex Example', via: 'web', summary: 'Checked, no changes' }];
  // a Company page owned by Ana (who is no curator of the company in the `atlasteamonly` view): her own sentence
  out[H.company] = [
    v(1, 30, '10:00', 'Ana', 'We are open on weekdays.\n', { title: 'Opening hours', one: 'When the company is open.' }),
    v(2, 14, '10:00', 'Ana', 'We are open on weekdays, 8:00 AM to 5:00 PM.\n', { title: 'Opening hours', one: 'When the company is open.', summary: 'Added the hours' }),
    v(3, 4, '10:00', 'Ana', 'We are open on weekdays, 8:00 AM to 5:30 PM.\n', { title: 'Opening hours', one: 'When the company is open.', summary: 'Changed the closing time' }),
  ];
  // a page with old rows: the first two have no `via` and no `by` (made before the core wrote them), their source has a text and no day, and the review day of the
  // first has passed; a check has no person and no channel either
  const NOSRC = { text: 'Chat with the dispatch group', link: null as string | null, date: null as string | null };
  const old = (n: number, ago: number, clock: string, by: string | null, body: string, over: Partial<V> = {}): V => v(n, ago, clock, by, body, { title: 'Dock door codes', one: 'Who may open the dock doors.', source: NOSRC, reviewBy: '2026-11-20', ...over });
  out[H.old] = [
    old(1, 40, '10:00', null, 'The dock doors open at 7:00 AM.\n', { via: null, kind: 'create', summary: 'Wrote the first version' }),
    old(2, 30, '10:00', null, 'The dock doors open at 7:00 AM.\nThe code changes on Mondays.\n', { via: null, summary: 'Changed the title and 2 lines of the body' }),
    old(3, 5, '10:00', ME, 'The dock doors open at 6:30 AM.\nThe code changes on Mondays.\n', { summary: 'Changed the title and 2 lines of the body', reviewBy: '2027-03-01' }),
  ];
  checks[H.old] = [{ at: agoAt(20, '09:30'), by: null, via: null, summary: 'Checked, no changes' }];
  // a team page that began as a suggestion: version 1 is `create` via `proposal`, Ben suggested it, Ana approved it
  const sug = (n: number, ago: number, clock: string, by: string, body: string, over: Partial<V> = {}): V => v(n, ago, clock, by, body, { title: 'Dock safety rules', one: 'What to check before the dock opens.', source: { text: 'Safety meeting', link: null, date: '2026-10-20' }, ...over });
  out[H.suggested] = [
    sug(1, 14, '09:00', 'Ana', 'Walk the dock before the doors open.\n', { kind: 'create', via: 'proposal', summary: 'Wrote the first version', suggestedBy: 'Ben', approvedBy: 'Ana', source: { text: 'Safety meeting', link: null, date: null } }),
    sug(2, 3, '11:00', 'Ana', 'Walk the dock before the doors open.\nWear the vest.\n', { summary: 'Changed the title and 2 lines of the body' }),
  ];
  // a page of mine that was deleted and brought back from Deleted (the one-time note on Mine)
  const res = (n: number, ago: number, clock: string, body: string, over: Partial<V> = {}): V => v(n, ago, clock, ME, body, { title: 'Parking permits', one: 'Where the permits are kept.', ...over });
  out[H.restored] = [
    res(1, 20, '10:00', 'Permits are in the top drawer.\n'),
    res(2, 12, '10:00', 'Permits are in the top drawer.\nSpares are in the safe.\n', { summary: 'Changed the title and 2 lines of the body' }),
    res(3, 6, '10:00', 'Permits are in the top drawer.\nSpares are in the safe.\n', { summary: 'Deleted the page' }),
    res(4, 2, '10:00', 'Permits are in the top drawer.\nSpares are in the safe.\n', { kind: 'restore', summary: 'Brought the page back from Deleted' }),
  ];
  // a page whose second version is longer than the diff will be worked out for
  const big = Array.from({ length: LINES_MAX + 200 }, (_, i) => `Row ${i + 1} of the long table.`).join('\n');
  out[H.large] = [v(1, 9, '10:00', ME, 'A short page.\n', { title: 'A table of rows' }), v(2, 2, '10:00', ME, `${big}\n`, { title: 'A table of rows' }), v(3, 1, '10:00', ME, `${big}\nOne more row.\n`, { title: 'A table of rows' })];
  // a long list: sixty versions (the list gives twenty-five at a time)
  out[H.long] = Array.from({ length: 60 }, (_, i) => v(i + 1, 60 - i, '10:00', ME, `Line one.\n${Array.from({ length: i }, (_, k) => `Added in version ${k + 2}.`).join('\n')}${i ? '\n' : ''}`, { title: 'A page with a long history' }));
  return out;
}

let store: Record<string, V[]> = {};
let checks: Record<string, C[]> = {};
/** The pages History adds to the fixtures, once, when this file loads (as places.ts does for its pages). */
function addPages(): void {
  const last = (id: string): V => seeds()[id]!.at(-1)!;
  const mine = (id: string, n: number, one: string): void => {
    const l = last(id);
    PAGES[id] = fullPage({ n, title: l.title, one, body: l.body, owner: { name: ME }, ownerN: 1, me: true, source: l.source, checked: l.checked, by: l.reviewBy, version: l.version, last: { at: l.at, by: { name: ME }, byN: 1, me: true }, can: { edit: true, check: true } });
  };
  mine(H.mine, 801, 'Who answers the phones between the holidays.');
  mine(H.large, 804, 'A page whose changes are too long to show.');
  mine(H.long, 805, 'A page changed many times.');
  mine(H.old, 807, 'Who may open the dock doors.');
  mine(H.restored, 809, 'Where the permits are kept.');
  const l = last(H.team);
  const owner = { name: 'Alex Example' };
  const page = fullPage({ n: 803, kind: 'team', title: l.title, one: l.one, body: l.body, owner, ownerN: 23, source: l.source, checked: l.checked, by: l.reviewBy, version: l.version, last: { at: l.at, by: { name: 'Ana' }, byN: 21, self: false }, can: { propose: true } });
  page.place = { kind: 'team', id: TEAM_ID, name: 'Atlas' };
  page.aliases = l.aliases;
  page.section = l.section;
  PAGES[H.team] = page;
  const s = last(H.suggested);
  const sp = fullPage({ n: 808, kind: 'team', title: s.title, one: s.one, body: s.body, owner, ownerN: 23, source: s.source, checked: s.checked, by: s.reviewBy, version: s.version, last: { at: s.at, by: { name: 'Ana' }, byN: 21, self: false }, can: { propose: true } });
  sp.place = { kind: 'team', id: TEAM_ID, name: 'Atlas' };
  PAGES[H.suggested] = sp;
  const c = last(H.company);
  const co = fullPage({ n: 806, kind: 'company', title: c.title, one: c.one, body: c.body, owner: { name: 'Ana' }, ownerN: 21, source: c.source, checked: c.checked, by: c.reviewBy, version: c.version, last: { at: c.at, by: { name: 'Ana' }, byN: 21 }, can: { propose: true } });
  co.place = { kind: 'company', id: COMPANY_ID, name: 'Example Co' };
  PAGES[H.company] = co;
}
addPages();
/** Every /__state starts from the seeds again. */
export function resetHistory(): void {
  store = seeds();
}
resetHistory();

const e = (status: number, code: string, extra: J = {}) => ({ status, body: { error: { code, message: 'secret detail', ...extra } } });
const invalid = (fields: { field: string; code: string }[]) => e(422, 'validation_failed', { fields: fields.map((f) => ({ ...f, message: 'secret detail' })) });
export const callerOf = (shell: string): string => ((ME_STATES[shell] ?? ME_STATES.default) as J).display_name as string;
const person = (name: string | null, me: string): J | null => (name ? who2({ name }, NUMBER[name] ?? 1, name === me) : null);

/** The versions of a page as the core would hold them: the seeds, then one more for each save the page has had since (someone's save, a bump), from the page itself. */
function versionsOf(id: string, pg: J): V[] {
  const known = store[id] ?? [];
  const out = [...known];
  const owner = pg.owner?.display_name ?? ME;
  if (out.length === 0) out.push({ version: 1, at: pg.created_at, by: owner, title: pg.title, one: pg.one_line, body: pg.body, aliases: [], source: pg.source ? { ...pg.source } : null, reviewBy: pg.review?.by ?? null, checked: pg.checked_date, section: pg.section ?? null, kind: 'create', via: 'web', summary: 'Wrote the first version', suggestedBy: null, approvedBy: null, self: false, from: null });
  while (out.length < pg.version) {
    const last = out[out.length - 1]!;
    const newest = out.length + 1 === pg.version;
    out.push({ ...last, version: last.version + 1, at: newest ? pg.updated_at : last.at, by: newest ? (pg.updated_by?.display_name ?? owner) : last.by, body: newest ? pg.body : last.body, kind: 'edit', via: 'web', summary: 'Saved a new version', suggestedBy: null, approvedBy: null, self: false, from: null });
  }
  return out.slice(0, pg.version);
}

const tooBig = (a: string, b: string): boolean => a.split('\n').length > LINES_MAX || b.split('\n').length > LINES_MAX;
const text = (a: string, b: string, n: number): string => (a === b ? '' : tooBig(a, b) || lineOps(a, b) === null ? TOO_LARGE : unified(a, b, n));
const counts = (a: string, b: string): { added: number; removed: number } => {
  if (a === b) return { added: 0, removed: 0 };
  const ops = tooBig(a, b) ? null : (lineOps(a, b) as Op[] | null);
  if (!ops) return { added: LINES_MAX + 1, removed: LINES_MAX + 1 };
  return { added: ops.filter((o) => o.t === '+').length, removed: ops.filter((o) => o.t === '-').length };
};
const sourceOf = (x: V): J | null => (x.source ? { ...x.source } : null);
const plus = (day: string, days: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
/** The review day a bring back puts on the page: the version's own, or 180 days from today when that day has passed (none stays none). */
export const reviewAfterBringBack = (was: string | null): string | null => (was === null ? null : was >= TODAY ? was : plus(TODAY, 180));
/** Whether version `x` says what the page says now (every field a bring back puts back; the review day as the bring back would set it). */
const saysNow = (x: V, pg: J): boolean =>
  x.title === pg.title && x.one === pg.one_line && x.body === pg.body && JSON.stringify(x.aliases) === JSON.stringify(pg.aliases ?? []) && JSON.stringify(sourceOf(x)) === JSON.stringify(pg.source ?? null) &&
  (x.section ?? null) === (pg.section ?? null) && reviewAfterBringBack(x.reviewBy) === (pg.review?.by ?? null);
/** Which fields of `to` differ from `from`: the names the core gives. */
function differing(from: V | null, to: V): string[] {
  const f = from;
  const out: string[] = [];
  if (!f || f.title !== to.title) out.push('title');
  if (!f || f.one !== to.one) out.push('one_line');
  if (!f || f.body !== to.body) out.push('body');
  if (!f || JSON.stringify(f.aliases) !== JSON.stringify(to.aliases)) out.push('aliases');
  if (!f || JSON.stringify(f.source) !== JSON.stringify(to.source)) out.push('source');
  if (!f || f.reviewBy !== to.reviewBy) out.push('review_by');
  if (!f || f.section !== to.section) out.push('section');
  return out;
}

/** Who may read the page: a page that is not there answers 404, and so does an archived one, and so does an id that is not a page's (a brief's). */
function readable(id: string, pages: Record<string, J>): J | null {
  const pg = pages[id];
  return pg && pg.kind === 'page' && pg.status !== 'archived' ? pg : null;
}
const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');

/** GET /api/pages/:id/versions?limit=&cursor=: newest first, the checks among them where they happened. `total` counts every row. */
export function versionsAnswer(id: string, qs: URLSearchParams, shell: string, pages: Record<string, J>): { status: number; body: unknown } {
  const pg = readable(id, pages);
  if (!pg) return e(404, 'not_found');
  for (const k of qs.keys()) if (!['limit', 'cursor'].includes(k)) return e(400, 'bad_request');
  const limit = Number(qs.get('limit') ?? 25);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return e(400, 'bad_request');
  const all = versionsOf(id, pg);
  const me = callerOf(shell);
  const rowOf = (x: V): J => {
    const prev = x.version > 1 ? all[x.version - 2]! : null;
    const c = counts(prev?.body ?? '', x.body);
    return {
      version: x.version, at: x.at, by: person(x.by, me), kind: x.kind, via: x.via, summary: x.summary,
      what_changed: { fields: prev ? differing(prev, x) : [], added_lines: prev ? c.added : x.body.split('\n').length, removed_lines: prev ? c.removed : 0 },
      suggested_by: person(x.suggestedBy, me), approved_by: person(x.approvedBy, me), self_approved: x.self,
      brought_back_from: x.from === null ? null : { version: x.from, at: all[x.from - 1]!.at },
    };
  };
  // the versions newest first by number, and each check where it happened (before the first version that is not newer than it)
  const rows: { at: string; row: J }[] = [...all].reverse().map((x) => ({ at: x.at, row: rowOf(x) }));
  for (const k of [...(checks[id] ?? [])].sort((x, y) => (x.at < y.at ? 1 : -1))) {
    const at = rows.findIndex((r) => r.row.version !== null && r.at <= k.at);
    rows.splice(at === -1 ? rows.length : at, 0, { at: k.at, row: { version: null, at: k.at, by: person(k.by, me), kind: 'check', via: k.via, summary: k.summary, what_changed: null, suggested_by: null, approved_by: null, self_approved: false, brought_back_from: null } as J });
  }
  let offset = 0;
  const cur = qs.get('cursor');
  if (cur) {
    try {
      const d = JSON.parse(Buffer.from(cur, 'base64url').toString('utf8')) as { id?: string; offset?: number };
      if (d.id !== id || !Number.isSafeInteger(d.offset) || (d.offset as number) < 1 || (d.offset as number) >= rows.length) return e(400, 'bad_request');
      offset = d.offset as number;
    } catch {
      return e(400, 'bad_request');
    }
  }
  const part = rows.slice(offset, offset + limit);
  return { status: 200, body: { current_version: pg.version, total: rows.length, items: part.map((r) => r.row), next_cursor: offset + limit < rows.length ? enc({ id, offset: offset + limit }) : null } };
}

/** GET /api/pages/:id/versions/:n?compare=m: the version, and the diff of it (the base) with the one compared (the proposed): the page now when none is named. */
export function versionAnswer(id: string, n: string, qs: URLSearchParams, shell: string, pages: Record<string, J>): { status: number; body: unknown } {
  const pg = readable(id, pages);
  if (!pg) return e(404, 'not_found');
  for (const k of qs.keys()) if (k !== 'compare') return e(400, 'bad_request');
  const all = versionsOf(id, pg);
  if (!/^\d{1,9}$/.test(n) || Number(n) < 1 || Number(n) > all.length) return e(404, 'not_found');
  const cmp = qs.get('compare');
  if (cmp !== null && (!/^\d{1,9}$/.test(cmp) || Number(cmp) < 1 || Number(cmp) > all.length)) return e(404, 'not_found');
  const a = all[Number(n) - 1]!;
  const b = all[(cmp === null ? all.length : Number(cmp)) - 1]!;
  const me = callerOf(shell);
  const fields = differing(a, b).filter((f) => f !== 'body').map((f) => ({
    field: f,
    before: f === 'title' ? a.title : f === 'one_line' ? a.one : f === 'aliases' ? a.aliases : f === 'source' ? sourceOf(a) : f === 'section' ? a.section : a.reviewBy,
    after: f === 'title' ? b.title : f === 'one_line' ? b.one : f === 'aliases' ? b.aliases : f === 'source' ? sourceOf(b) : f === 'section' ? b.section : b.reviewBy,
  }));
  const c = counts(a.body, b.body);
  return {
    status: 200,
    body: {
      version: { version: a.version, at: a.at, by: person(a.by, me), title: a.title, one_line: a.one, body: a.body, aliases: a.aliases, source: sourceOf(a), review_by: a.reviewBy, checked_date: a.checked },
      diff: { fields, body: { format: 'unified', added_lines: c.added, removed_lines: c.removed, text: text(a.body, b.body, a.version) } },
    },
  };
}

export interface Ctx { PUBLIC: string; write: string; shell: string; pages: Record<string, J>; writes: { origin: string | null; body: unknown }[] }

/**
 * POST /api/pages/:id/versions/:n/bring-back {base_version}: a Mine page, or a shared one for its owner or a curator. The core's order: a page the caller cannot read is 404 before
 * the body is looked at; then 400 (not JSON), 403 not_yours (a member), 404 (no such version), the body's 422, 409 version_conflict, 422 version/bad_format (n is the current
 * version), 422 version/not_allowed (version n says what the page says now).
 */
export function bringBackAnswer(id: string, n: string, raw: string, origin: string | null, ctx: Ctx): { status: number; body: unknown } {
  let b: J = {};
  let json = true;
  try {
    b = raw ? (JSON.parse(raw) as J) : {};
  } catch {
    json = false;
  }
  ctx.writes.push({ origin, body: { bring_back: id, n, ...(json ? b : {}) } });
  if (origin !== ctx.PUBLIC) return e(403, 'bad_origin');
  if (ctx.write === 'down') return e(503, 'unavailable');
  if (ctx.write === 'error') return e(500, 'server_error');
  if (ctx.write === 'forbidden') return e(403, 'not_yours');
  if (ctx.write === 'gone') return e(404, 'not_found');
  // a 409 that carries no page (the web app then reads the page again)
  if (ctx.write === 'conflict') return { status: 409, body: { error: { code: 'version_conflict', message: 'x' } } };
  // a 200 whose answer cannot be read: it was done
  if (ctx.write === 'unreadable') return { status: 200, body: { saved: 'yes' } };
  // 422 version/not_allowed, whatever the page says: the web app is met with it when its own comparison saw a difference the core does not
  if (ctx.write === 'same') return invalid([{ field: 'version', code: 'not_allowed' }]);
  const pg = readable(id, ctx.pages);
  if (!pg) return e(404, 'not_found');
  if (!json) return e(400, 'bad_request');
  const seen = withDeciders(pg, ctx.shell);
  const mine = pg.place.kind === 'mine';
  if (mine ? !pg.can.edit : !seen.can.decide) return e(403, 'not_yours');
  const all = versionsOf(id, pg);
  if (!/^\d{1,9}$/.test(n) || Number(n) < 1 || Number(n) > all.length) return e(404, 'not_found');
  const unknown = Object.keys(b).filter((k) => k !== 'base_version');
  if (unknown.length) return invalid(unknown.map((field) => ({ field, code: 'unknown_field' })));
  if (!Number.isInteger(b.base_version) || b.base_version < 1) return invalid([{ field: 'base_version', code: b.base_version === undefined ? 'required' : 'bad_format' }]);
  if (b.base_version !== pg.version) return e(409, 'version_conflict', { current_version: pg.version, current: pg });
  if (Number(n) === pg.version) return invalid([{ field: 'version', code: 'bad_format' }]);
  const from = all[Number(n) - 1]!;
  if (saysNow(from, pg)) return invalid([{ field: 'version', code: 'not_allowed' }]);
  const caller = mine ? ME : callerOf(ctx.shell);
  const me = who2({ name: caller }, NUMBER[caller] ?? 1, true);
  // every field of the version comes back: title, one line, words, other names, source with its link, section; the review day is the old one, or today + 180 days when it has passed
  const review = reviewAfterBringBack(from.reviewBy);
  const next: J = { ...pg, title: from.title, one_line: from.one, body: from.body, aliases: [...from.aliases], section: from.section, source: sourceOf(from), review: review ? reviewOf(review) : null };
  next.version = pg.version + 1;
  next.checked_date = TODAY;
  next.updated_at = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  next.updated_by = me;
  next.last_change = { version: next.version, at: next.updated_at, by: me, self_approved: !mine };
  ctx.pages[id] = next;
  store[id] = [...all, { ...from, version: next.version, at: next.updated_at, by: caller, kind: 'bring_back', via: 'web', summary: `Brought back version ${from.version}`, reviewBy: review, suggestedBy: mine ? null : caller, approvedBy: mine ? null : caller, self: !mine, from: from.version }];
  // a curator's bring back on a page that someone else owns tells the owner (the web app has nothing to do for it)
  const owner = pg.owner?.display_name as string | undefined;
  if (!mine && owner && owner !== caller) ctx.writes.push({ origin: null, body: { notified: owner, page: id, because: 'bring_back', version: next.version } });
  return { status: 200, body: { page: next, saved_at: next.updated_at } };
}

/** A proposal that was approved put a new version on its page: the version, and (when the proposal said so) the older one it brought back. */
function recordMerge(id: string, pg: J, o: { proposer: string; approver: string; self: boolean; from: number | null }): void {
  const all = versionsOf(id, { ...pg, version: pg.version - 1 });
  const last = all.at(-1)!;
  store[id] = [...all, { ...last, version: pg.version, at: pg.updated_at, by: o.approver, title: pg.title, one: pg.one_line, body: pg.body, aliases: pg.aliases ?? last.aliases, source: pg.source ? { ...pg.source } : null, reviewBy: pg.review?.by ?? null, section: pg.section ?? last.section, kind: 'merge', via: 'proposal', summary: 'Applied a suggested change', suggestedBy: o.proposer, approvedBy: o.approver, self: o.self, from: o.from }];
}
onMerge(recordMerge);
