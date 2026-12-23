import { ApiError, COMPANY_TEAM, Fields, UUID_RE, notFound } from './http.ts';
import { Conflict, CURSOR_TTL_MS, MAX_OFFSET, aliasList, bodyText, dec, enc, httpsOnly, parseLimit, singleLine, unknownFields } from './pages-api.ts';
import { auditPropose, insertProposalChecked, PageMoved, pickReviewer, ReviewerNotAllowed, ReviewerRequired } from './proposals-core.ts';
import { unifiedDiff } from './diff.ts';
import { LINK_CAP, loadPage, oneLine, person, placeRef, type Ctx } from './shape.ts';
import { isoZ, reviewByOk, validDate } from './time.ts';

export const STATES = ['open', 'changes_requested', 'merged', 'rejected', 'withdrawn', 'expired'];
const OPEN_STATES = ['open', 'changes_requested'];
const NOTE_MAX = 2000;
const SECTION_MAX = 100;

/** The proposal answered 409 already_decided or proposal_changed: built from a fresh read, outside the failed transaction. */
export class ProposalConflict extends Error {
  id: string; code: 'already_decided' | 'proposal_changed' | 'proposer_left'; words: string | null;
  constructor(id: string, code: 'already_decided' | 'proposal_changed' | 'proposer_left', words: string | null = null) { super(code); this.id = id; this.code = code; this.words = words; }
}

// ---------------------------------------------------------------- reading
/**
 * Every proposal the caller can see (RLS), with what a row needs. $1 is the caller. `eff` is the state as read now: a proposal past
 * expires_at while open or asking is expired whether or not the sweep has written it yet.
 */
export const PROPOSAL_SELECT = `select pr.*,
    case when pr.state in ('open', 'changes_requested') and pr.expires_at <= nyx.now() then 'expired' else pr.state end as eff,
    pg.title as page_title, pg.version as cur_version, pu.display_name as proposer_name, ru.display_name as reviewer_name,
    du.display_name as decided_name, t.name as team_name,
    coalesce(pg.owner_user = $1, false) as is_owner,
    (coalesce(pr.team_id, '${COMPANY_TEAM}'::uuid) = any ((select nyx.my_curator_teams())::uuid[])) as is_curator,
    greatest(pr.created_at, coalesce((select max(e.at) from nyx.proposal_events e where e.proposal_id = pr.id and e.kind = 'answered'), pr.created_at)) as waiting_since
  from nyx.proposals pr
  left join nyx.pages pg on pg.id = pr.page_id
  join nyx.users pu on pu.id = pr.proposer
  left join nyx.users ru on ru.id = pr.reviewer_id
  left join nyx.users du on du.id = pr.decided_by
  left join nyx.teams t on t.id = pr.team_id`;

/** Waiting on the caller (over PROPOSAL_SELECT as q): open now, the caller may decide, and not the caller's own unless the caller is the asked person. */
export const IS_WAITING = "q.eff = 'open' and (q.is_owner or q.is_curator) and (q.proposer <> $1 or q.reviewer_id = $1)";

export function proposalRow(ctx: Ctx, r: any) {
  const decided = r.state === 'merged' || r.state === 'rejected';
  return {
    id: r.id, kind: r.page_id ? 'change' : 'new_page', state: r.eff, place: placeRef(ctx, r.place, r.team_id, r.team_name),
    page: r.page_id && r.page_title != null ? { id: r.page_id, title: r.page_title } : null, title: r.title ?? r.page_title ?? '',
    summary: oneLine(r.reason), proposer: person(ctx, r.proposer, r.proposer_name), reviewer: person(ctx, r.reviewer_id, r.reviewer_name),
    created_at: isoZ(r.created_at), expires_at: isoZ(r.expires_at),
    waiting_days: Math.max(0, Math.floor((Date.parse(r.now_at) - new Date(r.waiting_since).getTime()) / 86_400_000)),
    decided_at: r.decided_at ? isoZ(r.decided_at) : null, decided_by: decided ? person(ctx, r.decided_by, r.decided_name) : null,
    note: r.review_note ?? null, self_approved: r.state === 'merged' && r.decided_by === r.proposer,
    decide_as: [...(r.is_owner ? ['owner'] : []), ...(r.is_curator ? ['curator'] : [])],
  };
}

