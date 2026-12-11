// The mock core's proposals, in the REAL core's shapes (src/proposals-api.ts; API.md 6.6, 8.2.2, 11.2 to 11.10), as far as the web app can get them wrong: the same
// parameters and refusals, the bare proposal from answer, withdraw and the reviewer call and `{ proposal }` from decide, resubmit and create, `decided_by` for who
// decided, `reviewer` for who was asked, 409 with the proposal for already_decided, proposal_changed and proposer_left, 409 version_conflict for a moved page, a
// note that is needed for ask and reject, and "The change is too large to show." for a diff the core will not work out.
// Who the caller is comes from the shell state (fixtures.ts): `atlas` is Ana (curator of Atlas and of the company), `atlasmember` is Ben (a member of Atlas).
// Names are neutral: Ana, Ben, Alex Example, team Atlas. A person's own times are from the real clock (so "today" and "yesterday" are true), in the Tokyo zone.
import { lineOps, type Op } from '../../src/lib/diffview.ts';
import { linkCode, reviewByCode } from '../../src/lib/proposalfields.ts';
import { ME_STATES, P, PAGES, at, reviewOf, who2, type MockJson } from './fixtures.ts';
import './places.ts'; // (the team's and the company's pages are put into the fixtures when it loads: the proposals below are about them)

type J = MockJson;
type StateName = 'open' | 'changes_requested' | 'merged' | 'rejected' | 'withdrawn' | 'expired';
const NUMBER: Record<string, number> = { Ana: 21, Ben: 22, 'Alex Example': 23 };
export const TOO_LARGE = 'The change is too large to show.';

/** A proposal's id. */
export const PR = (n: number): string => `e41b6f08-2d77-4c53-b9a0-3f1d8a6c7${String(n).padStart(3, '0')}`;

interface Ev { kind: string; by: string; ago: number; note: string | null }
interface Rec {
  n: number; pageN: number; proposer: string; reviewer: string; state: StateName; revision: number; baseVersion: number; baseBody: string; newBody: string;
  reason: string; source: { text: string; link: string | null; date: string }; reviewBy: string | null; clearsLink: boolean; createdAgo: number; waitingDays: number; note: string | null; decidedBy: string | null; decidedAs: 'owner' | 'curator' | null;
  decidedAgo: number | null; events: Ev[]; selfApproved: boolean; moved: boolean; tooLarge: boolean; left: boolean; ownerTold: boolean; replaces: string | null; silent?: boolean; broughtBackFrom: number | null;
}

const MS = 86_400_000;
const ZONE_OFFSET = 9 * 3_600_000;
/** An instant `days` ago (today: ten minutes ago, but never before the start of today in Tokyo). */
function ago(days: number): string {
  const now = Date.now();
  const t = days === 0 ? Math.max(now - 600_000, Math.floor((now + ZONE_OFFSET) / MS) * MS - ZONE_OFFSET + 60_000) : now - days * MS;
  return new Date(t).toISOString().replace(/\.\d+Z$/, 'Z');
}
const bodyOf = (n: number): string => PAGES[P(n)]?.body as string;
/** The page's words with its one "A line about" line changed. */
const edit = (n: number, to: string): string => bodyOf(n).replace(/- A line about .*$/m, to);

const SRC = { text: 'Depot meeting notes', link: null as string | null, date: '2026-12-04' };
const base = (n: number, pageN: number, proposer: string, reviewer: string, extra: Partial<Rec>): Rec => ({
  n, pageN, proposer, reviewer, state: 'open', revision: 1, baseVersion: 1, baseBody: bodyOf(pageN),
  newBody: edit(pageN, `- A line about ${(PAGES[P(pageN)]?.title as string).toLowerCase()}, and the new limit of 45 days.`),
  reason: 'Finance changed the limit on the 18th. Two customers were told the old one.', source: SRC, reviewBy: null, clearsLink: false, createdAgo: 1, waitingDays: 1, note: null, decidedBy: null, decidedAs: null,
  decidedAgo: null, events: [], selfApproved: false, moved: false, tooLarge: false, left: false, ownerTold: false, replaces: null, broughtBackFrom: null, ...extra,
});

