// The mock core's My team and Company lists and its proposals, in the REAL core's shapes (src/items-places-api.ts, src/pages-api.ts placePages, src/proposals-api.ts
// createProposal; API.md 8.3, 10, 11.9), as far as the web app can get them wrong: the same parameters and refusals, counts that ignore the filters, a cursor,
// the same checks of a new page (title, body, reason and a source with its day), a publish that only a curator may make.
// Who the caller is comes from the shell state (fixtures.ts ME_STATES): a curator view is `atlas` (Ana), a member view `atlasmember` (Ben).
// Names are neutral: Ana, Ben, Alex Example, team Atlas, company Example Co.
import { linkCode, reviewByCode } from '../../src/lib/proposalfields.ts';
import { COMPANY_ID, ME_STATES, P, PAGES, TEAM_ID, at, fullPage, place, reviewOf, who2, type MockJson } from './fixtures.ts';

type J = MockJson;
type Kind = 'team' | 'company' | 'mine';
interface Item { id: string; title: string; one: string; section: string | null; owner: string; checked: string; by: string | null; kind: Kind }

const ANA = 21;
const BEN = 22;
const ALEX = 23;
const NUMBER: Record<string, number> = { Ana: ANA, Ben: BEN, 'Alex Example': ALEX };

/** The team's pages (Atlas), as the list shows them. P(41) to P(47) are real pages too (PAGES), so a row's link opens. */
const TEAM: Item[] = [
  { id: P(41), title: 'Refund limits', one: 'Who signs off on a large refund.', section: 'Returns and refunds', owner: 'Ana', checked: '2026-11-20', by: '2027-02-20', kind: 'team' },
  { id: P(42), title: 'Refund letters', one: 'The three letters we send, and when.', section: 'Returns and refunds', owner: 'Ben', checked: '2026-10-12', by: '2026-12-15', kind: 'team' },
  { id: P(43), title: 'Return labels', one: 'How to send one, and how long it works.', section: 'Returns and refunds', owner: 'Alex Example', checked: '2026-11-02', by: '2027-02-02', kind: 'team' },
  { id: P(44), title: 'Weekend cover', one: 'Who is on the phones.', section: 'Phones', owner: 'Ben', checked: '2026-11-03', by: '2027-02-03', kind: 'team' },
  { id: P(45), title: 'Phone greeting', one: 'What we say when we pick up.', section: 'Phones', owner: 'Ana', checked: '2026-09-15', by: '2026-12-09', kind: 'team' },
  { id: P(46), title: 'Old checklist', one: 'Needs a look.', section: 'Phones', owner: 'Ana', checked: '2026-09-03', by: '2026-12-01', kind: 'team' },
  { id: P(47), title: 'Team handbook', one: 'How we work together.', section: null, owner: 'Alex Example', checked: '2026-11-23', by: '2027-02-23', kind: 'team' },
];
/** A long section: fourteen pages in one, and two in another (more than the list shows of a section). */
const LONG: Item[] = [
  ...Array.from({ length: 14 }, (_, i): Item => ({ id: P(60 + i), title: `Returns page ${String(i + 1).padStart(2, '0')}`, one: `What to do in case ${i + 1}.`, section: 'Returns and refunds', owner: i % 2 ? 'Ben' : 'Ana', checked: '2026-11-20', by: '2027-02-20', kind: 'team' })),
  TEAM[3]!, TEAM[4]!,
];
/** 150 pages: Alpha and Beta of 60 each, and 30 with no section whose titles sort last, so the first hundred the core gives never reach them. */
const BIG: Item[] = [
  ...Array.from({ length: 60 }, (_, i): Item => ({ id: P(300 + i), title: `Alpha ${String(i + 1).padStart(2, '0')}`, one: `Alpha page ${i + 1}.`, section: 'Alpha', owner: 'Ana', checked: '2026-11-20', by: '2027-02-20', kind: 'team' })),
  ...Array.from({ length: 60 }, (_, i): Item => ({ id: P(400 + i), title: `Beta ${String(i + 1).padStart(2, '0')}`, one: `Beta page ${i + 1}.`, section: 'Beta', owner: 'Ben', checked: '2026-11-20', by: '2027-02-20', kind: 'team' })),
  ...Array.from({ length: 30 }, (_, i): Item => ({ id: P(500 + i), title: `Zeta ${String(i + 1).padStart(2, '0')}`, one: `Page without a section ${i + 1}.`, section: null, owner: 'Ana', checked: '2026-11-20', by: '2027-02-20', kind: 'team' })),
];
/** 150 pages in one section: its See all is longer than the core's 100 rows. */
const HUGE: Item[] = Array.from({ length: 150 }, (_, i): Item => ({ id: P(600 + i), title: `Huge ${String(i + 1).padStart(3, '0')}`, one: `Huge page ${i + 1}.`, section: 'Huge', owner: 'Ana', checked: '2026-11-20', by: '2027-02-20', kind: 'team' }));
const COMPANY: Item[] = [
  { id: P(48), title: 'Opening hours', one: 'When we are open.', section: 'Basics', owner: 'Ana', checked: '2026-11-17', by: '2027-05-17', kind: 'company' },
  { id: P(49), title: 'Refund policy', one: 'Company rule for refunds.', section: null, owner: 'Ana', checked: '2026-11-17', by: '2027-05-17', kind: 'company' },
  { id: P(50), title: 'Refund letters', one: 'Templates for refund letters.', section: null, owner: 'Ana', checked: '2026-11-17', by: '2026-12-10', kind: 'company' },
];