/** Rows of PROPOSAL_SELECT with the clock this request runs on ("now" matters for waiting_days). */
export async function selectProposals(ctx: Ctx, where: string, args: unknown[], tail = ''): Promise<any[]> {
  const rows = (await ctx.c.query(
    `select q.*, nyx.now() as now_at from (${PROPOSAL_SELECT}) q ${where ? `where ${where}` : ''} ${tail}`, [ctx.me, ...args])).rows;
  return rows.map((r) => ({ ...r, now_at: new Date(r.now_at).toISOString() }));
}

const linksOf = async (ctx: Ctx, body: string, place: string, team: string | null) =>
  ((await ctx.c.query('select links from nyx.resolve_links($1, $2, $3, $4)', [body, place, team, LINK_CAP])).rows[0].links as { raw: string; id: string }[]).map((x) => ({ raw: x.raw, id: x.id }));

async function eventsOf(ctx: Ctx, r: any) {
  const ev = (await ctx.c.query(
    `select e.at, e.kind, e.by_user, e.note, u.display_name from nyx.proposal_events e left join nyx.users u on u.id = e.by_user
      where e.proposal_id = $1 order by e.id`, [r.id])).rows;
  const out = ev.map((e) => ({ at: isoZ(e.at), kind: e.kind, by: person(ctx, e.by_user, e.display_name), note: e.note ?? null }));
  // Past expires_at and not yet swept: the history still says it expired.
  if (r.eff === 'expired' && !ev.some((e) => e.kind === 'expired')) out.push({ at: isoZ(r.expires_at), kind: 'expired', by: null, note: null });
  return out;
}

/** The full proposal (11.2). */
export async function fullProposal(ctx: Ctx, r: any) {
  const isProposer = r.proposer === ctx.me;
  const decider = r.is_owner || r.is_curator;
  const live = OPEN_STATES.includes(r.eff);
  const moved = r.page_id !== null && r.cur_version !== null && r.cur_version !== r.base_version;
  return {
    ...proposalRow(ctx, r),
    revision: r.revision, reason: r.reason, source: { text: r.source, link: r.source_link ?? null, date: r.source_date }, clears_link: r.clear_link === true, review_by: r.review_by ?? null,
    owner_told: r.owner_notified_at !== null, replaces: r.replaces_id ?? null,
    base_version: r.base_version ?? null, current_version: r.page_id ? r.cur_version ?? null : null, page_moved: moved,
    decided_as: r.decided_as ?? null,
    can: {
      withdraw: isProposer && live, decide: decider && live, answer: isProposer && r.eff === 'changes_requested',
      resubmit: isProposer && ['changes_requested', 'expired', 'withdrawn'].includes(r.eff), hand_on: (decider || r.reviewer_id === ctx.me) && live,
    },
    events: await eventsOf(ctx, r),
  };
}

export async function loadProposalRow(ctx: Ctx, id: string): Promise<any | null> {
  if (!UUID_RE.test(id)) return null;
  return (await selectProposals(ctx, 'q.id = $2', [id]))[0] ?? null;
}
export async function loadProposal(ctx: Ctx, id: string) {
  const r = await loadProposalRow(ctx, id);
  return r ? fullProposal(ctx, r) : null;
}
const mustLoad = async (ctx: Ctx, id: string) => { const p = await loadProposal(ctx, id); if (!p) throw notFound(); return p; };