function seeds(): Rec[] {
  const asked = (by: string, note: string): Ev[] => [{ kind: 'created', by: 'Ben', ago: 3, note: null }, { kind: 'asked', by, ago: 2, note }];
  return [
    base(1, 43, 'Ben', 'Alex Example', {}),
    base(2, 41, 'Ben', 'Ana', { createdAgo: 7, waitingDays: 6 }),
    base(3, 47, 'Ben', 'Alex Example', { moved: true }),
    base(4, 44, 'Ana', 'Ben', { reason: 'The Sunday cover changed.' }),
    base(5, 45, 'Ben', 'Ana', { state: 'changes_requested', note: 'Is the greeting for the main line only?', events: asked('Ana', 'Is the greeting for the main line only?') }),
    base(6, 41, 'Ben', 'Ana', { state: 'merged', decidedBy: 'Ana', decidedAs: 'owner', decidedAgo: 1, note: 'Thanks.', ownerTold: false }),
    base(7, 43, 'Ben', 'Alex Example', { state: 'merged', decidedBy: 'Alex Example', decidedAs: 'owner', decidedAgo: 2 }),
    base(8, 43, 'Ben', 'Alex Example', {}),
    base(9, 47, 'Ben', 'Alex Example', { left: true }),
    base(10, 41, 'Ben', 'Ana', { tooLarge: true }),
    base(11, 41, 'Ana', 'Ana', { state: 'merged', decidedBy: 'Ana', decidedAs: 'owner', decidedAgo: 0, selfApproved: true, createdAgo: 0 }),
    base(12, 41, 'Ana', 'Ana', {}),
    base(13, 43, 'Ben', 'Alex Example', { state: 'rejected', decidedBy: 'Ana', decidedAs: 'curator', decidedAgo: 3, note: 'Already on the calendar page.' }),
    base(14, 45, 'Ben', 'Ana', {}),
    base(15, 46, 'Ben', 'Ana', { state: 'withdrawn' }),
    base(16, 44, 'Ana', 'Ben', { state: 'changes_requested', note: 'Is Sunday before or after the holiday?', events: [{ kind: 'created', by: 'Ana', ago: 3, note: null }, { kind: 'asked', by: 'Ben', ago: 2, note: 'Is Sunday before or after the holiday?' }] }),
    base(17, 41, 'Ben', 'Ana', { state: 'expired', createdAgo: 9 }),
    // asked of a curator who is not the page's owner (Alex Example owns Return labels)
    base(18, 43, 'Ana', 'Ana', { state: 'merged', decidedBy: 'Ana', decidedAs: 'curator', decidedAgo: 0, selfApproved: true, ownerTold: true, createdAgo: 0 }),
    base(19, 43, 'Ben', 'Ana', {}),
  ];
}

let recs: Rec[] = seeds();
let counter = 100;
let scenario = 'none';
let checks: string[] = [];
/** `scenario`: none (the world is there; the shell and Mine are the plain fixtures), default (the shell and Mine follow it), empty (no proposals, and no page to check). */
export function resetReviews(s = 'none'): void {
  recs = s === 'empty' ? [] : seeds();
  counter = 100;
  scenario = s;
  checks = [];
}
export const reviewsScenario = (): string => scenario;

const e = (status: number, code: string, extra: J = {}) => ({ status, body: { error: { code, message: 'secret detail', ...extra } } });
const invalid = (fields: { field: string; code: string }[]) => e(422, 'validation_failed', { fields: fields.map((f) => ({ ...f, message: 'secret detail' })) });
const ATLAS = new Set(['atlas', 'atlasmember', 'atlasteamonly']);
export const callerOf = (shell: string): string => ((ME_STATES[shell] ?? ME_STATES.default) as J).display_name as string;
const person = (name: string | null, me: string): J | null => (name ? who2({ name }, NUMBER[name] ?? 1, name === me) : null);
const curators = (kind: string): string[] => (kind === 'team' ? ['Ana', 'Alex Example'] : ['Ana']);
const pageOf = (n: number, pages: Record<string, J>): J => pages[P(n)] as J;

/** The page as this caller sees it: who may decide, and the owner and curators. Only for the three named people. */
export function withDeciders(pg: J, shell: string): J {
  if (!ATLAS.has(shell) || pg.place.kind === 'mine') return pg;
  const me = callerOf(shell);
  const owner = pg.owner?.display_name as string | undefined;
  const cs = curators(pg.place.kind);
  const decide = owner === me || cs.includes(me);
  return {
    ...pg, can: { ...pg.can, decide, check: decide },
    deciders: [...(owner ? [{ person: person(owner, me), role: 'owner' }] : []), ...cs.filter((c) => c !== owner).map((c) => ({ person: person(c, me), role: 'curator' }))],
  };
}

