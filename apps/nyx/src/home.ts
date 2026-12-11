import { ApiError, COMPANY_TEAM, Fields } from './http.ts';
import { PAGE_FROM, capital, oneLine, pageRow, person, placeRef, type Ctx } from './shape.ts';
import { unknownFields } from './pages-api.ts';
import { IS_WAITING, PROPOSAL_SELECT, proposalRow, selectProposals } from './proposals-api.ts';
import { isKnownZone, isoZ, localDay, zonedToUtc } from './time.ts';

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

export async function briefSettings(ctx: Ctx) {
  const r = (await ctx.c.query('select brief_enabled, brief_time, brief_workdays from nyx.user_settings where user_id = $1', [ctx.me])).rows[0];
  return { enabled: r?.brief_enabled ?? false, time: r?.brief_time ?? '07:30', workdays: (r?.brief_workdays ?? ['mon', 'tue', 'wed', 'thu', 'fri']) as string[] };
}

export async function reviewsWaiting(ctx: Ctx): Promise<number> {
  return (await ctx.c.query(`select count(*)::int as n from (${PROPOSAL_SELECT}) q where ${IS_WAITING}`, [ctx.me])).rows[0].n;
}

export async function me(ctx: Ctx) {
  const { c } = ctx;
  const teams = (await c.query(
    `select t.id, t.name, m.curator from nyx.team_members m join nyx.teams t on t.id = m.team_id
      where m.user_id = $1 and t.id <> $2 order by lower(t.name)`, [ctx.me, COMPANY_TEAM])).rows;
  const co = (await c.query('select curator from nyx.team_members where team_id = $1 and user_id = $2', [COMPANY_TEAM, ctx.me])).rows[0];
  return {
    id: ctx.publicId, display_name: ctx.name, time_zone: ctx.tz, time_zone_set: ctx.tz !== null,
    company: { id: COMPANY_TEAM, name: ctx.companyName }, company_role: co?.curator ? 'curator' : 'member',
    teams: teams.map((t) => ({ id: t.id, name: t.name, role: t.curator ? 'curator' : 'member' })),
    reviews_waiting: await reviewsWaiting(ctx),
    settings: { brief: await briefSettings(ctx) },
  };
}

// ---------------------------------------------------------------- settings
export async function getSettings(ctx: Ctx) {
  const { c } = ctx;
  const teams = (await c.query(
    `select t.id, t.name, m.curator from nyx.team_members m join nyx.teams t on t.id = m.team_id
      where m.user_id = $1 and t.id <> $2 order by lower(t.name)`, [ctx.me, COMPANY_TEAM])).rows;
  const co = (await c.query('select curator from nyx.team_members where team_id = $1 and user_id = $2', [COMPANY_TEAM, ctx.me])).rows[0];
  const lastRow = (await c.query(
    `select created_at, brief_state, brief_missing from nyx.pages where owner_user = $1 and page_type = 'brief' order by created_at desc limit 1`, [ctx.me])).rows[0];
  const bs = await briefSettings(ctx);
  let last: unknown = null; let sources: unknown[] = [];
  if (lastRow) {
    const day = localDay(new Date(lastRow.created_at).getTime(), ctx.zone);
    const missing = lastRow.brief_missing as string[];
    last = {
      date: day.date, due_at: DAYS.includes(day.weekday) && bs.workdays.includes(day.weekday) ? isoZ(zonedToUtc(day.date, bs.time, ctx.zone)) : null,
      arrived_at: isoZ(lastRow.created_at), state: lastRow.brief_state,
      problem: missing.length ? `${missing.map(capital).join(', ')}: signed out` : null,
    };
    sources = missing.map((k) => ({ kind: k, name: capital(k), state: 'signed_out', since: isoZ(lastRow.created_at) }));
  }
  const days = Number((await c.query("select value from nyx.config where key = 'backup_days'")).rows[0]?.value ?? 35);
  return {
    time_zone: ctx.tz, time_zone_set: ctx.tz !== null,
    places: [
      { place: placeRef(ctx, 'mine', null, null), role: 'owner' },
      ...teams.map((t) => ({ place: { kind: 'team', id: t.id, name: t.name }, role: t.curator ? 'curator' : 'member' })),
      { place: placeRef(ctx, 'company', null, null), role: co?.curator ? 'curator' : 'member' },
    ],
    brief: { ...bs, last }, sources, backups: { gone_within_days: days },
  };
}