// ---------------------------------------------------------------- GET /api/proposals
export async function listProposals(ctx: Ctx, qs: URLSearchParams) {
  for (const k of qs.keys()) if (!['view', 'state', 'place', 'page_id', 'sort', 'limit', 'cursor'].includes(k)) throw new ApiError(400, 'bad_request', `Unknown parameter ${k}.`);
  const view = qs.get('view') ?? 'waiting';
  if (!['waiting', 'mine', 'decided', 'all'].includes(view)) throw new ApiError(400, 'bad_request', 'view must be waiting, mine, decided or all.');
  const stateQ = qs.get('state');
  const states = stateQ ? stateQ.split(',') : null;
  if (states && states.some((s) => !STATES.includes(s))) throw new ApiError(400, 'bad_request', 'Unknown state.');
  const place = qs.get('place');
  if (place !== null && place !== 'team' && place !== 'company') throw new ApiError(400, 'bad_request', 'place must be team or company.');
  const pageId = qs.get('page_id');
  if (pageId !== null && !UUID_RE.test(pageId)) throw new ApiError(400, 'bad_request', 'page_id is not valid.');
  const sort = qs.get('sort') ?? (view === 'waiting' ? 'created' : '-created');
  if (sort !== 'created' && sort !== '-created') throw new ApiError(400, 'bad_request', 'Unknown sort.');
  const limit = parseLimit(qs.get('limit'), 50, 100);
  const qhash = enc([view, stateQ, place, pageId, sort, limit]);
  let offset = 0;
  const cur = qs.get('cursor');
  if (cur) {
    const d = dec(cur);
    if (!d || d.h !== qhash || !Number.isSafeInteger(d.o) || d.o < 0 || d.o > MAX_OFFSET || typeof d.t !== 'number' || Date.now() - d.t > CURSOR_TTL_MS || d.t > Date.now() + 60_000) throw new ApiError(400, 'bad_request', 'That cursor is not valid.');
    offset = d.o;
  }
  const isDecided = "(q.is_owner or q.is_curator) and q.eff not in ('open', 'changes_requested')";
  const counts = (await ctx.c.query(
    `select count(*) filter (where ${IS_WAITING})::int as waiting, count(*) filter (where q.proposer = $1)::int as mine,
            count(*) filter (where ${isDecided})::int as decided from (${PROPOSAL_SELECT}) q`, [ctx.me])).rows[0];
  const w: string[] = []; const args: unknown[] = [];
  const add = (v: unknown) => { args.push(v); return `$${args.length + 1}`; };
  w.push(view === 'waiting' ? `(${IS_WAITING})` : view === 'mine' ? 'q.proposer = $1' : view === 'decided' ? `(${isDecided})` : 'true');
  if (states) w.push(`q.eff = any (${add(states)}::text[])`);
  if (place) w.push(`q.place = ${add(place)}`);
  if (pageId) w.push(`q.page_id = ${add(pageId)}`);
  const rows = await selectProposals(ctx, w.join(' and '), args, `order by q.created_at ${sort === 'created' ? 'asc' : 'desc'}, q.id limit ${limit + 1} offset ${offset}`);
  return {
    counts: { waiting: counts.waiting, mine: counts.mine, decided: counts.decided },
    items: rows.slice(0, limit).map((r) => proposalRow(ctx, r)),
    next_cursor: rows.length > limit ? enc({ h: qhash, o: offset + limit, t: Date.now() }) : null,
  };
}

// ---------------------------------------------------------------- GET /api/proposals/:id
const snapKeys = (s: any) => s ? { version: undefined, title: s.title as string, one_line: s.one_line as string, aliases: s.aliases as string[], body: s.body as string, section: (s.section ?? null) as string | null, source: s.source != null ? { text: s.source as string, link: (s.link ?? null) as string | null, date: (s.source_date ?? null) as string | null } : null, review_by: (s.review_by ?? null) as string | null } : null;
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export async function getProposal(ctx: Ctx, id: string) {
  const r = await loadProposalRow(ctx, id);
  if (!r) throw notFound();
  const proposal = await fullProposal(ctx, r);
  let base: any = null; let snap: ReturnType<typeof snapKeys> = null;
  if (r.page_id) {
    const s = (await ctx.c.query('select snapshot from nyx.page_versions where page_id = $1 and version = $2', [r.page_id, r.base_version])).rows[0]?.snapshot;
    snap = snapKeys(s);
    if (snap) {
      base = { version: r.base_version as number, title: snap.title, one_line: snap.one_line, aliases: snap.aliases, body: snap.body, links: await linksOf(ctx, snap.body, r.place, r.team_id) };
    }
  }
  const proposedSource = { text: r.source as string, link: (r.source_link ?? (r.clear_link ? null : snap?.source?.link ?? null)) as string | null, date: r.source_date as string };
  const proposedBody = (r.body ?? snap?.body ?? '') as string;
  const proposed = {
    title: r.title ?? null, one_line: r.one_line ?? null, aliases: r.aliases ?? null, body: r.body ?? null, section: r.section ?? null,
    source: proposedSource, review_by: r.review_by ?? null, links: await linksOf(ctx, proposedBody, r.place, r.team_id),
  };
  const fields: { field: string; before: unknown; after: unknown }[] = [];
  const cmp = (field: string, before: unknown, after: unknown) => { if (after !== null && !sameJson(before ?? null, after)) fields.push({ field, before: before ?? null, after }); };
  cmp('title', snap?.title, proposed.title); cmp('one_line', snap?.one_line, proposed.one_line); cmp('aliases', snap?.aliases, proposed.aliases);
  cmp('section', snap?.section, proposed.section); cmp('review_by', snap?.review_by, proposed.review_by);
  if (!snap || !sameJson(snap.source, proposedSource)) fields.push({ field: 'source', before: snap?.source ?? null, after: proposedSource });
  const diff = {
    fields,
    body: r.body === null || r.body === undefined
      ? { format: 'unified', added_lines: 0, removed_lines: 0, text: '' }
      : unifiedDiff(snap?.body ?? '', r.body, r.page_id ? `base (version ${r.base_version})` : '(new page)', 'proposed'),
  };
  const current = proposal.page_moved ? await loadPage(ctx, r.page_id) : null;
  return { proposal, base, proposed, diff, current };
}