const decideAs = (r: Rec, me: string, pages: Record<string, J>): string[] => {
  const pg = pageOf(r.pageN, pages);
  return [...(pg.owner?.display_name === me ? ['owner'] : []), ...(curators(pg.place.kind).includes(me) ? ['curator'] : [])];
};
const eff = (r: Rec): StateName => r.state;
const live = (r: Rec): boolean => r.state === 'open' || r.state === 'changes_requested';
const visible = (r: Rec, me: string, pages: Record<string, J>): boolean => r.proposer === me || decideAs(r, me, pages).length > 0;

function row(r: Rec, me: string, pages: Record<string, J>): J {
  const pg = pageOf(r.pageN, pages);
  const merged = r.state === 'merged' || r.state === 'rejected';
  return {
    id: PR(r.n), kind: 'change', state: eff(r), place: pg.place, page: { id: pg.id, title: pg.title }, title: pg.title, summary: r.reason.slice(0, 140),
    proposer: person(r.proposer, me), reviewer: person(r.reviewer, me), created_at: ago(r.createdAgo), expires_at: ago(r.createdAgo - 7), waiting_days: r.waitingDays,
    decided_at: r.decidedAgo === null ? null : ago(r.decidedAgo), decided_by: merged ? person(r.decidedBy, me) : null, note: r.note, self_approved: r.state === 'merged' && r.selfApproved,
    decide_as: decideAs(r, me, pages),
  };
}
function full(r: Rec, me: string, pages: Record<string, J>): J {
  const pg = pageOf(r.pageN, pages);
  const decider = decideAs(r, me, pages).length > 0;
  const prop = r.proposer === me;
  const moved = r.moved || pg.version !== r.baseVersion;
  return {
    ...row(r, me, pages), revision: r.revision, reason: r.reason, source: r.source, clears_link: r.clearsLink, review_by: r.reviewBy, owner_told: r.ownerTold, replaces: r.replaces, base_version: r.baseVersion,
    current_version: moved ? Math.max(pg.version, r.baseVersion + 1) : pg.version, page_moved: moved, decided_as: r.decidedAs,
    can: { withdraw: prop && live(r), decide: decider && live(r), answer: prop && r.state === 'changes_requested', resubmit: prop && ['changes_requested', 'expired', 'withdrawn'].includes(r.state), hand_on: decider && live(r) },
    events: [{ kind: 'created', by: r.proposer, ago: r.createdAgo, note: null }, ...r.events.filter((x) => x.kind !== 'created'),
      ...(r.state === 'merged' ? [{ kind: 'approved', by: r.decidedBy as string, ago: r.decidedAgo ?? 0, note: r.note }] : []),
      ...(r.state === 'rejected' ? [{ kind: 'rejected', by: r.decidedBy as string, ago: r.decidedAgo ?? 0, note: r.note }] : []),
      ...(r.state === 'withdrawn' ? [{ kind: 'withdrawn', by: r.proposer, ago: 0, note: null }] : [])]
      .map((x) => ({ at: ago(x.ago), kind: x.kind, by: person(x.by, me), note: x.note })),
  };
}

/** The unified diff of the core (src/diff.ts): three lines of context, "--- base (version n)" and "+++ proposed" above. */
export function unified(before: string, after: string, version: number): string {
  const ops = lineOps(before, after) as Op[];
  const lines = ops as { t: ' ' | '-' | '+'; s: string }[];
  const changed = lines.map((o, i) => (o.t === ' ' ? -1 : i)).filter((i) => i >= 0);
  if (!changed.length) return '';
  const groups: [number, number][] = [];
  for (const i of changed) {
    const g = groups[groups.length - 1];
    if (g && i - g[1] <= 7) g[1] = i;
    else groups.push([i, i]);
  }
  let out = `--- base (version ${version})\n+++ proposed\n`;
  for (const [a, b] of groups) {
    const from = Math.max(0, a - 3);
    const to = Math.min(lines.length - 1, b + 3);
    const slice = lines.slice(from, to + 1);
    const o = lines.slice(0, from).filter((x) => x.t !== '+').length + 1;
    const n = lines.slice(0, from).filter((x) => x.t !== '-').length + 1;
    out += `@@ -${o},${slice.filter((x) => x.t !== '+').length} +${n},${slice.filter((x) => x.t !== '-').length} @@\n${slice.map((x) => `${x.t}${x.s}\n`).join('')}`;
  }
  return out;
}

