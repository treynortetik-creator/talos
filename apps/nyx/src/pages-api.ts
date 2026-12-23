import { ApiError, COMPANY_TEAM, DATE_RE, Fields, UUID_RE, notFound } from './http.ts';
import { PAGE_FROM, loadPage, pageRow, type Ctx } from './shape.ts';
import { DAY_MS, PURGE_DAYS } from './purge.ts';
import { restoreDeleted } from './restore.ts';
import { isoZ, validDate } from './time.ts';

export const LIMITS = { title: 200, one_line: 500, body: 200_000, alias: 100, aliases: 20, source_text: 500 };

const isStr = (v: unknown): v is string => typeof v === 'string';
const hasNul = (v: string) => v.includes('\u0000');
export function singleLine(f: Fields, name: string, v: unknown, max: number, required: boolean): string | undefined {
  if (v === undefined) { if (required) f.add(name, 'required', `${name} is required.`); return undefined; }
  if (!isStr(v) || (required && !v.trim())) { f.add(name, 'required', `${name} is required.`); return undefined; }
  if (hasNul(v)) { f.add(name, 'bad_format', `${name} cannot contain a NUL character.`); return undefined; }
  if (/[\r\n]/.test(v)) { f.add(name, 'bad_format', `${name} must be on one line.`); return undefined; }
  if (v.length > max) { f.add(name, 'too_long', `${name} is too long (at most ${max}).`); return undefined; }
  return v;
}
export function bodyText(f: Fields, v: unknown, required: boolean): string | undefined {
  if (v === undefined) { if (required) f.add('body', 'required', 'body is required.'); return undefined; }
  if (!isStr(v)) { f.add('body', 'bad_format', 'body must be text.'); return undefined; }
  if (hasNul(v)) { f.add('body', 'bad_format', 'body cannot contain a NUL character.'); return undefined; }
  if (v.length > LIMITS.body) { f.add('body', 'too_long', `body is too long (at most ${LIMITS.body}).`); return undefined; }
  return v;
}
export function aliasList(f: Fields, v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => !isStr(x))) { f.add('aliases', 'bad_format', 'aliases must be a list of text.'); return undefined; }
  if (v.length > LIMITS.aliases || v.some((x: string) => x.length > LIMITS.alias)) { f.add('aliases', 'too_long', `At most ${LIMITS.aliases} aliases of ${LIMITS.alias} characters.`); return undefined; }
  if (v.some((x: string) => hasNul(x) || /[\r\n]/.test(x) || !x.trim())) { f.add('aliases', 'bad_format', 'Aliases are plain words on one line.'); return undefined; }
  return v as string[];
}
/** An https address on one line: lowercase scheme, a host with no user name, no spaces, control characters, backslashes or direction marks, at most 2,000 characters. The raw text is tested, not what the URL parser makes of it. */
const LINK_RE = /^https:\/\/[^\s\u0000-\u001f\u007f\\@/?#‪-‮⁦-⁩]+(?:[/?#][^\s\u0000-\u001f\u007f\\‪-‮⁦-⁩]*)?$/;
export const httpsOnly = (s: string) => { try { const u = new URL(s); return u.protocol === 'https:' && u.hostname !== '' && s.length <= 2000 && LINK_RE.test(s); } catch { return false; } };
interface Src { text: string; link: string | null; date: string | null }
function sourceObj(f: Fields, v: unknown): Src | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) { f.add('source', 'bad_format', 'source must be an object or null.'); return undefined; }
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['text', 'link', 'date'].includes(k)) f.add(`source.${k}`, 'unknown_field', `Unknown field source.${k}.`);
  let text = '';
  if (!isStr(o.text) || !o.text.trim()) f.add('source.text', 'required', 'source.text is required.');
  else if (hasNul(o.text)) f.add('source.text', 'bad_format', 'source.text cannot contain a NUL character.');
  else if (o.text.length > LIMITS.source_text) f.add('source.text', 'too_long', `source.text is too long (at most ${LIMITS.source_text}).`);
  else text = o.text;
  let link: string | null = null;
  if (o.link !== undefined && o.link !== null) {
    if (!isStr(o.link) || !httpsOnly(o.link)) f.add('source.link', 'bad_format', 'source.link must be an https address.'); else link = o.link;
  }
  let date: string | null = null;
  if (o.date !== undefined && o.date !== null) {
    if (!validDate(o.date)) f.add('source.date', 'bad_format', 'source.date must look like 2026-11-18.'); else date = o.date;
  }
  return { text, link, date };
}
export function unknownFields(f: Fields, body: Record<string, unknown>, allowed: string[]) {
  for (const k of Object.keys(body)) if (!allowed.includes(k)) f.add(k, 'unknown_field', `Unknown field ${k}.`);
}
function baseVersion(f: Fields, v: unknown): number {
  if (v === undefined) { f.add('base_version', 'required', 'base_version is required.'); return 0; }
  if (!Number.isInteger(v) || (v as number) < 1) { f.add('base_version', 'bad_format', 'base_version must be a whole number.'); return 0; }
  return v as number;
}