// ---------------------------------------------------------------- the database calls (the shared rules)
/**
 * The page of a suggestion the caller can read is not there for them any more. Archived, deleted, a brief and hidden all say the same, so none is told
 * apart. `next` is what the caller can still do.
 */
const pageGone = (next: string) => new ApiError(404, 'not_found', `The page this suggestion is for is no longer available, so nothing was changed. ${next}`);
/** Does this page take suggestions now (the same filter createProposal has)? */
const pageIsCurrent = async (ctx: Ctx, pageId: string) =>
  (await ctx.c.query("select 1 from nyx.pages where id = $1 and status = 'current' and page_type = 'page'", [pageId])).rowCount === 1;

/** `gone`: the answer when the database says the page moved and it is not there for the caller any more. */
async function dbCall(ctx: Ctx, proposalId: string, pageId: string | null, field: string, sql: string, args: unknown[], gone: ApiError | null = null) {
  await ctx.c.query('savepoint pc');
  try {
    const r = await ctx.c.query(sql, args);
    await ctx.c.query('release savepoint pc');
    return r.rows[0];
  } catch (e) {
    await ctx.c.query('rollback to savepoint pc');
    const x = e as { code?: string; hint?: string; message?: string };
    if (x.code === 'NX404') throw notFound();
    if (x.code === 'NX403') throw new ApiError(403, 'forbidden', x.message ?? 'Not allowed.');
    if (x.code === 'NX409') {
      if (x.hint === 'moved' && pageId) throw new Conflict(pageId, gone);
      throw new ProposalConflict(proposalId, x.hint === 'revision' ? 'proposal_changed' : x.hint === 'proposer_left' ? 'proposer_left' : 'already_decided',
        x.hint === 'merged_copy' ? 'A copy of this proposal was already approved.' : null);
    }
    if (x.code === '23514') { const f = new Fields(); f.add('source.link', 'bad_format', 'source.link must be an https address.'); f.done(); }
    if (x.code === '23505') throw new ProposalConflict(proposalId, 'already_decided'); // sent again at the same moment by another request
    if (x.code === 'NX422') { const f = new Fields(); f.add(field, 'not_allowed', x.message ?? 'Not allowed.'); f.done(); }
    throw e;
  }
}
const pageOf = async (ctx: Ctx, id: string) => (await ctx.c.query('select page_id from nyx.proposals where id = $1', [id])).rows[0]?.page_id as string | null ?? null;
const idOr404 = (id: string) => { if (!UUID_RE.test(id)) throw notFound(); return id; };