export async function putSettings(ctx: Ctx, body: Record<string, unknown>) {
  const f = new Fields();
  unknownFields(f, body, ['time_zone', 'brief']);
  let tz: string | undefined;
  if (body.time_zone !== undefined) {
    if (!isKnownZone(body.time_zone)) f.add('time_zone', 'bad_format', 'time_zone must be a known IANA name such as America/Chicago.'); else tz = body.time_zone;
  }
  const b = body.brief; const upd: Record<string, unknown> = {};
  if (b !== undefined) {
    if (typeof b !== 'object' || b === null || Array.isArray(b)) f.add('brief', 'bad_format', 'brief must be an object.');
    else {
      const o = b as Record<string, unknown>;
      for (const k of Object.keys(o)) if (!['enabled', 'time', 'workdays'].includes(k)) f.add(`brief.${k}`, 'unknown_field', `Unknown field brief.${k}.`);
      if (o.enabled !== undefined) { if (typeof o.enabled !== 'boolean') f.add('brief.enabled', 'bad_format', 'enabled must be true or false.'); else upd.brief_enabled = o.enabled; }
      if (o.time !== undefined) { if (typeof o.time !== 'string' || !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(o.time)) f.add('brief.time', 'bad_format', 'time must look like 07:30.'); else upd.brief_time = o.time; }
      if (o.workdays !== undefined) {
        const w = o.workdays;
        if (!Array.isArray(w) || !w.length || w.some((d) => !DAYS.includes(d as string)) || new Set(w).size !== w.length) f.add('brief.workdays', 'bad_format', 'workdays is a non-empty list drawn from mon to sun.');
        else upd.brief_workdays = DAYS.filter((d) => w.includes(d));
      }
    }
  }
  f.done();
  if (tz !== undefined) await ctx.c.query('select nyx.set_my_time_zone($1)', [tz]);
  const keys = Object.keys(upd);
  if (keys.length) {
    const cols = keys.join(', '); const ph = keys.map((_, i) => `$${i + 2}`).join(', ');
    await ctx.c.query(
      `insert into nyx.user_settings (user_id, ${cols}) values ($1, ${ph})
       on conflict (user_id) do update set ${keys.map((k) => `${k} = excluded.${k}`).join(', ')}`, [ctx.me, ...keys.map((k) => upd[k])]);
  }
  // Re-read the zone: it may just have changed.
  const row = (await ctx.c.query('select nyx.my_time_zone() as tz')).rows[0];
  const next = { ...ctx, tz: row.tz as string | null, zone: (row.tz as string | null) ?? 'UTC' };
  return getSettings(next);
}

// ---------------------------------------------------------------- start
/** OpenItem (6.7), from an open_items row. */
export const openItem = (i: any) => ({
  id: i.id, text: i.text, due: i.due_date ?? null, source: i.source_kind ? { kind: i.source_kind, link: i.link ?? null } : null,
  done: i.done_at !== null, done_at: i.done_at ? isoZ(i.done_at) : null,
});

/** A Brief (6.7) from a brief page row. Used by /api/start and /api/briefs, so the two cannot drift. */
export function briefObject(ctx: Ctx, bs: Awaited<ReturnType<typeof briefSettings>>, row: any, todayDate: string) {
  const day = localDay(new Date(row.created_at).getTime(), ctx.zone);
  const due = bs.workdays.includes(day.weekday) ? zonedToUtc(day.date, bs.time, ctx.zone) : null;
  return {
    id: row.id, date: day.date, is_today: day.date === todayDate, state: row.brief_state, title: row.title,
    due_at: due ? isoZ(due) : null, arrived_at: isoZ(row.created_at), opened_at: row.opened_at ? isoZ(row.opened_at) : null, run: null,
    sources: (row.brief_missing as string[]).map((k) => ({ kind: k, name: capital(k), state: 'missing', read_up_to: null, note: null })),
    parts: { needs_you: [], today: [], changed: [], due_48h: [] }, body: row.body,
  };
}

