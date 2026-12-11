import { ApiError, Fields, UUID_RE, notFound } from './http.ts';
import { Conflict, CURSOR_TTL_MS, dec, enc, getPage, parseLimit, unknownFields } from './pages-api.ts';
import { TOO_LARGE, lines, unifiedDiff } from './diff.ts';
import { person, type Ctx } from './shape.ts';
import { isoZ } from './time.ts';

/**
 * Page History: the list of a page's versions (and checks), one version against another, and bringing a version back.
 *
 * WHO MAY SEE: the page read rule, never a copy of it. Every route first reads the page itself as the caller (row-level security decides: a page of
 * someone else's Mine, a team the caller is not in, a deleted or archived page and a brief are all "no row", and that is 404). The versions are read
 * through their own policy (the same rule, for the place the page was in), and the checks through nyx.page_check_rows, which asks the page's read
 * rule again and returns ids and instants only.
 */

const MAX_N = 999_999_999;
const KINDS_WITH_FIELDS = ['title', 'one_line', 'aliases', 'section', 'source', 'review_by'] as const;
type Field = (typeof KINDS_WITH_FIELDS)[number] | 'body';

/** A page the caller can read, as a current page (not deleted, archived or a brief). Null is the 404. */
async function readablePage(ctx: Ctx, id: string): Promise<{ id: string; version: number; place: string; owner_user: string | null; team_id: string | null } | null> {
  if (!UUID_RE.test(id)) return null;
  return (await ctx.c.query(
    "select id, version, place, owner_user, team_id from nyx.pages where id = $1 and status = 'current' and page_type = 'page'", [id])).rows[0] ?? null;
}

const asVersionNumber = (s: string): number | null => (/^\d{1,9}$/.test(s) && +s >= 1 && +s <= MAX_N ? +s : null);

/** The source of a snapshot, as a page tells it (6.3): null when there is none. */
const sourceOf = (s: any) => (s.source != null || s.link != null || s.source_date != null ? { text: s.source ?? s.source_kind ?? '', link: s.link ?? null, date: s.source_date ?? null } : null);
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const valueOf = (s: any, f: Field): unknown => (f === 'source' ? sourceOf(s) : f === 'section' || f === 'review_by' ? s[f] ?? null : s[f]);

export interface WhatChanged { fields: string[]; added_lines: number; removed_lines: number; large: boolean }
/** What differs between a version and the one before it (none before: the first version, which changed nothing but wrote its lines). */
export function whatChanged(before: any | null, after: any): WhatChanged {
  if (!before) return { fields: [], added_lines: lines(after.body ?? '').length, removed_lines: 0, large: false };
  const fields: string[] = [];
  for (const f of KINDS_WITH_FIELDS) if (!same(valueOf(before, f), valueOf(after, f))) fields.push(f);
  let added = 0; let removed = 0; let large = false;
  if ((before.body ?? '') !== (after.body ?? '')) {
    fields.push('body');
    const d = unifiedDiff(before.body ?? '', after.body ?? '', 'a', 'b');
    added = d.added_lines; removed = d.removed_lines; large = d.text === TOO_LARGE;
  }
  return { fields, added_lines: added, removed_lines: removed, large };
}

const WORDS: Record<string, string> = { title: 'the title', one_line: 'the one line', aliases: 'the other names', section: 'the section', source: 'the source', review_by: 'the review date' };
const joined = (a: string[]) => (a.length <= 1 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);
const lineWord = (n: number) => `${n} ${n === 1 ? 'line' : 'lines'}`;

/**
 * The words of a row: plain text the core builds from kinds, field names and counts, never from the page's own text (so nothing a person wrote can
 * come back in it): "Changed the title and 2 lines of the body".
 */
export function summaryOf(kind: string, o: { w: WhatChanged; from: number | null; deleted: boolean }): string {
  if (kind === 'create') return 'Wrote the first version';
  if (kind === 'import') return 'Saved the first version from an import';
  if (kind === 'restore') return 'Brought the page back from Deleted';
  if (kind === 'bring_back') return `Brought back version ${o.from}`;
  if (o.deleted) return 'Deleted the page';
  const parts = o.w.fields.filter((f) => f !== 'body').map((f) => WORDS[f]);
  if (o.w.fields.includes('body')) {
    const n = Math.max(o.w.added_lines, o.w.removed_lines);
    parts.push(o.w.large || n === 0 ? 'the body' : `${lineWord(n)} of the body`);
  }
  return parts.length ? `Changed ${joined(parts)}` : 'Saved a new version';
}

const personOf = (ctx: Ctx, names: Map<string, string>, id: string | null) => (id ? person(ctx, id, names.get(id) ?? null) : null);

// ---------------------------------------------------------------- GET /api/pages/:id/versions
const badCursor = () => new ApiError(400, 'bad_request', 'That cursor is not valid.');

/** The place of a row in the list: a version is 2 * version, a check made on it 2 * version + 1 (so it sits above it), and checks of one version by their own id. */
interface Mark { pos: number; id: number }