function currentPage(r: Rec, pages: Record<string, J>): J {
  const pg = pageOf(r.pageN, pages);
  if (pg.version !== r.baseVersion) return pg;
  const who = who2({ name: 'Alex Example' }, 23);
  return { ...pg, version: r.baseVersion + 1, body: `${pg.body}\n\nAlex added this line.`, updated_at: ago(0), updated_by: who, last_change: { version: r.baseVersion + 1, at: ago(0), by: who, self_approved: false } };
}

function view(r: Rec, me: string, pages: Record<string, J>): J {
  const pg = pageOf(r.pageN, pages);
  const p = full(r, me, pages);
  const text = r.tooLarge ? TOO_LARGE : unified(r.baseBody, r.newBody, r.baseVersion);
  return {
    proposal: p,
    base: { version: r.baseVersion, title: pg.title, one_line: pg.one_line, aliases: [], body: r.baseBody, links: [] },
    proposed: { title: null, one_line: null, aliases: null, body: r.newBody, section: null, source: { ...r.source, link: r.clearsLink ? null : (r.source.link ?? (pg.source?.link as string | null | undefined) ?? null) }, review_by: r.reviewBy, links: [] },
    diff: { fields: [{ field: 'source', before: null, after: r.source }, ...(r.reviewBy ? [{ field: 'review_by', before: null, after: r.reviewBy }] : [])], body: { format: 'unified', added_lines: r.tooLarge ? 6000 : 1, removed_lines: r.tooLarge ? 6000 : 1, text } },
    current: p.page_moved ? currentPage(r, pages) : null,
  };
}

export interface Ctx { PUBLIC: string; write: string; shell: string; pages: Record<string, J>; writes: { origin: string | null; body: unknown }[] }
type Answer = { status: number; body: unknown };

/** Anything every write checks first, in the real core's order: the body, then Origin, then the failures a test asks for. */
function gate(raw: string, origin: string | null, ctx: Ctx): { b: J } | Answer {
  let b: J;
  try {
    b = raw ? (JSON.parse(raw) as J) : {};
  } catch {
    return e(400, 'bad_request');
  }
  ctx.writes.push({ origin, body: b });
  if (origin !== ctx.PUBLIC) return e(403, 'bad_origin');
  if (ctx.write === 'down') return e(503, 'unavailable');
  if (ctx.write === 'error') return e(500, 'server_error');
  if (ctx.write === 'forbidden') return e(403, 'forbidden');
  if (ctx.write === 'gone') return e(404, 'not_found');
  return { b };
}
const isAnswer = (x: { b: J } | Answer): x is Answer => 'status' in x;
const find = (id: string, ctx: Ctx): { r: Rec; me: string } | null => {
  const me = callerOf(ctx.shell);
  const r = recs.find((x) => PR(x.n) === id);
  return r && visible(r, me, ctx.pages) ? { r, me } : null;
};
/** The copies of one proposal: it, the one it was sent again from, and the ones sent again from it. Only one may be live, and once one is approved the rest are done. */
const family = (r: Rec): Rec[] => recs.filter((x) => x !== r && (x.replaces === PR(r.n) || PR(x.n) === r.replaces || (r.replaces !== null && x.replaces === r.replaces)));
// (`silent`: a core that does not say what became of it)
const conflict = (code: string, r: Rec, me: string, ctx: Ctx): Answer => e(409, code, r.silent ? {} : { proposal: full(r, me, ctx.pages) });
/** History (history.ts) keeps the versions of a page: it is told when an approved proposal made a new one, and which older version it brought back. */
let mergeHook: (id: string, pg: J, o: { proposer: string; approver: string; self: boolean; from: number | null }) => void = () => {};
export const onMerge = (fn: typeof mergeHook): void => {
  mergeHook = fn;
};
const bump = (pg: J, by: string, self: boolean, body: string, from?: Rec): void => {
  const who = who2({ name: by }, NUMBER[by] ?? 1);
  pg.version += 1;
  pg.body = body;
  pg.updated_at = ago(0);
  pg.updated_by = who;
  pg.checked_date = '2026-12-08';
  if (from) {
    pg.source = { text: from.source.text, link: from.clearsLink ? null : (from.source.link ?? pg.source?.link ?? null), date: from.source.date };
    pg.review = reviewOf(from.reviewBy ?? '2027-06-06');
  }
  pg.last_change = { version: pg.version, at: pg.updated_at, by: who, self_approved: self };
};