// ---------------------------------------------------------------- body parsing
const isStr = (v: unknown): v is string => typeof v === 'string';
function noteText(f: Fields, name: string, v: unknown, required: boolean): string | undefined {
  if (v === undefined || v === null) { if (required) f.add(name, 'required', `${name} is required.`); return undefined; }
  if (!isStr(v) || (required && !v.trim())) { f.add(name, required ? 'required' : 'bad_format', `${name} is required.`); return undefined; }
  if (v.includes('\u0000')) { f.add(name, 'bad_format', `${name} cannot contain a NUL character.`); return undefined; }
  if (v.length > NOTE_MAX) { f.add(name, 'too_long', `${name} is too long (at most ${NOTE_MAX}).`); return undefined; }
  return v;
}
interface Changes { title: string | null; one_line: string | null; aliases: string[] | null; body: string | null; section: string | null }
function parseChanges(f: Fields, v: unknown): Changes {
  const none: Changes = { title: null, one_line: null, aliases: null, body: null, section: null };
  if (v === undefined || v === null) return none;
  if (typeof v !== 'object' || Array.isArray(v)) { f.add('changes', 'bad_format', 'changes must be an object.'); return none; }
  const o = v as Record<string, unknown>;
  unknownFields(f, Object.fromEntries(Object.entries(o).map(([k, x]) => [`changes.${k}`, x])), ['title', 'one_line', 'aliases', 'body', 'section'].map((k) => `changes.${k}`));
  const pick = (k: string) => (o[k] === null ? undefined : o[k]);
  return {
    title: ((t) => (t !== undefined && typeof t === 'string' && !t.trim() ? (f.add('changes.title', 'required', 'changes.title cannot be blank.'), null) : singleLine(f, 'changes.title', t, 200, false) ?? null))(pick('title')),
    one_line: singleLine(f, 'changes.one_line', pick('one_line'), 500, false) ?? null,
    aliases: aliasList(f, pick('aliases')) ?? null,
    body: bodyText(f, pick('body'), false) ?? null,
    section: singleLine(f, 'changes.section', pick('section'), SECTION_MAX, false) ?? null,
  };
}
function parseSource(f: Fields, v: unknown, required: boolean): { text: string; link: string | null; clearLink: boolean; date: string } | null {
  if (v === undefined || v === null) {
    if (required) { f.add('source.text', 'required', 'source.text is required.'); f.add('source.date', 'required', 'source.date is required.'); }
    return null;
  }
  if (typeof v !== 'object' || Array.isArray(v)) { f.add('source', 'bad_format', 'source must be an object.'); return null; }
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['text', 'link', 'date'].includes(k)) f.add(`source.${k}`, 'unknown_field', `Unknown field source.${k}.`);
  let text: string | null = null; let date: string | null = null; let link: string | null = null;
  const clearLink = o.link === null; // only an explicit null clears the page's link; leaving link out keeps it
  if (o.link !== undefined && o.link !== null) {
    if (!isStr(o.link) || !httpsOnly(o.link)) f.add('source.link', 'bad_format', 'source.link must be an https address.'); else link = o.link;
  }
  if (!isStr(o.text) || !o.text.trim()) f.add('source.text', 'required', 'source.text is required.');
  else if (o.text.includes('\u0000')) f.add('source.text', 'bad_format', 'source.text cannot contain a NUL character.');
  else if (o.text.length > 500) f.add('source.text', 'too_long', 'source.text is too long (at most 500).');
  else text = o.text;
  if (o.date === undefined || o.date === null) f.add('source.date', 'required', 'source.date is required.');
  else if (!validDate(o.date)) f.add('source.date', 'bad_format', 'source.date must look like 2026-11-18.');
  else date = o.date;
  return text !== null && date !== null ? { text, link, clearLink, date } : null;
}
function parseReviewBy(f: Fields, v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (!reviewByOk(v)) { f.add('review_by', 'bad_format', 'review_by must be a real day like 2027-05-19, in the years 2000 to 2999.'); return null; }
  return v;
}
function parseReviewerId(f: Fields, v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (!isStr(v) || !UUID_RE.test(v)) { f.add('reviewer_id', 'bad_format', 'reviewer_id must be a person id.'); return null; }
  return v;
}
const arr = (a: string[] | null) => a;