/** My own pages (Mine), as the core lists them for GET /api/places/mine/pages: the first four are real pages in the page fixtures. The owner is the caller. */
const MINE: Item[] = [
  { id: P(1), title: 'Phone cover over the break', one: 'Who answers the phones between the holidays.', section: 'Work', owner: '', checked: '2026-12-08', by: '2027-01-04', kind: 'mine' },
  { id: P(5), title: 'Notes on how I work', one: 'Plain notes.', section: 'Work', owner: '', checked: '2026-12-01', by: '2027-03-01', kind: 'mine' },
  { id: P(19), title: 'Order for the school hall', one: 'Four shelving units, ordered in October.', section: 'Orders', owner: '', checked: '2026-12-01', by: null, kind: 'mine' },
  { id: P(6), title: 'Bare page', one: 'Nothing else filled in.', section: null, owner: '', checked: '2026-12-01', by: null, kind: 'mine' },
];

const sourceOf = (_name: string): { text: string; link: string | null; date: string } => ({ text: 'Example notes', link: null, date: '2026-11-18' });
const body = (it: Item): string => `${it.one}\n\n## More\n\n- A line about ${it.title.toLowerCase()}.`;
/** The first rows are real pages in the page fixtures, so a title in the list opens something. */
for (const [n, it] of [...TEAM, ...COMPANY].entries()) {
  const owner = { name: it.owner };
  const page = fullPage({
    n: Number(it.id.slice(-12)), kind: it.kind, title: it.title, one: it.one, body: body(it), owner, ownerN: NUMBER[it.owner]!, source: sourceOf(it.owner), checked: it.checked, by: it.by, version: 1,
    last: { at: at(it.checked, '10:00'), by: owner, byN: NUMBER[it.owner]! }, can: { propose: true },
  });
  page.place = it.kind === 'team' ? { kind: 'team', id: TEAM_ID, name: 'Atlas' } : { kind: 'company', id: COMPANY_ID, name: 'Example Co' };
  page.section = it.section;
  PAGES[it.id] = page;
  void n;
}

/** Pages made by a publish, in this mock's session. */
let added: Item[] = [];
let proposals = 0;
export const resetPlaces = (): void => {
  added = [];
  proposals = 0;
};

const e = (status: number, code: string, extra: J = {}) => ({ status, body: { error: { code, message: 'secret detail', ...extra } } });
const invalid = (fields: { field: string; code: string }[]) => e(422, 'validation_failed', { fields: fields.map((f) => ({ ...f, message: 'secret detail' })) });