/** A version_conflict answer is built from a fresh read, outside the failed transaction. */
export class Conflict extends Error {
  pageId: string;
  /** What to answer when the page turns out not to be there for the caller at all (default: a plain "Not found."). */
  gone: ApiError | null;
  constructor(pageId: string, gone: ApiError | null = null) { super('version conflict'); this.pageId = pageId; this.gone = gone; }
}

const idOr404 = (id: string) => { if (!UUID_RE.test(id)) throw notFound(); return id; };

export async function getPage(ctx: Ctx, id: string) {
  const p = await loadPage(ctx, idOr404(id));
  if (!p) throw notFound();
  return p;
}

const stamp = async (ctx: Ctx) => isoZ((await ctx.c.query('select now() as t')).rows[0].t);

export async function putPage(ctx: Ctx, id: string, body: Record<string, unknown>) {
  const f = new Fields();
  unknownFields(f, body, ['base_version', 'title', 'one_line', 'aliases', 'body', 'source', 'review_by']);
  const base = baseVersion(f, body.base_version);
  const title = body.title === undefined ? undefined : singleLine(f, 'title', body.title, LIMITS.title, true);
  const one = body.one_line === undefined ? undefined : singleLine(f, 'one_line', body.one_line, LIMITS.one_line, false);
  const text = bodyText(f, body.body, false);
  const aliases = aliasList(f, body.aliases);
  const source = sourceObj(f, body.source);
  let review: string | null | undefined;
  if (body.review_by !== undefined) {
    if (body.review_by === null) review = null;
    else if (!validDate(body.review_by)) f.add('review_by', 'bad_format', 'review_by must look like 2027-05-19.');
    else review = body.review_by;
  }
  f.done();
  idOr404(id);
  const cur = (await ctx.c.query(
    "select * from nyx.pages where id = $1 and status = 'current' and page_type = 'page'", [id])).rows[0]; // RLS: visible ones only
  if (!cur) throw notFound();
  if (cur.place !== 'mine') throw new ApiError(403, 'forbidden', 'Changes to a shared page go through a suggestion.');
  if (cur.version !== base) throw new Conflict(id);

  const sets: string[] = []; const args: unknown[] = [id, base];
  const set = (col: string, v: unknown, same: boolean) => { if (!same) { args.push(v); sets.push(`${col} = $${args.length}`); } };
  if (title !== undefined) set('title', title, title === cur.title);
  if (one !== undefined) set('one_line', one, one === cur.one_line);
  if (text !== undefined) set('body', text, text === cur.body);
  if (aliases !== undefined) set('aliases', aliases, JSON.stringify(aliases) === JSON.stringify(cur.aliases));
  if (review !== undefined) set('review_by', review, review === (cur.review_by ?? null));
  if (source !== undefined) {
    const s = source ?? { text: null, link: null, date: null };
    set('source', s.text, s.text === (cur.source ?? null));
    set('link', s.link, s.link === (cur.link ?? null));
    set('source_date', s.date, s.date === (cur.source_date ?? null));
  }
  if (sets.length) {
    args.push(ctx.today);
    const r = await ctx.c.query(`update nyx.pages set ${sets.join(', ')}, checked_date = $${args.length} where id = $1 and version = $2 returning id`, args);
    if (!r.rowCount) throw new Conflict(id);
  }
  return { page: await getPage(ctx, id), saved_at: await stamp(ctx) };
}