// ---------------------------------------------------------------- POST /api/proposals
export async function createProposal(ctx: Ctx, body: Record<string, unknown>) {
  const f = new Fields();
  unknownFields(f, body, ['page_id', 'base_version', 'new_page', 'changes', 'reason', 'source', 'reviewer_id', 'approve_now', 'review_by', 'brought_back_from']);
  const hasPage = body.page_id !== undefined; const hasNew = body.new_page !== undefined;
  if (!hasPage && !hasNew) f.add('page_id', 'required', 'Give page_id, or new_page for a new page.');
  if (hasPage && hasNew) f.add('new_page', 'not_allowed', 'Give page_id or new_page, not both.');
  let pageId: string | null = null; let base = 0;
  if (hasPage) {
    if (!isStr(body.page_id) || !UUID_RE.test(body.page_id)) f.add('page_id', 'bad_format', 'page_id must be a page id.'); else pageId = body.page_id;
    if (body.base_version === undefined) f.add('base_version', 'required', 'base_version is required.');
    else if (!Number.isInteger(body.base_version) || (body.base_version as number) < 1) f.add('base_version', 'bad_format', 'base_version must be a whole number.');
    else base = body.base_version as number;
  } else if (body.base_version !== undefined) f.add('base_version', 'not_allowed', 'A new page has no base_version.');
  let np: { place: 'team' | 'company'; teamId: string | null } | null = null;
  if (hasNew) {
    const o = body.new_page;
    if (typeof o !== 'object' || o === null || Array.isArray(o)) f.add('new_page', 'bad_format', 'new_page must be an object.');
    else {
      const x = o as Record<string, unknown>;
      for (const k of Object.keys(x)) if (!['place', 'team_id'].includes(k)) f.add(`new_page.${k}`, 'unknown_field', `Unknown field new_page.${k}.`);
      if (x.place === 'mine') f.add('new_page.place', 'not_allowed', 'Mine pages do not take proposals.');
      else if (x.place !== 'team' && x.place !== 'company') f.add('new_page.place', 'required', 'new_page.place is team or company.');
      else if (x.place === 'team') {
        if (!isStr(x.team_id) || !UUID_RE.test(x.team_id)) f.add('new_page.team_id', x.team_id === undefined ? 'required' : 'bad_format', 'new_page.team_id must be a team id.');
        else np = { place: 'team', teamId: x.team_id };
      } else {
        if (x.team_id !== undefined && x.team_id !== null) f.add('new_page.team_id', 'not_allowed', 'The company has no team_id.');
        else np = { place: 'company', teamId: null };
      }
    }
  }
  const ch = parseChanges(f, body.changes);
  if (hasNew) {
    if (ch.title === null) f.add('changes.title', 'required', 'A new page needs a title.');
    if (ch.body === null) f.add('changes.body', 'required', 'A new page needs a body.');
  }
  const reason = noteText(f, 'reason', body.reason, true);
  const source = parseSource(f, body.source, true);
  const reviewerId = parseReviewerId(f, body.reviewer_id);
  const reviewBy = parseReviewBy(f, body.review_by);
  if (body.approve_now !== undefined && typeof body.approve_now !== 'boolean') f.add('approve_now', 'bad_format', 'approve_now must be true or false.');
  const approveNow = body.approve_now === true;
  // brought_back_from: the older version of the page this suggestion brings back (History): a change to a page, a version before the one it is written against.
  let broughtBack: number | null = null;
  if (body.brought_back_from !== undefined && body.brought_back_from !== null) {
    const b = body.brought_back_from;
    if (hasNew) f.add('brought_back_from', 'not_allowed', 'A new page brings no version back.');
    else if (!Number.isInteger(b) || (b as number) < 1) f.add('brought_back_from', 'bad_format', 'brought_back_from must be a whole number.');
    else if (hasPage && base > 0 && (b as number) >= base) f.add('brought_back_from', 'not_allowed', 'brought_back_from must be older than base_version.');
    else broughtBack = b as number;
  }
  f.done();

  let place: 'team' | 'company'; let teamId: string | null;
  if (pageId) {
    const p = (await ctx.c.query("select * from nyx.pages where id = $1 and status = 'current' and page_type = 'page'", [pageId])).rows[0]; // RLS
    if (!p) throw notFound();
    if (p.place === 'mine') { const g = new Fields(); g.add('page_id', 'not_allowed', 'Mine pages do not take proposals.'); g.done(); }
    if (p.version !== base) throw new Conflict(pageId);
    // the version named is one of this page's (read through the version rule: RLS)
    if (broughtBack !== null && !(await ctx.c.query('select 1 from nyx.page_versions where page_id = $1 and version = $2', [pageId, broughtBack])).rowCount) {
      const g = new Fields(); g.add('brought_back_from', 'not_allowed', 'That is not a version of this page.'); g.done();
    }
    const differs = (ch.title !== null && ch.title !== p.title) || (ch.one_line !== null && ch.one_line !== p.one_line)
      || (ch.body !== null && ch.body !== p.body) || (ch.section !== null && ch.section !== (p.section ?? null))
      || (ch.aliases !== null && !sameJson(ch.aliases, p.aliases));
    if (!differs) { const g = new Fields(); g.add('changes', 'required', 'Change at least one field.'); g.done(); }
    place = p.place; teamId = p.team_id;
  } else {
    place = np!.place; teamId = np!.teamId;
    if (place === 'team') {
      const m = (await ctx.c.query('select 1 from nyx.team_members where team_id = $1 and user_id = $2 and team_id <> $3', [teamId, ctx.me, COMPANY_TEAM])).rowCount;
      if (!m) throw notFound(); // a team the caller is not in looks like one that does not exist
    }
  }
  if (approveNow && !(await ctx.c.query('select nyx.decide_roles($1, $2, $3) as r', [place, teamId, pageId])).rows[0].r.length) {
    throw new ApiError(403, 'forbidden', 'Only an owner or a curator can approve this at once.');
  }
  let id: string;
  try {
    id = await insertProposalChecked(ctx.c, ctx.me, {
      pageId, place, teamId, base: pageId ? base : null, title: ch.title, one_line: ch.one_line, aliases: arr(ch.aliases), body: ch.body, section: ch.section,
      reason: reason!, source: source!.text, sourceDate: source!.date, sourceLink: source!.link, clearLink: source!.clearLink, reviewBy, reviewerId, broughtBackFrom: broughtBack,
    });
  } catch (e) {
    if (e instanceof PageMoved) throw new Conflict(e.pageId);
    if (e instanceof ReviewerNotAllowed) { const g = new Fields(); g.add('reviewer_id', 'not_allowed', 'That person cannot decide here.'); g.done(); }
    if (e instanceof ReviewerRequired) { const g = new Fields(); g.add('reviewer_id', 'required', 'Name someone who can decide here.'); g.done(); }
    if ((e as { code?: string }).code === '42501') throw notFound();
    if ((e as { code?: string }).code === '23514') { const g = new Fields(); g.add('source.link', 'bad_format', 'source.link must be an https address.'); g.done(); }
    if ((e as { code?: string; message?: string }).code === 'NX422' && /review_by/.test((e as Error).message)) { const g = new Fields(); g.add('review_by', 'bad_format', 'review_by is out of range.'); g.done(); }
    throw e;
  }
  let merged: { page_id: string; version: number; self_approved: boolean } | null = null;
  if (approveNow) {
    const r = (await dbCall(ctx, id, pageId, 'approve_now', 'select nyx.merge_proposal($1, null, $2::date) as r', [id, ctx.today])).r;
    merged = { page_id: r.page_id, version: r.version, self_approved: r.self_merge };
  }
  return { proposal: await mustLoad(ctx, id), merged };
}