/** Who is asking, from the shell state. `number` is 0 for a person who is none of the three named ones (the default shell). */
function caller(shell: string): { name: string; n: number; teamRole: string | null; companyRole: string; teamName: string; companyName: string } {
  const me = (ME_STATES[shell] ?? ME_STATES.default) as J;
  const t = (me.teams as J[])[0];
  return { name: me.display_name, n: NUMBER[me.display_name] ?? 1, teamRole: t?.role ?? null, companyRole: me.company_role, teamName: t?.name ?? '', companyName: me.company.name };
}
const person = (name: string, c: { name: string }): J => who2({ name }, NUMBER[name] ?? 1, name === c.name);

function itemsFor(kind: Kind, lists: string, c?: { name: string }): Item[] {
  if (kind === 'mine') return lists === 'empty' ? [] : MINE.map((i) => ({ ...i, owner: c?.name ?? 'Ana' }));
  if (lists === 'empty') return added.filter((i) => i.kind === kind);
  const team = lists === 'long' ? LONG : lists === 'big' ? BIG : lists === 'huge' ? HUGE : TEAM;
  return [...(kind === 'team' ? team : COMPANY), ...added.filter((i) => i.kind === kind)];
}
const wordsOf = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const matches = (it: Item, q: string): boolean => {
  const have = wordsOf(`${it.title} ${it.one}`);
  return wordsOf(q).every((t) => have.some((w) => w.startsWith(t)));
};
const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
const days = (d: string): number => Date.parse(`${d}T00:00:00Z`) / 86_400_000;
const TODAY = days('2026-12-08');

function which(id: string, c: ReturnType<typeof caller>): Kind | null {
  if (id === 'mine') return 'mine';
  if (id === COMPANY_ID) return 'company';
  return id === TEAM_ID && c.teamRole ? 'team' : null;
}
const nameOf = (kind: Kind, c: ReturnType<typeof caller>): string => (kind === 'mine' ? 'Mine' : kind === 'team' ? c.teamName : c.companyName);
const roleOf = (kind: Kind, c: ReturnType<typeof caller>): string => (kind === 'mine' ? 'owner' : kind === 'team' ? c.teamRole! : c.companyRole);
const placeRef = (kind: Kind, c: ReturnType<typeof caller>): J => ({ kind, id: kind === 'mine' ? 'mine' : kind === 'team' ? TEAM_ID : COMPANY_ID, name: nameOf(kind, c) });
/** The people who may decide a new page here. Atlas has two curators (Ana and Alex Example); the company has one (Ana). */
const curatorNames = (kind: Kind): string[] => (kind === 'team' ? ['Ana', 'Alex Example'] : ['Ana']);

const failing = (lists: string) => (lists === 'down' ? e(503, 'unavailable') : lists === 'failed' ? e(500, 'server_error') : null);

/** GET /api/places/:id. */
export function placeAnswer(id: string, shell: string, lists: string): { status: number; body: unknown } {
  const bad = failing(lists);
  if (bad) return bad;
  const c = caller(shell);
  const kind = which(id, c);
  if (!kind) return e(404, 'not_found');
  if (lists === 'bad') return { status: 200, body: { place: placeRef(kind, c), counts: 'many' } };
  const items = itemsFor(kind, lists, c);
  const role = roleOf(kind, c);
  const sections = [...new Set(items.map((i) => i.section).filter((s): s is string => s !== null))].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  return {
    status: 200,
    body: {
      place: placeRef(kind, c), my_role: role, page_total: items.length,
      counts: { all: items.length, review_due: items.filter((i) => i.by !== null && days(i.by) <= TODAY + 7).length, yours: items.filter((i) => i.owner === c.name).length },
      sections,
      curators: curatorNames(kind).map((n) => person(n, c)),
      members: kind === 'team' ? [{ person: person('Ana', c), role: 'curator' }, { person: person('Ben', c), role: 'member' }] : [],
      can: { add_page: role === 'curator', suggest_page: true },
    },
  };
}