/** DELETE /api/pages/:id?base_version=n. Mine pages only; a repeat on a deleted page answers the same. */
export async function deletePage(ctx: Ctx, id: string, q: URLSearchParams) {
  const f = new Fields();
  const raw = q.get('base_version');
  let base = 0;
  if (q.getAll('base_version').length !== 1 || raw === null || !/^\d{1,9}$/.test(raw) || +raw < 1) f.add('base_version', 'bad_format', 'base_version must be a whole number.'); else base = +raw;
  f.done();
  idOr404(id);
  const answer = (at: Date) => ({ id, deleted_at: isoZ(at), gone_after: isoZ(new Date(at.getTime() + PURGE_DAYS * DAY_MS)) });
  const cur = (await ctx.c.query('select place, page_type, status, version, deleted_at from nyx.pages where id = $1', [id])).rows[0]; // RLS: visible ones only
  if (!cur || cur.page_type !== 'page') throw notFound();
  if (cur.place !== 'mine') throw new ApiError(403, 'not_yours', 'Only your own pages can be deleted here.');
  if (cur.deleted_at) return answer(cur.deleted_at);
  if (cur.status !== 'current') throw notFound(); // archived another way: not shown here, so nothing to delete
  if (cur.version !== base) throw new Conflict(id);
  const r = await ctx.c.query(
    "update nyx.pages set status = 'archived', deleted_at = now() where id = $1 and version = $2 and status = 'current' returning deleted_at", [id, base]);
  if (!r.rowCount) {
    // A second click at the same moment: the first one won while this one waited. It is a repeat, not a conflict.
    const now = (await ctx.c.query('select deleted_at from nyx.pages where id = $1', [id])).rows[0];
    if (now?.deleted_at) return answer(now.deleted_at);
    throw new Conflict(id);
  }
  await ctx.c.query("insert into nyx.audit_log (user_id, action, place, page_id, detail) values ($1, 'delete', 'mine', $2, '{}')", [ctx.me, id]);
  return answer(r.rows[0].deleted_at);
}

/** POST /api/pages/:id/restore: a deleted Mine page comes back as it was (see restoreDeleted). */
export async function restorePage(ctx: Ctx, id: string) {
  idOr404(id);
  const r = await restoreDeleted(ctx.c, ctx.me, id);
  if (r === 'not_found') throw notFound();
  if (r === 'not_deleted') throw new ApiError(409, 'not_deleted', 'That page is not deleted.');
  return { page: await getPage(ctx, id), restored_at: await stamp(ctx) };
}