// ---------------------------------------------------------------- POST /api/proposals/:id/decide
export async function decideProposal(ctx: Ctx, id: string, body: Record<string, unknown>) {
  idOr404(id);
  const f = new Fields();
  unknownFields(f, body, ['decision', 'note', 'revision']);
  const decision = body.decision;
  if (decision === undefined) f.add('decision', 'required', 'decision is required.');
  else if (decision !== 'approve' && decision !== 'ask' && decision !== 'reject') f.add('decision', 'bad_format', 'decision is approve, ask or reject.');
  const needNote = decision === 'ask' || decision === 'reject';
  const note = noteText(f, 'note', body.note, needNote);
  if (body.revision === undefined) f.add('revision', 'required', 'revision is required.');
  else if (!Number.isInteger(body.revision) || (body.revision as number) < 1) f.add('revision', 'bad_format', 'revision must be a whole number.');
  f.done();
  const r = (await dbCall(ctx, id, await pageOf(ctx, id), 'decision', 'select nyx.decide_proposal($1, $2, $3, $4, $5::date) as r', [id, decision, note ?? null, body.revision, ctx.today], pageGone('You can reject this suggestion.'))).r;
  return { proposal: await mustLoad(ctx, id), merged: r.merged ?? null };
}

// ---------------------------------------------------------------- POST /api/proposals/:id/answer
export async function answerProposal(ctx: Ctx, id: string, body: Record<string, unknown>) {
  idOr404(id);
  const f = new Fields();
  unknownFields(f, body, ['answer', 'changes', 'reason', 'source']);
  const answer = noteText(f, 'answer', body.answer, true);
  const ch = parseChanges(f, body.changes);
  const reason = noteText(f, 'reason', body.reason, false);
  const source = parseSource(f, body.source, false);
  f.done();
  const pageId = await pageOf(ctx, id);
  const gone = pageGone('You can withdraw this suggestion.');
  await dbCall(ctx, id, pageId, 'answer',
    'select nyx.answer_proposal($1, $2, $3, $4, $5::text[], $6, $7, $8, $9, $10::date, $11, $12) as r',
    [id, answer, ch.title, ch.one_line, ch.aliases, ch.body, ch.section, reason ?? null, source?.text ?? null, source?.date ?? null, source?.link ?? null, source?.clearLink ?? false], gone);
  // The database compares versions only. Checked after it, so who may answer is decided first; throwing takes the answer back.
  if (pageId && !(await pageIsCurrent(ctx, pageId))) throw new Conflict(pageId, gone);
  return mustLoad(ctx, id);
}