export async function listVersions(ctx: Ctx, id: string, qs: URLSearchParams) {
  const { c } = ctx;
  const page = await readablePage(ctx, id);
  if (!page) throw notFound();
  for (const k of qs.keys()) if (k !== 'limit' && k !== 'cursor') throw new ApiError(400, 'bad_request', `Unknown parameter ${k}.`);
  if (qs.getAll('limit').length > 1 || qs.getAll('cursor').length > 1) throw new ApiError(400, 'bad_request', 'Give each parameter once.');
  const limit = parseLimit(qs.get('limit'), 25, 100);
  // The cursor is tied to this page (its id is inside), and runs out after an hour. Anything else is 400.
  let after: Mark | null = null;
  const cur = qs.get('cursor');
  if (cur !== null) {
    const d = cur ? dec(cur) : null;
    const now = Date.now();
    if (!d || typeof d !== 'object' || d.p !== id || !Number.isSafeInteger(d.k) || d.k < 0 || d.k > 2 * MAX_N + 1 || !Number.isSafeInteger(d.i) || d.i < 0
      || typeof d.t !== 'number' || now - d.t > CURSOR_TTL_MS || d.t > now + 60_000) throw badCursor();
    after = { pos: d.k, id: d.i };
  }

  const vrows = (await c.query(
    `select version, at, editor, kind, via, brought_back_from, suggested_by, approved_by, self_approved
       from nyx.page_versions where page_id = $1 and ($2::int is null or 2 * version < $2) order by version desc limit $3`,
    [id, after?.pos ?? null, limit + 1])).rows;
  const crows = (await c.query('select id, at, by_user, version from nyx.page_check_rows($1, $2, $3, $4)', [id, after?.pos ?? null, after?.id ?? null, limit + 1])).rows;
  const totals = (await c.query(
    'select (select count(*)::int from nyx.page_versions where page_id = $1) + nyx.page_check_count($1) as n', [id])).rows[0].n as number;

  type Item = { pos: number; id: number; v?: any; ck?: any };
  const all: Item[] = [
    ...vrows.map((v) => ({ pos: 2 * v.version, id: 0, v })),
    ...crows.map((k) => ({ pos: 2 * k.version + 1, id: Number(k.id), ck: k })),
  ].sort((a, b) => b.pos - a.pos || b.id - a.id);
  const shown = all.slice(0, limit);
  const more = all.length > limit;
  const last = shown[shown.length - 1];

  // The snapshots a row needs: its own and the version before it (to say what changed), and the version it brought back (for its day).
  const want = new Set<number>();
  for (const it of shown) if (it.v) { want.add(it.v.version); if (it.v.version > 1) want.add(it.v.version - 1); if (it.v.brought_back_from) want.add(it.v.brought_back_from); }
  const snaps = new Map<number, { at: Date; snapshot: any }>(
    (await c.query('select version, at, snapshot from nyx.page_versions where page_id = $1 and version = any($2::int[])', [id, [...want]])).rows
      .map((r) => [r.version, { at: r.at, snapshot: r.snapshot }]));
  const ids = new Set<string>();
  if (page.owner_user) ids.add(page.owner_user);
  for (const it of shown) {
    if (it.v) for (const x of [it.v.editor, it.v.suggested_by, it.v.approved_by]) if (x) ids.add(x);
    if (it.ck) ids.add(it.ck.by_user);
  }
  const names = new Map<string, string>((await c.query('select id, display_name from nyx.users where id = any($1::uuid[])', [[...ids]])).rows.map((r) => [r.id, r.display_name]));

  const items = shown.map((it) => {
    if (it.ck) {
      return {
        kind: 'check', version: null, at: isoZ(it.ck.at), by: personOf(ctx, names, it.ck.by_user), via: 'web', summary: 'Checked, no changes',
        what_changed: null, suggested_by: null, approved_by: null, self_approved: false, brought_back_from: null,
      };
    }
    const v = it.v;
    const snap = snaps.get(v.version)?.snapshot ?? {};
    const w = whatChanged(v.version > 1 ? snaps.get(v.version - 1)?.snapshot ?? null : null, snap);
    const prev = v.version > 1 ? snaps.get(v.version - 1)?.snapshot : null;
    const deleted = snap.status === 'archived' && prev?.status !== 'archived';
    const from = v.brought_back_from ? snaps.get(v.brought_back_from) : null;
    return {
      kind: v.kind, version: v.version, at: isoZ(v.at), by: personOf(ctx, names, v.editor ?? page.owner_user), via: v.via ?? null,
      summary: summaryOf(v.kind, { w, from: v.brought_back_from, deleted }),
      what_changed: { fields: w.fields, added_lines: w.added_lines, removed_lines: w.removed_lines },
      suggested_by: personOf(ctx, names, v.suggested_by), approved_by: personOf(ctx, names, v.approved_by), self_approved: v.self_approved,
      brought_back_from: v.brought_back_from && from ? { version: v.brought_back_from, at: isoZ(from.at) } : null,
    };
  });
  return {
    current_version: page.version, total: totals, items,
    next_cursor: more && last ? enc({ p: id, k: last.pos, i: last.id, t: Date.now() }) : null,
  };
}