/** POST /api/proposals/:id/decide. */
export function decide(id: string, raw: string, origin: string | null, ctx: Ctx): Answer {
  const g = gate(raw, origin, ctx);
  if (isAnswer(g)) return g;
  const f = find(id, ctx);
  if (!f) return e(404, 'not_found');
  const { r, me } = f;
  const b = g.b;
  const bad: { field: string; code: string }[] = [];
  for (const k of Object.keys(b)) if (!['decision', 'note', 'revision'].includes(k)) bad.push({ field: k, code: 'unknown_field' });
  if (b.decision === undefined) bad.push({ field: 'decision', code: 'required' });
  else if (!['approve', 'ask', 'reject'].includes(b.decision)) bad.push({ field: 'decision', code: 'bad_format' });
  const need = b.decision === 'ask' || b.decision === 'reject';
  if (b.note !== undefined && typeof b.note !== 'string') bad.push({ field: 'note', code: 'bad_format' });
  else if (need && !String(b.note ?? '').trim()) bad.push({ field: 'note', code: 'required' });
  else if (typeof b.note === 'string' && b.note.length > 2000) bad.push({ field: 'note', code: 'too_long' });
  if (b.revision === undefined) bad.push({ field: 'revision', code: 'required' });
  else if (!Number.isInteger(b.revision) || b.revision < 1) bad.push({ field: 'revision', code: 'bad_format' });
  if (bad.length) return invalid(bad);
  const roles = decideAs(r, me, ctx.pages);
  if (!roles.length) return e(403, 'forbidden');
  if (b.decision === 'ask' && r.proposer === me) return invalid([{ field: 'decision', code: 'not_allowed' }]);
  if (r.left && live(r) && b.decision !== 'reject') return conflict('proposer_left', r, me, ctx);
  if (!live(r) || (r.state === 'changes_requested' && b.decision !== 'reject')) return conflict('already_decided', r, me, ctx);
  if (b.revision !== r.revision) return conflict('proposal_changed', r, me, ctx);
  if (b.decision === 'approve' && family(r).some((x) => x.state === 'merged')) return conflict('already_decided', r, me, ctx);
  const pg = pageOf(r.pageN, ctx.pages);
  const moved = r.moved || pg.version !== r.baseVersion;
  if (b.decision === 'approve' && moved) {
    const cur = currentPage(r, ctx.pages);
    return e(409, 'version_conflict', { current_version: cur.version, current: cur });
  }
  const as = roles.includes('owner') ? 'owner' : 'curator';
  let merged: J | null = null;
  if (b.decision === 'approve') {
    bump(pg, r.proposer, r.proposer === me, r.newBody, r);
    mergeHook(pg.id, pg, { proposer: r.proposer, approver: me, self: r.proposer === me, from: r.broughtBackFrom });
    Object.assign(r, { state: 'merged', decidedBy: me, decidedAs: as, decidedAgo: 0, note: b.note ?? null, selfApproved: r.proposer === me, ownerTold: pg.owner?.display_name !== me });
    merged = { page_id: pg.id, version: pg.version, self_approved: r.proposer === me };
  } else if (b.decision === 'ask') Object.assign(r, { state: 'changes_requested', note: b.note, waitingDays: 0, events: [...r.events, { kind: 'asked', by: me, ago: 0, note: b.note }] });
  else Object.assign(r, { state: 'rejected', decidedBy: me, decidedAs: as, decidedAgo: 0, note: b.note });
  return { status: 200, body: { proposal: full(r, me, ctx.pages), merged } };
}