// ---------------------------------------------------------------- POST /api/proposals/:id/resubmit
export async function resubmitProposal(ctx: Ctx, id: string, body: Record<string, unknown>) {
  idOr404(id);
  const f = new Fields();
  unknownFields(f, body, ['reviewer_id', 'reason', 'source', 'changes']);
  const reviewerId = parseReviewerId(f, body.reviewer_id);
  const reason = noteText(f, 'reason', body.reason, false);
  const source = parseSource(f, body.source, false);
  const ch = parseChanges(f, body.changes);
  f.done();
  const old = await loadProposalRow(ctx, id);
  if (!old) throw notFound();
  if (old.proposer !== ctx.me) throw new ApiError(403, 'forbidden', 'Only the proposer can send this again.');
  if (!['changes_requested', 'expired', 'withdrawn'].includes(old.eff)) throw new ProposalConflict(id, 'already_decided');
  const cur = old.page_id ? (await ctx.c.query('select version from nyx.pages where id = $1', [old.page_id])).rows[0]?.version as number | undefined : undefined;
  const gone = pageGone('You can suggest the change on a page you can open.');
  // The version can still match on a page that is not current: a suggestion written after it was archived.
  if (old.page_id && (cur !== old.base_version || !(await pageIsCurrent(ctx, old.page_id)))) throw new Conflict(old.page_id, gone);
  let nid: string;
  try {
    // The asked person: the one named now, else the one asked before when that person can still decide, else the usual pick.
    let reviewer = reviewerId;
    if (!reviewer && old.reviewer_id && (await ctx.c.query('select nyx.can_decide_user($1, $2, $3, $4) as ok', [old.reviewer_id, old.place, old.team_id, old.page_id])).rows[0].ok) reviewer = old.reviewer_id;
    const picked = await pickReviewer(ctx.c, ctx.me, {
      pageId: old.page_id, place: old.place, teamId: old.team_id, base: old.page_id ? cur! : null, title: null, one_line: null, aliases: null, body: null, section: null,
      reason: '', source: '', sourceDate: old.source_date, reviewerId: reviewer,
    });
    // The database locks the original and writes the copy (so an original is sent again once), then closes a question that was waiting.
    nid = (await dbCall(ctx, id, old.page_id, 'proposal', 'select nyx.resubmit_proposal($1, $2, $3, $4, $5::text[], $6, $7, $8, $9, $10::date, $11, $12) as r',
      [id, picked, ch.title, ch.one_line, ch.aliases, ch.body, ch.section, reason ?? null, source?.text ?? null, source?.date ?? null, source?.link ?? null, source?.clearLink ?? false], gone)).r as string;
    await auditPropose(ctx.c, ctx.me, { pageId: old.page_id, place: old.place }, nid);
  } catch (e) {
    if (e instanceof ReviewerNotAllowed) { const g = new Fields(); g.add('reviewer_id', 'not_allowed', 'That person cannot decide here.'); g.done(); }
    if (e instanceof ReviewerRequired) { const g = new Fields(); g.add('reviewer_id', 'required', 'Name someone who can decide here.'); g.done(); }
    throw e;
  }
  return { proposal: await mustLoad(ctx, nid) };
}

// ---------------------------------------------------------------- PUT /api/proposals/:id/reviewer
export async function handOn(ctx: Ctx, id: string, body: Record<string, unknown>) {
  idOr404(id);
  const f = new Fields();
  unknownFields(f, body, ['reviewer_id']);
  if (body.reviewer_id === undefined || body.reviewer_id === null) f.add('reviewer_id', 'required', 'reviewer_id is required.');
  const rid = parseReviewerId(f, body.reviewer_id);
  f.done();
  await dbCall(ctx, id, await pageOf(ctx, id), 'reviewer_id', 'select nyx.hand_on_proposal($1, $2) as r', [id, rid]);
  return mustLoad(ctx, id);
}

// ---------------------------------------------------------------- POST /api/proposals/:id/withdraw
export async function withdrawProposal(ctx: Ctx, id: string, body: Record<string, unknown>) {
  idOr404(id);
  const f = new Fields();
  unknownFields(f, body, []);
  f.done();
  await dbCall(ctx, id, await pageOf(ctx, id), 'proposal', 'select nyx.withdraw_proposal($1) as r', [id]);
  return mustLoad(ctx, id);
}
