import { ApiError, UUID_RE, notFound } from './http.ts';
import { briefObject, briefSettings } from './home.ts';
import { CURSOR_TTL_MS, MAX_OFFSET, dec, enc, parseLimit } from './pages-api.ts';
import type { Ctx } from './shape.ts';
import { isoZ, localDay, validDate } from './time.ts';

/** GET /api/briefs: past mornings, newest first. Reading the list never marks anything opened. */
export async function listBriefs(ctx: Ctx, qs: URLSearchParams) {
  for (const k of qs.keys()) if (!['date', 'limit', 'cursor'].includes(k)) throw new ApiError(400, 'bad_request', `Unknown parameter ${k}.`);
  const date = qs.get('date');
  if (date !== null && !validDate(date)) throw new ApiError(400, 'bad_request', 'date must look like 2026-11-23.');
  const limit = parseLimit(qs.get('limit'), 50, 100);
  const qhash = enc([date, limit]);
  let offset = 0;
  const cur = qs.get('cursor');
  if (cur) {
    const d = dec(cur);
    if (!d || d.h !== qhash || !Number.isSafeInteger(d.o) || d.o < 0 || d.o > MAX_OFFSET || typeof d.t !== 'number' || Date.now() - d.t > CURSOR_TTL_MS || d.t > Date.now() + 60_000) throw new ApiError(400, 'bad_request', 'That cursor is not valid.');
    offset = d.o;
  }
  // RLS keeps other people's pages out; a brief is a Mine page.
  const rows = (await ctx.c.query(
    `select id, title, created_at, brief_state, opened_at from nyx.pages
      where page_type = 'brief' and status = 'current' and ($1::date is null or (created_at at time zone $2)::date = $1::date)
      order by created_at desc, id limit ${limit + 1} offset ${offset}`, [date, ctx.zone])).rows;
  return {
    items: rows.slice(0, limit).map((r) => ({
      id: r.id, date: localDay(new Date(r.created_at).getTime(), ctx.zone).date, state: r.brief_state, title: r.title,
      arrived_at: isoZ(r.created_at), opened_at: r.opened_at ? isoZ(r.opened_at) : null,
    })),
    next_cursor: rows.length > limit ? enc({ h: qhash, o: offset + limit, t: Date.now() }) : null,
  };
}

/** GET /api/briefs/:id: the one read with a side effect. The owner's first read stamps opened_at; later reads return the same time. */
export async function getBrief(ctx: Ctx, id: string) {
  if (!UUID_RE.test(id)) throw notFound();
  const found = (await ctx.c.query("select id from nyx.pages where id = $1 and page_type = 'brief' and status = 'current'", [id])).rows[0];
  if (!found) throw notFound();
  await ctx.c.query('select nyx.mark_brief_opened($1)', [id]);
  const row = (await ctx.c.query(
    "select id, title, body, created_at, brief_state, brief_missing, opened_at from nyx.pages where id = $1 and page_type = 'brief' and status = 'current'", [id])).rows[0];
  return briefObject(ctx, await briefSettings(ctx), row, ctx.today);
}