/** GET /api/places/:id/pages. */
export function pagesAnswer(id: string, qs: URLSearchParams, shell: string, lists: string): { status: number; body: unknown } {
  const bad = failing(lists);
  if (bad) return bad;
  const c = caller(shell);
  const kind = which(id, c);
  if (!kind) return e(404, 'not_found');
  if (lists === 'bad') return { status: 200, body: { place: placeRef(kind, c), items: 'none' } };
  for (const k of qs.keys()) if (!['q', 'owner', 'review', 'section', 'kind', 'sort', 'limit', 'cursor'].includes(k)) return e(400, 'bad_request');
  const limit = Number(qs.get('limit') ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return e(400, 'bad_request');
  const review = qs.get('review');
  if (review !== null && review !== 'due' && review !== 'late') return e(400, 'bad_request');
  const owner = qs.get('owner');
  if (owner !== null && owner !== 'me') return e(400, 'bad_request');
  const q = qs.get('q');
  const section = qs.get('section');
  const all = itemsFor(kind, lists, c);
  const counts = { all: all.length, review_due: all.filter((i) => i.by !== null && days(i.by) <= TODAY + 7).length, yours: all.filter((i) => i.owner === c.name).length };
  let hit = all;
  if (q) hit = hit.filter((i) => matches(i, q));
  if (owner) hit = hit.filter((i) => i.owner === c.name);
  if (review === 'due') hit = hit.filter((i) => i.by !== null && days(i.by) <= TODAY + 7);
  if (review === 'late') hit = hit.filter((i) => i.by !== null && days(i.by) < TODAY);
  if (section !== null) hit = hit.filter((i) => i.section === section);
  hit = [...hit].sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()));
  const hash = enc([id, q, owner, review, section, limit]);
  let offset = 0;
  const cur = qs.get('cursor');
  if (cur) {
    try {
      const d = JSON.parse(Buffer.from(cur, 'base64url').toString('utf8')) as { h?: string; o?: number; t?: number };
      if (d.h !== hash || !Number.isSafeInteger(d.o) || (d.o as number) < 0 || typeof d.t !== 'number' || Date.now() - d.t > 600_000) return e(400, 'bad_request');
      offset = d.o as number;
    } catch {
      return e(400, 'bad_request');
    }
  }
  const names = [...new Set(hit.map((i) => i.section))].sort((a, b) => (a === null ? 1 : b === null ? -1 : a.toLowerCase().localeCompare(b.toLowerCase())));
  const rows = hit.slice(offset, offset + limit).map((it) => ({
    id: it.id, kind: 'page', title: it.title, one_line: it.one, place: placeRef(kind, c), section: it.section, owner: person(it.owner, c),
    checked_date: it.checked, review: it.by ? reviewOf(it.by) : null, version: 1, updated_at: at(it.checked, '10:00'),
  }));
  return {
    status: 200,
    body: {
      place: placeRef(kind, c), my_role: roleOf(kind, c), counts, total: hit.length,
      sections: names.map((name) => ({ name, total: hit.filter((i) => i.section === name).length })),
      items: rows, next_cursor: offset + limit < hit.length ? enc({ h: hash, o: offset + limit, t: Date.now() }) : null,
    },
  };
}

/** What POST /api/proposals needs from the mock core: its public origin, its write state, the shell state, the pages it holds and its record of writes. */
export interface ProposalCtx { PUBLIC: string; write: string; shell: string; pages: Record<string, J>; writes: { origin: string | null; body: unknown }[] }

