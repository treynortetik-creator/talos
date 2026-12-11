import { COMPANY_TEAM, Fields, UUID_RE, notFound } from './http.ts';
import { openItem } from './home.ts';
import { unknownFields } from './pages-api.ts';
import { person, placeRef, type Ctx } from './shape.ts';

/** PATCH /api/items/:id: { done }. Only the caller's own item; anything else is 404. */
export async function patchItem(ctx: Ctx, id: string, body: Record<string, unknown>) {
  if (!UUID_RE.test(id)) throw notFound();
  const f = new Fields();
  unknownFields(f, body, ['done']);
  if (body.done === undefined) f.add('done', 'required', 'done is required.');
  else if (typeof body.done !== 'boolean') f.add('done', 'bad_format', 'done must be true or false.');
  f.done();
  const r = (await ctx.c.query('select * from nyx.set_item_done($1, $2)', [id, body.done])).rows[0];
  if (!r) throw notFound();
  return openItem(r);
}

/** GET /api/places/:id (API.md 10). */
export async function getPlace(ctx: Ctx, placeId: string) {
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

  const scope = "p.status = 'current' and p.page_type = 'page' and p.place = $1 and p.team_id is not distinct from $2" + (place === 'mine' ? ' and p.owner_user = $3' : '');
  const args: unknown[] = place === 'mine' ? [place, teamId, ctx.me] : [place, teamId];
  const n = args.length;
  const counts = (await c.query(
    `select count(*)::int as n_all, count(*) filter (where p.review_by <= ($${n + 1}::date + 7))::int as due,
            count(*) filter (where p.owner_user = $${n + 2})::int as yours from nyx.pages p where ${scope}`, [...args, ctx.today, ctx.me])).rows[0];
  const sections = (await c.query(
    `select p.section from nyx.pages p where ${scope} and p.section is not null group by p.section order by lower(p.section), p.section`, args)).rows.map((r) => r.section as string);
  const curators = place === 'mine' ? [] : (await c.query(
    `select u.id, u.display_name from nyx.place_curators($1, $2) cid join nyx.users u on u.id = cid order by lower(u.display_name), u.id`, [place, teamId])).rows;
  const members = place !== 'team' ? [] : (await c.query(
    `select u.id, u.display_name, m.curator from nyx.team_members m join nyx.users u on u.id = m.user_id and not u.disabled
      where m.team_id = $1 order by m.curator desc, lower(u.display_name), u.id`, [teamId])).rows;
  return {
    place: placeRef(ctx, place, teamId, teamName), my_role: role, page_total: counts.n_all,
    counts: { all: counts.n_all, review_due: counts.due, yours: counts.yours }, sections,
    curators: curators.map((u) => person(ctx, u.id, u.display_name)),
    members: members.map((u) => ({ person: person(ctx, u.id, u.display_name), role: u.curator ? 'curator' : 'member' })),
    can: place === 'mine' ? { add_page: true, suggest_page: false } : { add_page: role === 'curator', suggest_page: true },
  };
}