/** POST /api/proposals/:id/answer: the bare proposal. */
export function answer(id: string, raw: string, origin: string | null, ctx: Ctx): Answer {
  const g = gate(raw, origin, ctx);
  if (isAnswer(g)) return g;
  const f = find(id, ctx);
  if (!f) return e(404, 'not_found');
  const { r, me } = f;
  const b = g.b;
  const bad: { field: string; code: string }[] = [];
  for (const k of Object.keys(b)) if (!['answer', 'changes', 'reason', 'source'].includes(k)) bad.push({ field: k, code: 'unknown_field' });
  if (typeof b.answer !== 'string' || !b.answer.trim()) bad.push({ field: 'answer', code: 'required' });
  if (b.changes && (typeof b.changes !== 'object' || Object.keys(b.changes).some((k) => !['title', 'one_line', 'aliases', 'body', 'section'].includes(k)))) bad.push({ field: 'changes', code: 'bad_format' });
  if (bad.length) return invalid(bad);
  if (r.proposer !== me) return e(403, 'forbidden');
  if (r.state !== 'changes_requested') return conflict('already_decided', r, me, ctx);
  if (r.moved || pageOf(r.pageN, ctx.pages).version !== r.baseVersion) {
    const cur = currentPage(r, ctx.pages);
    return e(409, 'version_conflict', { current_version: cur.version, current: cur });
  }
  Object.assign(r, { state: 'open', revision: r.revision + 1, waitingDays: 0, note: r.note, newBody: typeof b.changes?.body === 'string' ? b.changes.body : r.newBody, events: [...r.events, { kind: 'answered', by: me, ago: 0, note: b.answer }] });
  return { status: 200, body: full(r, me, ctx.pages) };
}

/** POST /api/proposals/:id/withdraw: the bare proposal. */
export function withdraw(id: string, raw: string, origin: string | null, ctx: Ctx): Answer {
  const g = gate(raw, origin, ctx);
  if (isAnswer(g)) return g;
  const f = find(id, ctx);
  if (!f) return e(404, 'not_found');
  if (f.r.proposer !== f.me) return e(403, 'forbidden');
  if (!live(f.r)) return conflict('already_decided', f.r, f.me, ctx);
  f.r.state = 'withdrawn';
  return { status: 200, body: full(f.r, f.me, ctx.pages) };
}

/** POST /api/proposals/:id/resubmit: `{ proposal }`, a new one. */
export function resubmit(id: string, raw: string, origin: string | null, ctx: Ctx): Answer {
  const g = gate(raw, origin, ctx);
  if (isAnswer(g)) return g;
  const f = find(id, ctx);
  if (!f) return e(404, 'not_found');
  const { r, me } = f;
  const b = g.b;
  for (const k of Object.keys(b)) if (!['reviewer_id', 'reason', 'source', 'changes'].includes(k)) return invalid([{ field: k, code: 'unknown_field' }]);
  if (r.proposer !== me) return e(403, 'forbidden');
  if (!['changes_requested', 'expired', 'withdrawn'].includes(r.state)) return conflict('already_decided', r, me, ctx);
  if (r.moved || pageOf(r.pageN, ctx.pages).version !== r.baseVersion) {
    const cur = currentPage(r, ctx.pages);
    return e(409, 'version_conflict', { current_version: cur.version, current: cur });
  }
  if (family(r).some((x) => live(x) || x.state === 'merged')) return conflict('already_decided', r, me, ctx);
  const next: Rec = { ...r, n: ++counter, state: 'open', revision: 1, createdAgo: 0, waitingDays: 0, note: null, events: [], decidedBy: null, decidedAs: null, decidedAgo: null, replaces: PR(r.n), newBody: typeof b.changes?.body === 'string' ? b.changes.body : r.newBody };
  if (r.state === 'changes_requested') r.state = 'withdrawn';
  recs.push(next);
  return { status: 201, body: { proposal: full(next, me, ctx.pages) } };
}

