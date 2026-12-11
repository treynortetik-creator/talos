import type pg from 'pg';
import { COMPANY_TEAM } from './http.ts';
import { dayDiff, isoZ } from './time.ts';

/** At most this many distinct link targets of one page are resolved; the rest stay plain words (links_cut / links_total say so). */
export const LINK_CAP = 1000;

/** Per-request facts about the caller, loaded once inside the request's transaction. */
export interface Ctx {
  c: pg.PoolClient;
  me: string; // database uuid
  name: string;
  publicId: string;
  tz: string | null; // null = not set (UTC is used for day maths)
  zone: string; // tz ?? 'UTC'
  today: string; // YYYY-MM-DD in the caller's zone
  companyName: string;
}

export async function loadCtx(c: pg.PoolClient, me: string): Promise<Ctx> {
  const r = (await c.query(
    `select u.display_name, u.public_id, u.time_zone,
            coalesce((select value from nyx.config where key = 'company_name'), 'Company') as company_name,
            ((now() at time zone coalesce(u.time_zone, 'UTC'))::date)::text as today
       from nyx.users u where u.id = $1`, [me])).rows[0];
  return { c, me, name: r.display_name, publicId: r.public_id, tz: r.time_zone, zone: r.time_zone ?? 'UTC', today: r.today, companyName: r.company_name };
}

export const person = (ctx: Ctx, id: string | null, name: string | null) => (id && name !== null ? { id, display_name: name, is_me: id === ctx.me } : null);

export function placeRef(ctx: Ctx, place: string, teamId: string | null, teamName: string | null) {
  if (place === 'mine') return { kind: 'mine', id: 'mine', name: 'Mine' };
  if (place === 'company') return { kind: 'company', id: COMPANY_TEAM, name: ctx.companyName };
  return { kind: 'team', id: teamId!, name: teamName ?? '' };
}

export function review(ctx: Ctx, by: string | null) {
  if (!by) return null;
  const days = dayDiff(by, ctx.today);
  return { by, status: days > 7 ? 'ok' : days >= 0 ? 'due_soon' : 'late', days_left: days };
}

export const oneLine = (s: string, n = 140) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
export const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export const PAGE_FROM = `from nyx.pages p
  left join nyx.users ou on ou.id = p.owner_user
  left join nyx.teams t on t.id = p.team_id`;

/** PageRow (6.2) from a joined row. */
export function pageRow(ctx: Ctx, r: any) {
  return {
    id: r.id, kind: 'page', title: r.title, one_line: r.one_line, place: placeRef(ctx, r.place, r.team_id, r.team_name),
    section: r.section ?? null, owner: person(ctx, r.owner_user, r.owner_name), checked_date: r.checked_date ?? null,
    review: review(ctx, r.review_by), version: r.version, updated_at: isoZ(r.updated_at),
  };
}
export const pageRef = (ctx: Ctx, r: any) => ({
  id: r.id, title: r.title, place: placeRef(ctx, r.place, r.team_id, r.team_name), owner: person(ctx, r.owner_user, r.owner_name),
  checked_date: r.checked_date ?? null, review: review(ctx, r.review_by),
});