// ---------------------------------------------------------------- GET /api/pages/:id/versions/:n?compare=m
async function snapshotOf(ctx: Ctx, id: string, n: number) {
  return (await ctx.c.query('select at, editor, snapshot from nyx.page_versions where page_id = $1 and version = $2', [id, n])).rows[0] as
    { at: Date; editor: string | null; snapshot: any } | undefined;
}

export async function getVersion(ctx: Ctx, id: string, nRaw: string, qs: URLSearchParams) {
  const page = await readablePage(ctx, id);
  if (!page) throw notFound();
  for (const k of qs.keys()) if (k !== 'compare') throw new ApiError(400, 'bad_request', `Unknown parameter ${k}.`);
  if (qs.getAll('compare').length > 1) throw new ApiError(400, 'bad_request', 'Give compare once.');
  const n = asVersionNumber(nRaw);
  if (n === null) throw notFound();
  const cmpRaw = qs.get('compare');
  const m = cmpRaw === null ? page.version : asVersionNumber(cmpRaw);
  if (m === null) throw notFound();
  const a = await snapshotOf(ctx, id, n);
  const b = m === n ? a : await snapshotOf(ctx, id, m);
  if (!a || !b) throw notFound();
  const s = a.snapshot; const t = b.snapshot;
  const nm = new Map<string, string>(
    (await ctx.c.query('select id, display_name from nyx.users where id = any($1::uuid[])', [[a.editor ?? page.owner_user].filter(Boolean)])).rows.map((r) => [r.id, r.display_name]));
  const fields: { field: string; before: unknown; after: unknown }[] = [];
  for (const f of KINDS_WITH_FIELDS) if (!same(valueOf(s, f), valueOf(t, f))) fields.push({ field: f, before: valueOf(s, f) ?? null, after: valueOf(t, f) ?? null });
  return {
    version: {
      version: n, at: isoZ(a.at), by: personOf(ctx, nm, a.editor ?? page.owner_user), title: s.title, one_line: s.one_line, body: s.body, aliases: s.aliases,
      source: sourceOf(s), review_by: s.review_by ?? null, checked_date: s.checked_date ?? null,
    },
    diff: { fields, body: unifiedDiff(s.body ?? '', t.body ?? '', `version ${n}`, m === page.version && cmpRaw === null ? 'the page now' : `version ${m}`) },
  };
}

// ---------------------------------------------------------------- POST /api/pages/:id/versions/:n/bring-back
export async function bringBack(ctx: Ctx, id: string, nRaw: string, body: Record<string, unknown>) {
  const page = await readablePage(ctx, id);
  if (!page) throw notFound();
  // who may: a page of mine is its owner's (the read rule leaves nobody else); a shared page's owner or a curator. Anyone else who can read it: 403.
  const can = page.place === 'mine'
    ? page.owner_user === ctx.me
    : (await ctx.c.query('select pg_catalog.cardinality(nyx.decide_roles($1, $2, $3)) > 0 as ok', [page.place, page.team_id, id])).rows[0].ok as boolean;
  if (!can) throw new ApiError(403, 'not_yours', 'Only the owner or a curator can bring a version back.');
  const n = asVersionNumber(nRaw);
  if (n === null) throw notFound();
  if (!(await snapshotOf(ctx, id, n))) throw notFound();
  const f = new Fields();
  unknownFields(f, body, ['base_version']);
  if (body.base_version === undefined) f.add('base_version', 'required', 'base_version is required.');
  else if (!Number.isInteger(body.base_version) || (body.base_version as number) < 1 || (body.base_version as number) > 2_147_483_647) f.add('base_version', 'bad_format', 'base_version must be a whole number.');
  f.done();
  const base = body.base_version as number;
  await ctx.c.query('savepoint bb');
  try {
    await ctx.c.query('select nyx.bring_back_version($1, $2, $3, $4::date)', [id, n, base, ctx.today]);
  } catch (e) {
    await ctx.c.query('rollback to savepoint bb');
    const x = e as { code?: string; hint?: string };
    if (x.code === 'NX404') throw notFound();
    if (x.code === 'NX403') throw new ApiError(403, 'not_yours', 'Only the owner or a curator can bring a version back.');
    if (x.code === 'NX409') throw new Conflict(id);
    if (x.code === 'NX422') {
      const g = new Fields();
      if (x.hint === 'same') g.add('version', 'not_allowed', 'That version says what the page says now.'); else g.add('version', 'bad_format', 'That version is the page now.');
      g.done();
    }
    throw e;
  }
  const saved = (await ctx.c.query('select now() as t')).rows[0].t;
  return { page: await getPage(ctx, id), saved_at: isoZ(saved) };
}