/** POST /api/proposals for a new page (API.md 11.9), checked in the real core's order: Origin, the fields (every missing item is its own entry), the place, then who may approve at once. */
export function proposalAnswer(raw: string, origin: string | null, ctx: ProposalCtx): { status: number; body: unknown } {
  let b: J;
  try {
    b = JSON.parse(raw) as J;
  } catch {
    return e(400, 'bad_request');
  }
  ctx.writes.push({ origin, body: b });
  if (origin !== ctx.PUBLIC) return e(403, 'bad_origin');
  if (ctx.write === 'down') return e(503, 'unavailable');
  if (ctx.write === 'error') return e(500, 'server_error');
  if (ctx.write === 'forbidden') return e(403, 'forbidden');
  if (ctx.write === 'gone') return e(404, 'not_found');
  if (ctx.write === 'nobody') return invalid([{ field: 'reviewer_id', code: 'required' }]);
  const bad: { field: string; code: string }[] = [];
  const known = ['page_id', 'base_version', 'new_page', 'changes', 'reason', 'source', 'reviewer_id', 'approve_now', 'review_by'];
  for (const k of Object.keys(b)) if (!known.includes(k)) bad.push({ field: k, code: 'unknown_field' });
  const np = b.new_page as J | undefined;
  if (b.page_id !== undefined) bad.push({ field: 'page_id', code: 'not_allowed' });
  if (!np || typeof np !== 'object') bad.push({ field: 'new_page', code: 'required' });
  else {
    for (const k of Object.keys(np)) if (!['place', 'team_id'].includes(k)) bad.push({ field: `new_page.${k}`, code: 'unknown_field' });
    if (np.place !== 'team' && np.place !== 'company') bad.push({ field: 'new_page.place', code: 'required' });
    else if (np.place === 'team' && typeof np.team_id !== 'string') bad.push({ field: 'new_page.team_id', code: 'required' });
    else if (np.place === 'company' && np.team_id !== undefined) bad.push({ field: 'new_page.team_id', code: 'not_allowed' });
  }
  const ch = (b.changes ?? {}) as J;
  for (const k of Object.keys(ch)) if (!['title', 'one_line', 'aliases', 'body', 'section'].includes(k)) bad.push({ field: `changes.${k}`, code: 'unknown_field' });
  const line = (field: string, v: unknown, max: number, need: boolean) => {
    if (v === undefined || v === null) return need ? bad.push({ field, code: 'required' }) : 0;
    if (typeof v !== 'string' || (need && !v.trim())) return bad.push({ field, code: 'required' });
    if (/[\r\n]/.test(v)) return bad.push({ field, code: 'bad_format' });
    return v.length > max ? bad.push({ field, code: 'too_long' }) : 0;
  };
  line('changes.title', ch.title, 200, true);
  line('changes.one_line', ch.one_line, 500, false);
  line('changes.section', ch.section, 100, false);
  if (typeof ch.body !== 'string') bad.push({ field: 'changes.body', code: 'required' });
  else if (ch.body.length > 200_000) bad.push({ field: 'changes.body', code: 'too_long' });
  if (typeof b.reason !== 'string' || !b.reason.trim()) bad.push({ field: 'reason', code: 'required' });
  else if (b.reason.length > 2000) bad.push({ field: 'reason', code: 'too_long' });
  const src = b.source as J | undefined;
  if (!src || typeof src !== 'object') {
    bad.push({ field: 'source.text', code: 'required' });
    bad.push({ field: 'source.date', code: 'required' });
  } else {
    for (const k of Object.keys(src)) if (!['text', 'link', 'date'].includes(k)) bad.push({ field: `source.${k}`, code: 'unknown_field' });
    if (src.link !== undefined && src.link !== null && (typeof src.link !== 'string' || linkCode(src.link) !== null || src.link !== src.link.trim())) bad.push({ field: 'source.link', code: 'bad_format' });
    if (typeof src.text !== 'string' || !src.text.trim()) bad.push({ field: 'source.text', code: 'required' });
    else if (src.text.length > 500) bad.push({ field: 'source.text', code: 'too_long' });
    if (src.date === undefined || src.date === null) bad.push({ field: 'source.date', code: 'required' });
    else if (typeof src.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(src.date) || Number.isNaN(Date.parse(`${src.date}T00:00:00Z`))) bad.push({ field: 'source.date', code: 'bad_format' });
  }
  if (b.approve_now !== undefined && typeof b.approve_now !== 'boolean') bad.push({ field: 'approve_now', code: 'bad_format' });
  if (b.review_by !== undefined && b.review_by !== null && (typeof b.review_by !== 'string' || reviewByCode(b.review_by) !== null || b.review_by !== b.review_by.trim() || b.review_by === '')) bad.push({ field: 'review_by', code: 'bad_format' });
  if (bad.length) return invalid(bad);
  if (ctx.write === 'invalid') return invalid([{ field: 'changes.title', code: 'too_long' }]);
  const c = caller(ctx.shell);
  const kind = np!.place as Kind;
  if (kind === 'team' && !(np!.team_id === TEAM_ID && c.teamRole)) return e(404, 'not_found'); // a team the caller is not in looks like one that does not exist
  const curator = roleOf(kind, c) === 'curator';
  if (b.approve_now === true && !curator) return e(403, 'forbidden');
  // who is asked: a curator other than the proposer, else the proposer when a curator
  const other = curatorNames(kind).find((n) => n !== c.name);
  const reviewer = other ?? (curator ? c.name : null);
  if (!reviewer) return invalid([{ field: 'reviewer_id', code: 'required' }]);
  proposals += 1;
  const merge = b.approve_now === true;
  let merged: J | null = null;
  if (merge) {
    const n = 100 + proposals;
    const it: Item = { id: P(n), title: (ch.title as string).trim(), one: ((ch.one_line as string | undefined) ?? '').trim(), section: typeof ch.section === 'string' && ch.section.trim() ? ch.section.trim() : null, owner: c.name, checked: '2026-12-08', by: (b.review_by as string | null | undefined) ?? '2027-06-06', kind };
    added.push(it);
    const owner = { name: c.name };
    const page = fullPage({
      n, kind, title: it.title, one: it.one, body: ch.body as string, owner, ownerN: c.n, me: true, source: { text: (src as J).text.trim(), link: (src as J).link ?? null, date: (src as J).date }, checked: '2026-12-08', by: it.by, version: 1,
      last: { at: at('2026-12-08', '09:41'), by: owner, byN: c.n, me: true, self: true }, can: { propose: true, decide: true, check: true },
    });
    page.place = placeRef(kind, c);
    page.section = it.section;
    ctx.pages[it.id] = page;
    merged = { page_id: it.id, version: 1, self_approved: true };
  }
  return {
    status: 201,
    body: {
      proposal: {
        id: `e41b6f08-2d77-4c53-b9a0-3f1d8a6c7${String(proposals).padStart(3, '0')}`, kind: 'new_page', state: merge ? 'merged' : 'open', revision: 1, place: placeRef(kind, c), page: null, title: (ch.title as string).trim(),
        summary: (b.reason as string).slice(0, 140), reason: b.reason, source: { text: (src as J).text, link: (src as J).link ?? null, date: (src as J).date }, clears_link: false, review_by: b.review_by ?? null, proposer: person(c.name, c), reviewer: person(reviewer, c), created_at: at('2026-12-08', '09:41'),
        expires_at: at('2026-12-15', '09:41'), waiting_days: 0, decided_at: merge ? at('2026-12-08', '09:41') : null, decided_by: merge ? person(c.name, c) : null, note: null, self_approved: merge,
      },
      merged,
    },
  };
}
void place;

/** A page as this caller sees it: who is "me" depends on who is asking (the three named people), as in the real core. Other shells keep the fixtures as they are. */
export function seenBy(page: J, shell: string): J {
  if (!['atlas', 'atlasmember', 'atlasteamonly'].includes(shell)) return page;
  const name = caller(shell).name;
  const mark = (p: J | null): J | null => (p ? { ...p, is_me: p.display_name === name } : p);
  return { ...page, owner: mark(page.owner), updated_by: mark(page.updated_by), last_change: page.last_change ? { ...page.last_change, by: mark(page.last_change.by) } : null };
}