/** The full Page (6.3). Returns null when the caller may not read it (RLS), so 404 is the same for missing and forbidden. */
export async function loadPage(ctx: Ctx, id: string): Promise<any | null> {
  const { c } = ctx;
  const r = (await c.query(
    `select p.*, ou.display_name as owner_name, t.name as team_name,
            v.editor, v.at as ver_at, eu.display_name as editor_name, cu.display_name as checked_by_name,
            (p.place <> 'mine' and nyx.can_review(p.place, p.team_id, p.id)) as can_decide
       from nyx.pages p
       left join nyx.users ou on ou.id = p.owner_user left join nyx.teams t on t.id = p.team_id
       left join nyx.page_versions v on v.page_id = p.id and v.version = p.version
       left join nyx.users eu on eu.id = v.editor left join nyx.users cu on cu.id = p.checked_by
      where p.id = $1 and p.status = 'current' and p.page_type = 'page'`, [id])).rows[0];
  if (!r) return null;
  const isMine = r.place === 'mine';
  const editorId = r.editor ?? r.owner_user;
  const editorName = r.editor ? r.editor_name : r.owner_name;
  const updatedBy = person(ctx, editorId, editorName);
  const confirmed = r.checked_at && r.ver_at && new Date(r.checked_at) > new Date(r.ver_at);
  const selfApproved = isMine ? false : (await c.query('select nyx.page_self_approved($1, $2) as s', [r.id, r.version])).rows[0].s as boolean;
  const lastChange = confirmed
    ? { version: r.version, at: isoZ(r.checked_at), by: person(ctx, r.checked_by, r.checked_by_name), self_approved: false }
    : { version: r.version, at: isoZ(r.ver_at ?? r.updated_at), by: updatedBy, self_approved: selfApproved };

  const teams = new Map<string, string>((await c.query('select id, name from nyx.teams')).rows.map((x) => [x.id, x.name]));
  const lr = (await c.query('select total, links from nyx.resolve_links($1, $2, $3, $4)', [r.body, r.place, r.team_id, LINK_CAP])).rows[0];
  const links = lr.links as { raw: string; id: string }[];
  const from = (await c.query('select id, title, place, team_id from nyx.linked_from($1, 51)', [r.id])).rows;

  const keys = [r.title, ...r.aliases].map((s: string) => s.toLowerCase());
  const dis = (await c.query(
    `select q.*, ou.display_name as owner_name, t.name as team_name
       from nyx.pages q left join nyx.users ou on ou.id = q.owner_user left join nyx.teams t on t.id = q.team_id
      where q.id <> $1 and q.status = 'current' and q.page_type = 'page'
        and not (q.place = $2 and q.team_id is not distinct from $3)
        and (lower(q.title) = any ($4) or exists (select 1 from unnest(q.aliases) a where lower(a) = any ($4)))
      order by q.updated_at desc, q.id`, [r.id, r.place, r.team_id, keys])).rows;

  let deciders: unknown[] = [];
  if (!isMine) {
    const cur = (await c.query(
      `select u.id, u.display_name from nyx.place_curators($1, $2) cid join nyx.users u on u.id = cid`, [r.place, r.team_id])).rows;
    const seen = new Set<string>();
    if (r.owner_user) {
      const ok = r.place === 'company' || (await c.query('select 1 from nyx.team_members where team_id = $1 and user_id = $2', [r.team_id, r.owner_user])).rowCount === 1;
      const notDisabled = (await c.query('select 1 from nyx.users where id = $1 and not disabled', [r.owner_user])).rowCount === 1;
      if (ok && notDisabled) { deciders.push({ person: person(ctx, r.owner_user, r.owner_name), role: 'owner' }); seen.add(r.owner_user); }
    }
    for (const x of cur) if (!seen.has(x.id)) deciders.push({ person: person(ctx, x.id, x.display_name), role: 'curator' });
  }
  const openProposals = (await c.query("select count(*)::int as n from nyx.proposals where page_id = $1 and state in ('open', 'changes_requested')", [r.id])).rows[0].n as number;

  const source = r.source != null || r.link != null || r.source_date != null
    ? { text: r.source ?? r.source_kind ?? '', link: r.link ?? null, date: r.source_date ?? null } : null;
  const isOwnerMine = isMine && r.owner_user === ctx.me;
  const decide = !!r.can_decide;
  return {
    id: r.id, kind: 'page', rule: null, place: placeRef(ctx, r.place, r.team_id, r.team_name), title: r.title, one_line: r.one_line,
    aliases: r.aliases, body: r.body, body_format: 'markdown', section: r.section ?? null, owner: person(ctx, r.owner_user, r.owner_name),
    source, checked_date: r.checked_date ?? null, review: review(ctx, r.review_by), version: r.version, status: 'current',
    created_at: isoZ(r.created_at), updated_at: isoZ(r.updated_at), updated_by: updatedBy, last_change: lastChange,
    links: links.map((x) => ({ raw: x.raw, id: x.id })),
    ...(lr.total > LINK_CAP ? { links_cut: true, links_total: lr.total as number } : {}),
    linked_from: from.slice(0, 50).map((x) => ({ id: x.id, title: x.title, place: placeRef(ctx, x.place, x.team_id, teams.get(x.team_id) ?? null) })),
    linked_from_more: from.length > 50,
    disagreements: dis.map((q) => ({ page: pageRef(ctx, q), one_line: q.one_line, source_date: q.source_date ?? null, checked_date: q.checked_date ?? null })),
    deciders, open_proposals: openProposals,
    can: { edit: isOwnerMine, propose: !isMine, decide, check: isOwnerMine || decide },
  };
}