/** POST /api/proposals for a change to a page (a new page is places.ts's). */
export function create(raw: string, origin: string | null, ctx: Ctx): Answer {
  const g = gate(raw, origin, ctx);
  if (isAnswer(g)) return g;
  const b = g.b;
  const me = callerOf(ctx.shell);
  const bad: { field: string; code: string }[] = [];
  for (const k of Object.keys(b)) if (!['page_id', 'base_version', 'changes', 'reason', 'source', 'reviewer_id', 'approve_now', 'review_by', 'brought_back_from'].includes(k)) bad.push({ field: k, code: 'unknown_field' });
  if (!Number.isInteger(b.base_version) || b.base_version < 1) bad.push({ field: 'base_version', code: b.base_version === undefined ? 'required' : 'bad_format' });
  const ch = (b.changes ?? {}) as J;
  for (const k of Object.keys(ch)) if (!['title', 'one_line', 'aliases', 'body', 'section'].includes(k)) bad.push({ field: `changes.${k}`, code: 'unknown_field' });
  if (ch.body !== undefined && (typeof ch.body !== 'string' || ch.body.length > 200_000)) bad.push({ field: 'changes.body', code: typeof ch.body !== 'string' ? 'bad_format' : 'too_long' });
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
  if (b.review_by !== undefined && b.review_by !== null && (typeof b.review_by !== 'string' || reviewByCode(b.review_by) !== null || b.review_by === '' || b.review_by !== b.review_by.trim())) bad.push({ field: 'review_by', code: 'bad_format' });
  if (bad.length) return invalid(bad);
  const pg = Object.values(ctx.pages).find((x) => x.id === b.page_id && x.place.kind !== 'mine');
  const pn = pg ? Number(String(pg.id).slice(-12)) : 0;
  if (!pg || !PAGES[pg.id]) return e(404, 'not_found');
  if (b.base_version !== pg.version) return e(409, 'version_conflict', { current_version: pg.version, current: pg });
  // (an older version of this page: a whole number below the page's own)
  if (b.brought_back_from !== undefined && !(Number.isInteger(b.brought_back_from) && b.brought_back_from >= 1 && b.brought_back_from < pg.version)) return invalid([{ field: 'brought_back_from', code: 'bad_format' }]);
  if (ch.body === undefined || ch.body === pg.body) return invalid([{ field: 'changes', code: 'required' }]);
  const roles = decideAs({ pageN: pn } as Rec, me, ctx.pages);
  if (b.approve_now === true && !roles.length) return e(403, 'forbidden');
  const owner = pg.owner?.display_name as string;
  const r = base(++counter, pn, me, owner === me ? me : owner, { baseVersion: pg.version, baseBody: pg.body, newBody: ch.body, reason: b.reason.trim(), source: { text: src!.text.trim(), link: src!.link ?? null, date: src!.date }, reviewBy: b.review_by ?? null, broughtBackFrom: b.brought_back_from ?? null, clearsLink: src!.link === null, createdAgo: 0, waitingDays: 0 });
  recs.push(r);
  let merged: J | null = null;
  if (b.approve_now === true) {
    bump(pg, me, true, ch.body, r);
    mergeHook(pg.id, pg, { proposer: me, approver: me, self: true, from: r.broughtBackFrom });
    Object.assign(r, { state: 'merged', decidedBy: me, decidedAs: roles.includes('owner') ? 'owner' : 'curator', decidedAgo: 0, selfApproved: true, ownerTold: owner !== me });
    merged = { page_id: pg.id, version: pg.version, self_approved: true };
  }
  return { status: 201, body: { proposal: full(r, me, ctx.pages), merged } };
}