async function briefInfo(ctx: Ctx) {
  const bs = await briefSettings(ctx);
  const rows = (await ctx.c.query(
    `select id, title, body, created_at, brief_state, brief_missing, opened_at from nyx.pages
      where owner_user = $1 and page_type = 'brief' order by created_at desc limit 1`, [ctx.me])).rows;
  const latest = rows[0];
  const has = latest !== undefined;
  const nowMs = Date.now();
  const today = localDay(nowMs, ctx.zone);
  let status: string; let dueAt: Date | null = null;
  const arrivedToday = has && localDay(new Date(latest.created_at).getTime(), ctx.zone).date === today.date;
  // Precedence: arrived, none_yet, paused, not_a_workday, due / not_yet. "enabled" is "has a scheduled morning run":
  // when it is false the brief is never "due" (an ask-only person), but a brief they made today still shows as arrived.
  const workday = bs.workdays.includes(today.weekday);
  if (workday && bs.enabled) dueAt = zonedToUtc(today.date, bs.time, ctx.zone);
  if (arrivedToday) status = 'arrived';
  else if (!has) status = 'none_yet';
  else if (!bs.enabled) status = 'paused';
  else if (!workday) status = 'not_a_workday';
  else status = nowMs >= dueAt!.getTime() ? 'due' : 'not_yet';
  if (status === 'none_yet') dueAt = null;
  const brief_due = { status, date: today.date, due_at: dueAt ? isoZ(dueAt) : null, time: bs.time, time_zone: ctx.tz, workdays: bs.workdays, enabled: bs.enabled, has_had_brief: has };
  const latest_brief = has ? briefObject(ctx, bs, latest, today.date) : null;
  return { brief_due, latest_brief };
}

export async function start(ctx: Ctx) {
  const { c } = ctx;
  const { brief_due, latest_brief } = await briefInfo(ctx);
  const setup = (await c.query('select answers, done from nyx.setup where user_id = $1', [ctx.me])).rows[0];
  const setupState = setup?.done ? 'done' : setup && Object.keys(setup.answers ?? {}).length ? 'in_progress' : 'not_started';
  const items = (await c.query(
    `select id, text, due_date, source_kind, link, done_at from nyx.open_items where owner_user = $1
      order by (done_at is not null), coalesce(done_at, created_at) desc limit 20`, [ctx.me])).rows;
  const totalOpen = (await c.query('select count(*)::int as n from nyx.open_items where owner_user = $1 and done_at is null', [ctx.me])).rows[0].n;
  const waitingTotal = await reviewsWaiting(ctx);
  const waiting = await selectProposals(ctx, IS_WAITING, [], 'order by q.created_at limit 5');
  const mine = await selectProposals(ctx, 'q.proposer = $1', [], 'order by q.created_at desc limit 10');
  const recent = (await c.query(
    `select p.*, ou.display_name as owner_name, t.name as team_name ${PAGE_FROM}
      where p.place = 'mine' and p.owner_user = $1 and p.status = 'current' and p.page_type = 'page' order by p.updated_at desc, p.id limit 10`, [ctx.me])).rows;
  const expiredQ = `p.owner_user = $1 and p.status = 'current' and p.page_type = 'page' and p.review_by < $2::date`;
  const expiredTotal = (await c.query(`select count(*)::int as n from nyx.pages p where ${expiredQ}`, [ctx.me, ctx.today])).rows[0].n;
  const expired = (await c.query(
    `select p.*, ou.display_name as owner_name, t.name as team_name ${PAGE_FROM} where ${expiredQ} order by p.review_by, p.id limit 20`, [ctx.me, ctx.today])).rows;
  const reading = (await c.query(
    `select t.id, t.name, (select count(*)::int from nyx.pages p where p.place = 'team' and p.team_id = t.id and p.status = 'current' and p.page_type = 'page') as n
       from nyx.teams t where t.id <> $1 order by lower(t.name)`, [COMPANY_TEAM])).rows;
  const coCount = (await c.query("select count(*)::int as n from nyx.pages where place = 'company' and status = 'current' and page_type = 'page'")).rows[0].n;
  // How many pages Mine holds (current, not briefs), the way recent_pages picks them: an import before Set up fills Mine too, so this is not "set up".
  const mineCount = (await c.query(
    "select count(*)::int as n from nyx.pages where place = 'mine' and owner_user = $1 and status = 'current' and page_type = 'page'", [ctx.me])).rows[0].n;
  return {
    generated_at: isoZ(new Date()), setup: { state: setupState }, mine: { page_count: mineCount }, brief_due, latest_brief,
    open_items: {
      total_open: totalOpen,
      items: items.map(openItem),
    },
    reviews: { total: waitingTotal, items: waiting.map((r) => proposalRow(ctx, r)) },
    suggestions: { items: mine.map((r) => proposalRow(ctx, r)) },
    recent_pages: recent.map((r) => pageRow(ctx, r)),
    expired_pages: { total: expiredTotal, items: expired.map((r) => pageRow(ctx, r)) },
    reading: [
      ...reading.map((t) => ({ place: { kind: 'team', id: t.id, name: t.name }, page_count: t.n })),
      { place: placeRef(ctx, 'company', null, null), page_count: coCount },
    ],
  };
}
void ApiError;