export async function createPage(ctx: Ctx, body: Record<string, unknown>) {
  const f = new Fields();
  unknownFields(f, body, ['title', 'one_line', 'body', 'aliases', 'source']);
  const title = singleLine(f, 'title', body.title, LIMITS.title, true);
  const one = singleLine(f, 'one_line', body.one_line, LIMITS.one_line, true);
  const text = bodyText(f, body.body, true);
  const aliases = aliasList(f, body.aliases);
  const source = sourceObj(f, body.source);
  f.done();
  const r = await ctx.c.query(
    `insert into nyx.pages (place, owner_user, title, one_line, aliases, body, source, link, source_date, checked_date)
     values ('mine', $1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
    [ctx.me, title, one, aliases ?? [], text, source?.text ?? null, source?.link ?? null, source?.date ?? null, ctx.today]);
  const id = r.rows[0].id as string;
  await ctx.c.query("insert into nyx.audit_log (user_id, action, place, page_id, detail) values ($1, 'create', 'mine', $2, '{}')", [ctx.me, id]);
  return { page: await getPage(ctx, id), saved_at: await stamp(ctx) };
}

export async function checkPage(ctx: Ctx, id: string, body: Record<string, unknown>) {
  const f = new Fields();
  unknownFields(f, body, ['base_version']);
  const base = baseVersion(f, body.base_version);
  f.done();
  const p = await loadPage(ctx, idOr404(id));
  if (!p) throw notFound();
  if (!p.can.check) throw new ApiError(403, 'forbidden', 'Only the owner or a curator can mark this page as still right.');
  if (p.version !== base) throw new Conflict(id);
  try {
    await ctx.c.query('savepoint chk');
    await ctx.c.query('select nyx.check_page($1, $2, $3)', [id, base, ctx.today]);
  } catch (e) {
    const code = (e as { code?: string }).code;
    await ctx.c.query('rollback to savepoint chk');
    if (code === 'NX409') throw new Conflict(id);
    if (code === 'NX404') throw notFound();
    if (code === 'NX403') throw new ApiError(403, 'forbidden', 'Not allowed.');
    throw e;
  }
  return { page: await getPage(ctx, id), saved_at: await stamp(ctx) };
}

// ---------------------------------------------------------------- lists
const SORTS: Record<string, string> = {
  title: 'lower(p.title), p.id', '-title': 'lower(p.title) desc, p.id', updated: 'p.updated_at, p.id', '-updated': 'p.updated_at desc, p.id',
  review_by: 'p.review_by nulls last, p.id', '-review_by': 'p.review_by desc nulls last, p.id',
};
export const CURSOR_TTL_MS = 3_600_000;
export const MAX_OFFSET = 1_000_000;
export const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
export function dec(s: string): any {
  try { return JSON.parse(Buffer.from(s, 'base64url').toString('utf8')); } catch { return null; }
}

export function parseLimit(v: string | null, def: number, max: number): number {
  if (v === null) return def;
  if (!/^\d+$/.test(v) || +v < 1 || +v > max) throw new ApiError(400, 'bad_request', `limit must be 1 to ${max}.`);
  return +v;
}

export async function placePages(ctx: Ctx, placeId: string, q: URLSearchParams) {
  const { c } = ctx;
  let place: 'mine' | 'team' | 'company'; let teamId: string | null = null; let teamName: string | null = null; let role: string;
  if (placeId === 'mine') { place = 'mine'; role = 'owner'; }
  else if (placeId === COMPANY_TEAM) {
    place = 'company';
    role = (await c.query('select curator from nyx.team_members where team_id = $1 and user_id = $2', [COMPANY_TEAM, ctx.me])).rows[0]?.curator ? 'curator' : 'member';
  } else if (UUID_RE.test(placeId)) {
    const m = (await c.query(
      `select m.curator, t.name from nyx.team_members m join nyx.teams t on t.id = m.team_id where m.team_id = $1 and m.user_id = $2`, [placeId, ctx.me])).rows[0];
    if (!m) throw notFound();
    place = 'team'; teamId = placeId; teamName = m.name; role = m.curator ? 'curator' : 'member';
  } else throw notFound();

  const sortKey = q.get('sort') ?? 'title';
  if (!(sortKey in SORTS)) throw new ApiError(400, 'bad_request', 'Unknown sort.');
  const limit = parseLimit(q.get('limit'), 50, 100);
  const kind = q.get('kind') ?? 'page';
  if (kind !== 'page' && kind !== 'rule') throw new ApiError(400, 'bad_request', 'kind must be page or rule.');
  const review = q.get('review');
  if (review !== null && review !== 'due' && review !== 'late') throw new ApiError(400, 'bad_request', 'review must be due or late.');
  const owner = q.get('owner');
  if (owner !== null && owner !== 'me' && !UUID_RE.test(owner)) throw new ApiError(400, 'bad_request', 'owner must be me or a person id.');
  const qtext = q.get('q');
  const section = q.get('section');

  // The place, never briefs or archived pages. Rules are listed only with kind=rule, and there are none yet.
  const scope = ['p.status = \'current\'', "p.page_type = 'page'", 'p.place = $1', 'p.team_id is not distinct from $2'];
  const sargs: unknown[] = [place, teamId];
  if (place === 'mine') { sargs.push(ctx.me); scope.push(`p.owner_user = $${sargs.length}`); }
  const base = scope.join(' and ');
  const counts = (await c.query(
    `select count(*)::int as n_all, count(*) filter (where p.review_by <= ($${sargs.length + 1}::date + 7))::int as due,
            count(*) filter (where p.owner_user = $${sargs.length + 2})::int as yours
       from nyx.pages p where ${base}`, [...sargs, ctx.today, ctx.me])).rows[0];

  const f: string[] = []; const fargs = [...sargs];
  const add = (v: unknown) => { fargs.push(v); return `$${fargs.length}`; };
  if (kind === 'rule') f.push('false');
  if (qtext) f.push(`p.tsv @@ websearch_to_tsquery('english', ${add(qtext)})`);
  if (owner) f.push(`p.owner_user = ${add(owner === 'me' ? ctx.me : owner)}`);
  if (review === 'late') f.push(`p.review_by < ${add(ctx.today)}::date`);
  if (review === 'due') f.push(`p.review_by <= ${add(ctx.today)}::date + 7`);
  if (section) f.push(`p.section = ${add(section)}`);
  const where = [base, ...f].join(' and ');

  const qhash = enc([placeId, sortKey, kind, review, owner, qtext, section, limit]);
  let offset = 0;
  const cur = q.get('cursor');
  if (cur) {
    const d = dec(cur);
    if (!d || d.h !== qhash || typeof d.o !== 'number' || !Number.isSafeInteger(d.o) || d.o < 0 || d.o > MAX_OFFSET || typeof d.t !== 'number' || Date.now() - d.t > CURSOR_TTL_MS || d.t > Date.now() + 60_000) throw new ApiError(400, 'bad_request', 'That cursor is not valid.');
    offset = d.o;
  }
  const total = (await c.query(`select count(*)::int as n from nyx.pages p where ${where}`, fargs)).rows[0].n as number;
  const sections = (await c.query(
    `select p.section as name, count(*)::int as total from nyx.pages p where ${where} group by p.section order by (p.section is null), lower(p.section)`, fargs)).rows;
  const items = (await c.query(
    `select p.*, ou.display_name as owner_name, t.name as team_name ${PAGE_FROM.replace('from nyx.pages p', 'from nyx.pages p')}
      where ${where} order by ${SORTS[sortKey]} limit ${limit + 1} offset ${offset}`, fargs)).rows;
  const more = items.length > limit;
  return {
    place: place === 'mine' ? { kind: 'mine', id: 'mine', name: 'Mine' } : place === 'company' ? { kind: 'company', id: COMPANY_TEAM, name: ctx.companyName } : { kind: 'team', id: teamId, name: teamName },
    my_role: role, counts: { all: counts.n_all, review_due: counts.due, yours: counts.yours }, total,
    sections: sections.map((s) => ({ name: s.name, total: s.total })),
    items: items.slice(0, limit).map((r) => pageRow(ctx, r)),
    next_cursor: more ? enc({ h: qhash, o: offset + limit, t: Date.now() }) : null,
  };
}
void DATE_RE;