const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
/** GET /api/proposals, GET /api/proposals/:id. */
export function read(id: string | null, qs: URLSearchParams, ctx: Ctx): Answer {
  const me = callerOf(ctx.shell);
  if (ctx.write === 'readdown') return e(503, 'unavailable'); // (the reads fail, the writes do not)
  if (id !== null) {
    const f = find(id, ctx);
    return f ? { status: 200, body: view(f.r, f.me, ctx.pages) } : e(404, 'not_found');
  }
  for (const k of qs.keys()) if (!['view', 'state', 'place', 'page_id', 'sort', 'limit', 'cursor'].includes(k)) return e(400, 'bad_request');
  const v = qs.get('view') ?? 'waiting';
  if (!['waiting', 'mine', 'decided', 'all'].includes(v)) return e(400, 'bad_request');
  const limit = Number(qs.get('limit') ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return e(400, 'bad_request');
  const vis = recs.filter((r) => visible(r, me, ctx.pages));
  const waiting = (r: Rec) => r.state === 'open' && decideAs(r, me, ctx.pages).length > 0 && (r.proposer !== me || r.reviewer === me);
  const decided = (r: Rec) => decideAs(r, me, ctx.pages).length > 0 && !live(r);
  const keep = v === 'waiting' ? waiting : v === 'mine' ? (r: Rec) => r.proposer === me : v === 'decided' ? decided : () => true;
  // oldest first for what waits on the person, newest first for the others
  const items = vis.filter(keep).sort((a, b) => (v === 'waiting' ? b.createdAgo - a.createdAgo || a.n - b.n : a.createdAgo - b.createdAgo || b.n - a.n));
  return {
    status: 200,
    body: {
      counts: { waiting: vis.filter(waiting).length, mine: vis.filter((r) => r.proposer === me).length, decided: vis.filter(decided).length },
      items: items.slice(0, limit).map((r) => row(r, me, ctx.pages)), next_cursor: items.length > limit ? enc({ o: limit }) : null,
    },
  };
}

/** POST /api/pages/:id/checked (API.md 8.2.2). */
export function checked(id: string, raw: string, origin: string | null, ctx: Ctx): Answer {
  const g = gate(raw, origin, ctx);
  if (isAnswer(g)) return g;
  const pg = ctx.pages[id];
  if (!pg || pg.place.kind === 'mine') return e(404, 'not_found');
  if (!Number.isInteger(g.b.base_version)) return invalid([{ field: 'base_version', code: 'required' }]);
  if (!withDeciders(pg, ctx.shell).can.check) return e(403, 'forbidden');
  if (g.b.base_version !== pg.version) return e(409, 'version_conflict', { current_version: pg.version, current: pg });
  pg.checked_date = '2026-12-08';
  pg.review = reviewOf('2027-06-06');
  checks.push(id);
  return { status: 200, body: { page: pg, saved_at: at('2026-12-08', '09:41') } };
}
export const checkedPages = (): string[] => checks;

/** What the test does for "someone else": decides it, makes the writer change the words, or saves the page again. */
export function other(id: string, what: string, pages: Record<string, J>): J | null {
  const r = recs.find((x) => PR(x.n) === id);
  if (!r) return null;
  if (what === 'decides') Object.assign(r, { state: 'merged', decidedBy: 'Alex Example', decidedAs: 'owner', decidedAgo: 0, note: null });
  else if (what === 'rejects') Object.assign(r, { state: 'rejected', decidedBy: 'Alex Example', decidedAs: 'curator', decidedAgo: 0, note: 'Not now.' });
  else if (what === 'asks') Object.assign(r, { state: 'changes_requested', note: 'Which limit?', events: [...r.events, { kind: 'asked', by: 'Alex Example', ago: 0, note: 'Which limit?' }] });
  else if (what === 'unknown') Object.assign(r, { state: 'rejected', decidedBy: 'Alex Example', decidedAs: 'curator', decidedAgo: 0, note: 'x', silent: true });
  else if (what === 'revises') r.revision += 1;
  else if (what === 'moves') bump(pageOf(r.pageN, pages), 'Alex Example', false, `${pageOf(r.pageN, pages).body}\n\nAlex added this line.`);
  else return null;
  return { id, state: r.state, revision: r.revision };
}

/** What the shell and Mine say, for the three named people, when the scenario is on: the count, the five oldest waiting, the person's own, and the pages to check. */
export function shellBits(shell: string, pages: Record<string, J>): J | null {
  if (!ATLAS.has(shell) || scenario === 'none') return null;
  const me = callerOf(shell);
  const vis = recs.filter((r) => visible(r, me, pages));
  const waiting = vis.filter((r) => r.state === 'open' && decideAs(r, me, pages).length > 0 && (r.proposer !== me || r.reviewer === me)).sort((a, b) => b.createdAgo - a.createdAgo);
  const old = (n: number): J => {
    const pg = pages[P(n)] as J;
    return { id: pg.id, kind: 'page', title: pg.title, one_line: pg.one_line, place: pg.place, section: pg.section, owner: pg.owner, checked_date: pg.checked_date, review: pg.review, version: pg.version, updated_at: pg.updated_at };
  };
  return {
    reviews: { total: waiting.length, items: waiting.slice(0, 5).map((r) => row(r, me, pages)) },
    suggestions: { items: vis.filter((r) => r.proposer === me).sort((a, b) => a.createdAgo - b.createdAgo).slice(0, 10).map((r) => row(r, me, pages)) },
    expired_pages: scenario === 'empty' || me !== 'Ana' || checks.includes(P(46)) ? { total: 0, items: [] } : { total: 1, items: [old(46)] },
    count: waiting.length,
  };
}
